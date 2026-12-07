/**
 * OneMargin vault lock (devnet) — program custody, v2.
 *
 * Locking calls the `onemargin_lock` Anchor program
 * (Dx9CMximt4CCZP3y6t2xutbcYeX3sNufQhWZvxwsGJg1): YES/NO tokens move from
 * the burner's ATA into a per-user PDA vault ATA, and a LockRecord PDA
 * stores the exact locked amount. While locked, the burner holds 0 of
 * those tokens and physically cannot sell them. Margin credit is computed
 * from the on-chain LockRecord amounts only after the lock confirms.
 *
 * v2 — positions live in the program. `open_position` writes a Position
 * account (side, leverage, entry SOL price read on-chain from the Pyth
 * push account, max loss and max win in dollars, both FIXED at open) and
 * marks the lock in use; the house pool reserves the max win first, and
 * open fails if the pool cannot cover it. `close_position` can be called
 * by anyone at a fresh Pyth price: a win pays the WRITTEN max-win amount
 * from the pool, a loss through the loss line pays the written loss and
 * sends the locked tokens to the pool, and after the deadline anyone can
 * settle. Release refuses while a position is open (the position account
 * must already be closed, or no position account exists for that lock).
 * There is NO instruction that lets the owner mark or clear the in-use
 * flag — the program sets it on open and clears it on close/settle.
 *
 * Haircut: fixed 30% + expiry add-on, applied in the program to the
 * locked token count at live pm-AMM price (read on-chain from the market
 * account). Max win per position is $5, capped by what the pool can pay.
 * Positions live in the OneMargin program — Phoenix has not accepted the
 * credit, so the program never touches Phoenix.
 *
 * Legacy: the previous custodial vault (EjnDEJnw…) + /api/vault-release
 * remain in place for the Dec 5 proof tokens (18.48331 YES) but are no
 * longer used by the UI.
 */
import { ComputeBudgetProgram, Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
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

/** Sponsored Pyth SOL/USD push account (read directly, no VAA). */
export const PYTH_PUSH_ADDR = "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE";
export const PYTH_PUSH_PK = new PublicKey(PYTH_PUSH_ADDR);

/** mUSDC mint (house pool + payouts). */
export const USDC_MINT_ADDR = "3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ";
export const USDC_MINT_PK = new PublicKey(USDC_MINT_ADDR);

/** Max win per position, dollars — enforced on-chain (MaxWinTooLarge) and here. */
export const MAX_WIN_USD = 5;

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
  openPosition: Buffer.from([135, 128, 47, 77, 15, 152, 240, 49]),
  closePosition: Buffer.from([123, 134, 81, 0, 49, 68, 98, 98]),
};
const u64le = (n: string | number | bigint): Buffer => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
};
const u16le = (n: number): Buffer => {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n);
  return b;
};

export function lockRecordPda(owner: PublicKey, market: PublicKey, mint: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("lock"), owner.toBuffer(), market.toBuffer(), mint.toBuffer()],
    LOCK_PROGRAM_ID,
  )[0];
}

/** Position PDA: ["position", lock_record]. One position per lock record. */
export function positionPda(lockRecord: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from("position"), lockRecord.toBuffer()], LOCK_PROGRAM_ID)[0];
}

/** House pool PDA: ["pool"]. Owns the pool mUSDC token account. */
export function poolPda(): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from("pool")], LOCK_PROGRAM_ID)[0];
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

