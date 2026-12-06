/**
 * OneMargin vault lock (devnet) — program custody.
 *
 * Locking calls the `onemargin_lock` Anchor program
 * (Dx9CMximt4CCZP3y6t2xutbcYeX3sNufQhWZvxwsGJg1): YES/NO tokens move from
 * the burner's ATA into a per-user PDA vault ATA, and a LockRecord PDA
 * stores the exact locked amount. While locked, the burner holds 0 of
 * those tokens and physically cannot sell them. Margin credit is computed
 * from the on-chain LockRecord amounts only after the lock confirms.
 *
 * Release is a program instruction carrying the exact market + mint +
 * amount. The program refuses release while `credit_in_use` is set
 * (CreditInUse), above the locked amount (InsufficientLocked), or for a
 * non-owner — no server key exists anywhere in this flow. The app sets
 * `credit_in_use` when the first preview position opens and clears it when
 * the last one closes (user-attested: preview positions are off-chain, so
 * the program cannot observe them directly — see README honest limits).
 *
 * Legacy: the previous custodial vault (EjnDEJnw…) + /api/vault-release
 * remain in place for the Dec 5 proof tokens (18.48331 YES) but are no
 * longer used by the UI.
 */
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import bs58 from "bs58";
import nacl from "tweetnacl";
import type { HoldingsResponse } from "./holdings";

export const LOCK_PROGRAM_ADDR = "Dx9CMximt4CCZP3y6t2xutbcYeX3sNufQhWZvxwsGJg1";
export const LOCK_PROGRAM_ID = new PublicKey(LOCK_PROGRAM_ADDR);

/** Legacy custodial vault (pre-program flow; proof tokens only). */
export const VAULT_ADDR = "EjnDEJnwCZBzB2Wz7bJ26u6U8yRLwYZmSbZY1vcitxsw";
export const VAULT_PK = new PublicKey(VAULT_ADDR);

export interface LockRecord {
  market: string; // market PDA base58
  marketName: string;
  yesMint: string;
  noMint: string;
  yesRaw: string; // raw 6dp amounts locked (from chain)
  noRaw: string;
  yes: number; // ui amounts
  no: number;
  tx: string; // latest lock signature (cache/display)
  txs?: string[]; // lock signatures (cache/display)
  time: number; // ms epoch
  creditInUse?: boolean; // from chain
}

const lockKey = (wallet: string) => `onemargin-locks-${wallet}`;

export function loadLocks(wallet: string): LockRecord[] {
  try {
    const raw = localStorage.getItem(lockKey(wallet));
    const d = raw ? (JSON.parse(raw) as LockRecord[]) : [];
    return Array.isArray(d) ? d : [];
  } catch {
    return [];
  }
}

export function saveLocks(wallet: string, locks: LockRecord[]) {
  try {
    localStorage.setItem(lockKey(wallet), JSON.stringify(locks));
  } catch {
    /* storage full/blocked */
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function pollConfirm(conn: Connection, sig: string, label = "transaction"): Promise<void> {
  for (let i = 0; i < 40; i++) {
    const st = await conn.getSignatureStatus(sig, { searchTransactionHistory: true }).catch(() => null);
    const v = st?.value;
    if (v?.err) throw new Error(`${label} failed on-chain: ${JSON.stringify(v.err)}`);
    if (v?.confirmationStatus === "confirmed" || v?.confirmationStatus === "finalized") return;
    await sleep(2500);
  }
  throw new Error(`${label} not confirmed in time — check Solscan before retrying`);
}

async function rawBalance(conn: Connection, owner: PublicKey, mint: PublicKey, allowOffCurve = false): Promise<{ raw: string; ui: number }> {
  try {
    const b = await conn.getTokenAccountBalance(getAssociatedTokenAddressSync(mint, owner, allowOffCurve));
    return { raw: b.value.amount, ui: Number(b.value.uiAmount ?? 0) };
  } catch (e) {
    // A missing token account is a confirmed 0. Any other failure (RPC
    // throttling etc.) must surface — silently returning 0 made positions
    // and vault credit vanish after successful trades (2026-12-06).
    if (String((e as Error)?.message ?? e).toLowerCase().includes("could not find account")) return { raw: "0", ui: 0 };
    throw e;
  }
}

/* ---------------- program instruction builders (raw, from IDL) ---------------- */

const DISC = {
  lock: Buffer.from([21, 19, 208, 43, 237, 62, 255, 87]),
  release: Buffer.from([253, 249, 15, 206, 28, 127, 193, 241]),
  setCreditInUse: Buffer.from([27, 247, 87, 235, 184, 187, 107, 112]),
};
const u64le = (n: string | number | bigint): Buffer => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
};

export function lockRecordPda(owner: PublicKey, market: PublicKey, mint: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("lock"), owner.toBuffer(), market.toBuffer(), mint.toBuffer()],
    LOCK_PROGRAM_ID,
  )[0];
}