function releaseIx(owner: PublicKey, market: PublicKey, mint: PublicKey, amountRaw: string): TransactionInstruction {
  const record = lockRecordPda(owner, market, mint);
  return new TransactionInstruction({
    programId: LOCK_PROGRAM_ID,
    keys: [
      { pubkey: owner, isSigner: true, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: record, isSigner: false, isWritable: true },
      { pubkey: positionPda(record), isSigner: false, isWritable: false },
      { pubkey: getAssociatedTokenAddressSync(mint, owner), isSigner: false, isWritable: true },
      { pubkey: getAssociatedTokenAddressSync(mint, record, true), isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([DISC.release, market.toBuffer(), u64le(amountRaw)]),
  });
}

function openPositionIx(
  owner: PublicKey,
  market: PublicKey,
  mint: PublicKey,
  side: 0 | 1,
  leverage: number,
  maxLossMicro: number,
  maxWinMicro: number,
): TransactionInstruction {
  const record = lockRecordPda(owner, market, mint);
  const pool = poolPda();
  return new TransactionInstruction({
    programId: LOCK_PROGRAM_ID,
    keys: [
      { pubkey: owner, isSigner: true, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: record, isSigner: false, isWritable: true },
      { pubkey: positionPda(record), isSigner: false, isWritable: true },
      { pubkey: market, isSigner: false, isWritable: false },
      { pubkey: PYTH_PUSH_PK, isSigner: false, isWritable: false },
      { pubkey: pool, isSigner: false, isWritable: true },
      { pubkey: getAssociatedTokenAddressSync(USDC_MINT_PK, pool, true), isSigner: false, isWritable: true },
      { pubkey: USDC_MINT_PK, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([
      DISC.openPosition,
      market.toBuffer(),
      Buffer.from([side]),
      u16le(leverage),
      u64le(maxLossMicro),
      u64le(maxWinMicro),
    ]),
  });
}

function closePositionIx(caller: PublicKey, owner: PublicKey, market: PublicKey, mint: PublicKey): TransactionInstruction {
  const record = lockRecordPda(owner, market, mint);
  const pool = poolPda();
  return new TransactionInstruction({
    programId: LOCK_PROGRAM_ID,
    keys: [
      { pubkey: caller, isSigner: true, isWritable: true },
      { pubkey: owner, isSigner: false, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: record, isSigner: false, isWritable: true },
      { pubkey: positionPda(record), isSigner: false, isWritable: true },
      { pubkey: market, isSigner: false, isWritable: false },
      { pubkey: PYTH_PUSH_PK, isSigner: false, isWritable: false },
      { pubkey: pool, isSigner: false, isWritable: true },
      { pubkey: getAssociatedTokenAddressSync(USDC_MINT_PK, pool, true), isSigner: false, isWritable: true },
      { pubkey: USDC_MINT_PK, isSigner: false, isWritable: false },
      { pubkey: getAssociatedTokenAddressSync(USDC_MINT_PK, owner), isSigner: false, isWritable: true },
      { pubkey: getAssociatedTokenAddressSync(mint, pool, true), isSigner: false, isWritable: true },
      { pubkey: getAssociatedTokenAddressSync(mint, record, true), isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: ASSOCIATED_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([DISC.closePosition, market.toBuffer()]),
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

/* ---------------- v2: on-chain positions + house pool ---------------- */

export interface OnChainPosition {
  pda: string; // position account base58
  lockRecord: string;
  market: string;
  mint: string;
  side: "long" | "short";
  leverage: number;
  entryPrice: number; // SOL USD price (expo -8)
  maxLossUsd: number;
  maxWinUsd: number;
  notionalUsd: number;
  collateralValueUsd: number;
  creditUsd: number; // full credit of the backing lock (committed while open)
  reservedUsd: number; // == maxWinUsd, reserved from the pool at open
  deadline: number; // epoch seconds (prediction market end)
  openedAt: number; // epoch seconds
}

/** Parse a Position account (8 disc + 4×pubkey + u8 + u16 + i64 + i32 + 6×u64 + i64 + i64 + u8 = 216B). */
export function parsePositionAccount(data: Buffer, pda: string): OnChainPosition {
  return {
    pda,
    lockRecord: new PublicKey(data.subarray(40, 72)).toBase58(),
    market: new PublicKey(data.subarray(72, 104)).toBase58(),
    mint: new PublicKey(data.subarray(104, 136)).toBase58(),
    side: data[136] === 1 ? "short" : "long",
    leverage: data.readUInt16LE(137),
    entryPrice: Number(data.readBigInt64LE(139)) / 1e8,
    maxLossUsd: Number(data.readBigUInt64LE(151)) / 1e6,
    maxWinUsd: Number(data.readBigUInt64LE(159)) / 1e6,
    notionalUsd: Number(data.readBigUInt64LE(167)) / 1e6,
    collateralValueUsd: Number(data.readBigUInt64LE(175)) / 1e6,
    creditUsd: Number(data.readBigUInt64LE(183)) / 1e6,
    reservedUsd: Number(data.readBigUInt64LE(191)) / 1e6,
    deadline: Number(data.readBigInt64LE(199)),
    openedAt: Number(data.readBigInt64LE(207)),
  };
}

export interface PoolState {
  balanceUsd: number; // mUSDC in the pool token account
  reservedUsd: number; // sum of open positions' max wins
  availableUsd: number; // balance - reserved (what a new open can draw on)
  admin: string;
}

/** Parse a Pool account (8 disc + 2×pubkey + u64 + u8 = 81B). */
export function parsePoolAccount(data: Buffer): { admin: string; mint: string; reservedUsd: number } {
  return {
    admin: new PublicKey(data.subarray(8, 40)).toBase58(),
    mint: new PublicKey(data.subarray(40, 72)).toBase58(),
    reservedUsd: Number(data.readBigUInt64LE(72)) / 1e6,
  };
}

/** Pool state (account + token balance), one batched read. Throws on RPC failure. */
export async function fetchPoolState(conn: Connection): Promise<PoolState> {
  const pool = poolPda();
  const [info, bal] = await Promise.all([
    conn.getAccountInfo(pool),
    conn.getTokenAccountBalance(getAssociatedTokenAddressSync(USDC_MINT_PK, pool, true)),
  ]);
  if (!info || info.data.length < 81) throw new Error("Pool not initialized on-chain");
  const p = parsePoolAccount(info.data as Buffer);
  const balanceUsd = Number(bal.value.amount) / 1e6;
  return { balanceUsd, reservedUsd: p.reservedUsd, availableUsd: Math.max(0, balanceUsd - p.reservedUsd), admin: p.admin };
}

/**
 * All open on-chain positions for the owner's locks (one batched
 * getMultipleAccountsInfo over the position PDAs). Throws on RPC failure
 * so callers keep last-known values — never render a failed read as "no
 * positions". Locks with no position account are skipped.
 */
export async function fetchOnChainPositions(
  conn: Connection,
  owner: PublicKey,
  locks: { market: string; yesMint: string; noMint: string }[],
): Promise<OnChainPosition[]> {
  const pdas: PublicKey[] = [];
  for (const l of locks) {
    const marketPk = new PublicKey(l.market);
    pdas.push(positionPda(lockRecordPda(owner, marketPk, new PublicKey(l.yesMint))));
    pdas.push(positionPda(lockRecordPda(owner, marketPk, new PublicKey(l.noMint))));
  }
  if (pdas.length === 0) return [];
  const infos = await conn.getMultipleAccountsInfo(pdas);
  const out: OnChainPosition[] = [];
  for (let i = 0; i < pdas.length; i++) {
    const info = infos[i];
    if (!info || info.data.length < 216) continue;
    out.push(parsePositionAccount(info.data as Buffer, pdas[i].toBase58()));
  }
  return out;
}

/** Read the sponsored Pyth SOL/USD push account (display only; the program reads it on-chain). */
export async function readPythPrice(conn: Connection): Promise<{ price: number; publishAgeSecs: number }> {
  const info = await conn.getAccountInfo(PYTH_PUSH_PK);
  if (!info) throw new Error("Pyth push account missing");
  const d = info.data as Buffer;
  const price = Number(d.readBigInt64LE(73)) / 1e8;
  const publishTime = Number(d.readBigInt64LE(93));
  return { price, publishAgeSecs: Math.floor(Date.now() / 1000) - publishTime };
}

/**
 * Open an on-chain perp position against one lock.
 * maxLossMicro <= that lock's credit (program-enforced), maxWinMicro <=
 * $5 and <= pool available (program-enforced). The program reads the
 * entry SOL price from the Pyth push account and the collateral value
 * from the pm-AMM market account on-chain — the app supplies no price.
 * Resolves only after on-chain confirmation.
 */
export async function openPosition(
  conn: Connection,
  kp: Keypair,
  lock: LockRecord,
  side: "long" | "short",
  leverage: number,
  maxLossUsd: number,
  maxWinUsd: number,
): Promise<string> {
  if (leverage < 1 || leverage > 20) throw new Error("Leverage must be 1–20x");
  if (maxWinUsd > MAX_WIN_USD) throw new Error(`Max win is capped at $${MAX_WIN_USD} per position`);
  const owner = kp.publicKey;
  const marketPk = new PublicKey(lock.market);
  // Backing leg: the leg that actually holds tokens.
  const mint = lock.yesRaw !== "0" ? new PublicKey(lock.yesMint) : new PublicKey(lock.noMint);
  const tx = new Transaction();
  tx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }));
  tx.add(
    openPositionIx(
      owner,
      marketPk,
      mint,
      side === "short" ? 1 : 0,
      leverage,
      Math.floor(maxLossUsd * 1e6),
      Math.floor(maxWinUsd * 1e6),
    ),
  );
  tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
  tx.feePayer = owner;
  tx.sign(kp);
  try {
    const sig = await conn.sendRawTransaction(tx.serialize());
    await pollConfirm(conn, sig, "open_position");
    return sig;
  } catch (e) {
    throw new Error(friendlyProgramError(e));
  }
}

/**
 * Close (or settle) an on-chain position. Anyone may call it — the owner
 * calls it here; after the deadline any third party can settle the same
 * way. Payout (win) lands in the owner's USDC ATA; a loss sends locked
 * tokens to the pool. Resolves only after on-chain confirmation.
 */
export async function closePosition(
  conn: Connection,
  kp: Keypair,
  market: string,
  mint: string,
): Promise<string> {
  const owner = kp.publicKey;
  const tx = new Transaction();
  tx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }));
  tx.add(closePositionIx(owner, owner, new PublicKey(market), new PublicKey(mint)));
  tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
  tx.feePayer = owner;
  tx.sign(kp);
  try {
    const sig = await conn.sendRawTransaction(tx.serialize());
    await pollConfirm(conn, sig, "close_position");
    return sig;
  } catch (e) {
    throw new Error(friendlyProgramError(e));
  }
}

/** Owner's USDC balance (ui) — used to measure a close payout. */
export async function readUsdcBalance(conn: Connection, owner: PublicKey): Promise<number> {
  const b = await rawBalance(conn, owner, USDC_MINT_PK);
  return b.ui;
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

function friendlyProgramError(e: unknown): string {
  const msg = String((e as Error)?.message ?? e);
  if (msg.includes("6000") || msg.includes("0x1770") || msg.includes("CreditInUse"))
    return "Program refused: a position is open on this lock (close or settle it first)";
  if (msg.includes("6001") || msg.includes("0x1771") || msg.includes("InsufficientLocked"))
    return "Program refused release: amount exceeds locked collateral";
  if (msg.includes("6002") || msg.includes("Unauthorized")) return "Program refused: not the lock owner";
  if (msg.includes("6003") || msg.includes("MintMismatch")) return "Program refused: market/mint mismatch";
  if (msg.includes("6006") || msg.includes("PositionOpen")) return "Program refused: a position is already open on this lock";
  if (msg.includes("6007") || msg.includes("PoolInsufficient"))
    return "Program refused: house pool cannot cover this position's max win — try a smaller max win";
  if (msg.includes("6008") || msg.includes("MaxWinTooLarge")) return "Program refused: max win is capped at $5 per position";
  if (msg.includes("6009") || msg.includes("MaxLossExceedsCredit")) return "Program refused: max loss exceeds the lock's credit";
  if (msg.includes("6013") || msg.includes("MarketResolved")) return "Program refused: this prediction market is resolved";
  if (msg.includes("6014") || msg.includes("MarketExpired")) return "Program refused: this prediction market has ended";
  if (msg.includes("6016") || msg.includes("PythPriceStale")) return "Program refused: Pyth SOL price is stale — retry in a minute";
  if (msg.includes("6015") || msg.includes("6017") || msg.includes("PythPriceInvalid") || msg.includes("InvalidPythAccount"))
    return "Program refused: Pyth price feed check failed — retry in a minute";
  if (msg.includes("6019") || msg.includes("InsufficientPoolBalance")) return "Program refused: house pool balance is too low";
  return msg.replace(/^Error:\s*/, "").slice(0, 160);
}

/**
 * Release a lock via the program (exact on-chain locked amounts, per leg).
 * The program refuses while a position is open on the lock — that error
 * surfaces here.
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