function lockIx(owner: PublicKey, market: PublicKey, mint: PublicKey, amountRaw: string): TransactionInstruction {
  const record = lockRecordPda(owner, market, mint);
  return new TransactionInstruction({
    programId: LOCK_PROGRAM_ID,
    keys: [
      { pubkey: owner, isSigner: true, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: record, isSigner: false, isWritable: true },
      { pubkey: getAssociatedTokenAddressSync(mint, owner), isSigner: false, isWritable: true },
      { pubkey: getAssociatedTokenAddressSync(mint, record, true), isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: ASSOCIATED_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([DISC.lock, market.toBuffer(), u64le(amountRaw)]),
  });
}

function setCreditIx(owner: PublicKey, market: PublicKey, mint: PublicKey, inUse: boolean, creditAmountMicro: number): TransactionInstruction {
  const record = lockRecordPda(owner, market, mint);
  return new TransactionInstruction({
    programId: LOCK_PROGRAM_ID,
    keys: [
      { pubkey: owner, isSigner: true, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: record, isSigner: false, isWritable: true },
    ],
    data: Buffer.concat([DISC.setCreditInUse, market.toBuffer(), Buffer.from([inUse ? 1 : 0]), u64le(Math.max(0, Math.round(creditAmountMicro)))]),
  });
}

function releaseIx(owner: PublicKey, market: PublicKey, mint: PublicKey, amountRaw: string): TransactionInstruction {
  const record = lockRecordPda(owner, market, mint);
  return new TransactionInstruction({
    programId: LOCK_PROGRAM_ID,
    keys: [
      { pubkey: owner, isSigner: true, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: record, isSigner: false, isWritable: true },
      { pubkey: getAssociatedTokenAddressSync(mint, owner), isSigner: false, isWritable: true },
      { pubkey: getAssociatedTokenAddressSync(mint, record, true), isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([DISC.release, market.toBuffer(), u64le(amountRaw)]),
  });
}

export interface OnChainLock {
  lockedRaw: string;
  lockedUi: number;
  creditAmountMicro: string;
  creditInUse: boolean;
}

/** Parse a LockRecord account (8 disc + 3×pubkey + u64 + u64 + bool + u8 = 122B). */
export function parseLockRecordAccount(data: Buffer): OnChainLock {
  const lockedRaw = data.readBigUInt64LE(104).toString();
  return {
    lockedRaw,
    lockedUi: Number(lockedRaw) / 1e6,
    creditAmountMicro: data.readBigUInt64LE(112).toString(),
    creditInUse: data[120] !== 0,
  };
}

async function fetchOnChainLock(conn: Connection, owner: PublicKey, market: PublicKey, mint: PublicKey): Promise<OnChainLock | null> {
  // Throws on RPC failure; null only means "no LockRecord account".
  // (Catching to null made throttled reads look like "no lock" and wiped
  // vault credit from the UI — 2026-12-06.)
  const info = await conn.getAccountInfo(lockRecordPda(owner, market, mint));
  if (!info || info.data.length < 122) return null;
  return parseLockRecordAccount(info.data as Buffer);
}

/**
 * Build the lock list from chain (source of truth) for the given markets,
 * merging tx/time display data from the localStorage cache.
 */
export async function syncLocksFromChain(
  conn: Connection,
  owner: PublicKey,
  markets: { pda: string; name: string; yesMint: PublicKey; noMint: PublicKey }[],
  cache: LockRecord[],
): Promise<LockRecord[]> {
  const out: LockRecord[] = [];
  for (const m of markets) {
    const marketPk = new PublicKey(m.pda);
    const [y, n] = await Promise.all([
      fetchOnChainLock(conn, owner, marketPk, m.yesMint),
      fetchOnChainLock(conn, owner, marketPk, m.noMint),
    ]);
    const yesRaw = y?.lockedRaw ?? "0";
    const noRaw = n?.lockedRaw ?? "0";
    if (yesRaw === "0" && noRaw === "0") continue;
    const prev = cache.find((l) => l.market === m.pda);
    out.push({
      market: m.pda,
      marketName: m.name,
      yesMint: m.yesMint.toBase58(),
      noMint: m.noMint.toBase58(),
      yesRaw,
      noRaw,
      yes: Number(yesRaw) / 1e6,
      no: Number(noRaw) / 1e6,
      tx: prev?.tx ?? "",
      txs: prev?.txs,
      time: prev?.time ?? Date.now(),
      creditInUse: (y?.creditInUse ?? false) || (n?.creditInUse ?? false),
    });
  }
  return out;
}

/**
 * Build the lock list from a /api/holdings payload (server-batched chain
 * read), merging tx/time display data from the localStorage cache. Markets
 * not covered by the payload (non-seeded) keep their cached records so a
 * partial read never wipes known locks.
 */
export function locksFromHoldings(
  h: HoldingsResponse,
  markets: { pda: string; name: string }[],
  cache: LockRecord[],
): LockRecord[] {
  const nameOf = (pda: string) => markets.find((m) => m.pda === pda)?.name ?? cache.find((l) => l.market === pda)?.marketName ?? pda;
  const out: LockRecord[] = h.locks.map((l) => {
    const prev = cache.find((c) => c.market === l.market);
    return {
      market: l.market,
      marketName: nameOf(l.market),
      yesMint: l.yesMint,
      noMint: l.noMint,
      yesRaw: l.yesRaw,
      noRaw: l.noRaw,
      yes: l.yes,
      no: l.no,
      tx: prev?.tx ?? "",
      txs: prev?.txs,
      time: prev?.time ?? Date.now(),
      creditInUse: l.creditInUse,
    };
  });
  // Keep cached locks for markets the holdings payload doesn't cover
  // (holdings only reads seeded markets' LockRecords).
  const covered = new Set(h.locks.map((l) => l.market));
  for (const c of cache) {
    if (!covered.has(c.market) && !markets.some((m) => m.pda === c.market)) out.push(c);
  }
  return out;
}

/** The user's program-vault (PDA) YES/NO balances for a market (ui amounts). */
export async function readProgramVaultBalances(
  conn: Connection,
  owner: PublicKey,
  market: PublicKey,
  yesMint: PublicKey,
  noMint: PublicKey,
): Promise<{ yes: number; no: number }> {
  const [y, n] = await Promise.all([
    rawBalance(conn, lockRecordPda(owner, market, yesMint), yesMint, true),
    rawBalance(conn, lockRecordPda(owner, market, noMint), noMint, true),
  ]);
  return { yes: y.ui, no: n.ui };
}

/**
 * Lock ALL of the burner's YES+NO for a market via the program.
 * One tx with a `lock` instruction per non-zero leg. Resolves only after
 * on-chain confirmation; returned amounts are re-read from LockRecords.
 */
export async function lockCollateral(
  conn: Connection,
  kp: Keypair,
  market: { pda: string; name: string; yesMint: PublicKey; noMint: PublicKey },
): Promise<LockRecord> {
  const owner = kp.publicKey;
  const marketPk = new PublicKey(market.pda);
  const [yesBal, noBal] = await Promise.all([
    rawBalance(conn, owner, market.yesMint),
    rawBalance(conn, owner, market.noMint),
  ]);
  if (yesBal.raw === "0" && noBal.raw === "0") throw new Error("No YES/NO balance to lock for this market");
  const tx = new Transaction();
  if (yesBal.raw !== "0") tx.add(lockIx(owner, marketPk, market.yesMint, yesBal.raw));
  if (noBal.raw !== "0") tx.add(lockIx(owner, marketPk, market.noMint, noBal.raw));
  tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
  tx.feePayer = owner;
  tx.sign(kp);
  const sig = await conn.sendRawTransaction(tx.serialize());
  await pollConfirm(conn, sig, "lock");
  const [y, n] = await Promise.all([
    fetchOnChainLock(conn, owner, marketPk, market.yesMint),
    fetchOnChainLock(conn, owner, marketPk, market.noMint),
  ]);
  const yesRaw = y?.lockedRaw ?? "0";
  const noRaw = n?.lockedRaw ?? "0";
  if (yesRaw === "0" && noRaw === "0") throw new Error("Lock confirmed but LockRecord reads 0 — check Solscan");
  return {
    market: market.pda,
    marketName: market.name,
    yesMint: market.yesMint.toBase58(),
    noMint: market.noMint.toBase58(),
    yesRaw,
    noRaw,
    yes: Number(yesRaw) / 1e6,
    no: Number(noRaw) / 1e6,
    tx: sig,
    txs: [sig],
    time: Date.now(),
    creditInUse: (y?.creditInUse ?? false) || (n?.creditInUse ?? false),
  };
}

/**
 * Set/clear the on-chain credit_in_use flag for every locked leg.
 * Called when the first preview position opens / the last one closes.
 * While set, the program refuses release (CreditInUse).
 */
export async function setCreditInUse(
  conn: Connection,
  kp: Keypair,
  locks: LockRecord[],
  inUse: boolean,
  creditUsd: number,
): Promise<string | null> {
  const owner = kp.publicKey;
  const tx = new Transaction();
  for (const l of locks) {
    const marketPk = new PublicKey(l.market);
    if (l.yesRaw !== "0") tx.add(setCreditIx(owner, marketPk, new PublicKey(l.yesMint), inUse, creditUsd * 1e6));
    if (l.noRaw !== "0") tx.add(setCreditIx(owner, marketPk, new PublicKey(l.noMint), inUse, creditUsd * 1e6));
  }
  if (tx.instructions.length === 0) return null;
  tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
  tx.feePayer = owner;
  tx.sign(kp);
  const sig = await conn.sendRawTransaction(tx.serialize());
  await pollConfirm(conn, sig, "set_credit_in_use");
  return sig;
}

function friendlyProgramError(e: unknown): string {
  const msg = String((e as Error)?.message ?? e);
  if (msg.includes("6000") || msg.includes("0x1770") || msg.includes("CreditInUse"))
    return "Program refused release: credit is in use (close all perp positions first)";
  if (msg.includes("6001") || msg.includes("0x1771") || msg.includes("InsufficientLocked"))
    return "Program refused release: amount exceeds locked collateral";
  if (msg.includes("6002") || msg.includes("Unauthorized")) return "Program refused release: not the lock owner";
  if (msg.includes("6003") || msg.includes("MintMismatch")) return "Program refused release: market/mint mismatch";
  return msg.replace(/^Error:\s*/, "").slice(0, 160);
}

/**
 * Release a lock via the program (exact on-chain locked amounts, per leg).
 * The program refuses while credit is in use — that error surfaces here.
 */
export async function releaseLock(conn: Connection, kp: Keypair, lock: LockRecord): Promise<string> {
  const owner = kp.publicKey;
  const marketPk = new PublicKey(lock.market);
  const yesMint = new PublicKey(lock.yesMint);
  const noMint = new PublicKey(lock.noMint);
  // Re-read exact locked amounts from chain — never trust the cache.
  const [y, n] = await Promise.all([
    fetchOnChainLock(conn, owner, marketPk, yesMint),
    fetchOnChainLock(conn, owner, marketPk, noMint),
  ]);
  const yesRaw = y?.lockedRaw ?? "0";
  const noRaw = n?.lockedRaw ?? "0";
  if (yesRaw === "0" && noRaw === "0") throw new Error("No on-chain lock found for this market");
  const tx = new Transaction();
  if (yesRaw !== "0") tx.add(releaseIx(owner, marketPk, yesMint, yesRaw));
  if (noRaw !== "0") tx.add(releaseIx(owner, marketPk, noMint, noRaw));
  tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
  tx.feePayer = owner;
  tx.sign(kp);
  try {
    const sig = await conn.sendRawTransaction(tx.serialize());
    await pollConfirm(conn, sig, "release");
    return sig;
  } catch (e) {
    throw new Error(friendlyProgramError(e));
  }
}

/* ---------------- legacy custodial release (unused by UI) ---------------- */

/**
 * Legacy signed release attestation for the pre-program custodial vault:
 * `onemargin-release:<wallet>:<market>:<yesMint>:<yesRaw>:<noMint>:<noRaw>:<nonce>:<ts>`
 */
export function signRelease(kp: Keypair, lock: LockRecord): { message: string; signature: string } {
  const nonceBytes = new Uint8Array(16);
  crypto.getRandomValues(nonceBytes);
  const nonce = Array.from(nonceBytes, (b) => b.toString(16).padStart(2, "0")).join("");
  const message =
    `onemargin-release:${kp.publicKey.toBase58()}:${lock.market}:` +
    `${lock.yesMint}:${lock.yesRaw}:${lock.noMint}:${lock.noRaw}:${nonce}:${Math.floor(Date.now() / 1000)}`;
  const sig = nacl.sign.detached(new TextEncoder().encode(message), kp.secretKey);
  return { message, signature: bs58.encode(sig) };
}

/** Legacy: ask the server to release a custodial-vault lock. Unused by the UI. */
export async function requestRelease(kp: Keypair, lock: LockRecord): Promise<string> {
  const { message, signature } = signRelease(kp, lock);
  const res = await fetch("/api/vault-release", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      wallet: kp.publicKey.toBase58(),
      market: lock.market,
      yesMint: lock.yesMint,
      noMint: lock.noMint,
      yesRaw: lock.yesRaw,
      noRaw: lock.noRaw,
      lockTxs: lock.txs ?? [lock.tx],
      message,
      signature,
    }),
  });
  const body = (await res.json().catch(() => ({}))) as { ok?: boolean; signature?: string; error?: string };
  if (!res.ok || !body.ok || !body.signature) {
    throw new Error(body.error ?? `release failed (${res.status}) — withdraw needs the Vercel site API`);
  }
  return body.signature;
}

/** Legacy custodial vault balances (proof tokens). Unused by the UI. */
export async function readVaultBalances(
  conn: Connection,
  yesMint: PublicKey,
  noMint: PublicKey,
): Promise<{ yes: number; no: number }> {
  const [y, n] = await Promise.all([rawBalance(conn, VAULT_PK, yesMint), rawBalance(conn, VAULT_PK, noMint)]);
  return { yes: y.ui, no: n.ui };
}
