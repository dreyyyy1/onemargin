/**
 * OneMargin vault lock (devnet).
 *
 * The lock is a REAL SPL custody transfer: locking sends the burner's
 * YES/NO tokens for a market to the vault account's ATAs. While locked,
 * the burner holds 0 of those tokens and physically cannot sell them.
 * Margin credit is computed only after the transfer confirms on-chain.
 *
 * Honest scope: the vault is a custodial devnet account (single keypair,
 * server-signed release). A per-user PDA vault in an Anchor program is
 * the mainnet design (see README roadmap). Release is chain-verified:
 * the signed message binds wallet + market + exact mints + exact raw
 * amounts + nonce, and the server re-derives locked amounts from the
 * lock transactions on-chain (minus prior releases) before paying out —
 * it never trusts amounts from the request alone.
 */
import { Connection, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import bs58 from "bs58";
import nacl from "tweetnacl";

export const VAULT_ADDR = "EjnDEJnwCZBzB2Wz7bJ26u6U8yRLwYZmSbZY1vcitxsw";
export const VAULT_PK = new PublicKey(VAULT_ADDR);

export interface LockRecord {
  market: string; // market PDA base58
  marketName: string;
  yesMint: string;
  noMint: string;
  yesRaw: string; // raw 6dp amounts locked
  noRaw: string;
  yes: number; // ui amounts
  no: number;
  tx: string; // latest lock transfer signature
  txs?: string[]; // ALL lock transfer signatures for this market (server verifies each on-chain)
  time: number; // ms epoch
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

async function pollConfirm(conn: Connection, sig: string): Promise<void> {
  for (let i = 0; i < 40; i++) {
    const st = await conn.getSignatureStatus(sig, { searchTransactionHistory: true }).catch(() => null);
    const v = st?.value;
    if (v?.err) throw new Error(`lock transfer failed on-chain: ${JSON.stringify(v.err)}`);
    if (v?.confirmationStatus === "confirmed" || v?.confirmationStatus === "finalized") return;
    await sleep(2500);
  }
  throw new Error("lock transfer not confirmed in time — check Solscan before retrying");
}

async function rawBalance(conn: Connection, owner: PublicKey, mint: PublicKey): Promise<{ raw: string; ui: number }> {
  try {
    const b = await conn.getTokenAccountBalance(getAssociatedTokenAddressSync(mint, owner));
    return { raw: b.value.amount, ui: Number(b.value.uiAmount ?? 0) };
  } catch {
    return { raw: "0", ui: 0 };
  }
}

/** Vault's on-chain YES/NO balances for a market (ui amounts). */
export async function readVaultBalances(
  conn: Connection,
  yesMint: PublicKey,
  noMint: PublicKey,
): Promise<{ yes: number; no: number }> {
  const [y, n] = await Promise.all([rawBalance(conn, VAULT_PK, yesMint), rawBalance(conn, VAULT_PK, noMint)]);
  return { yes: y.ui, no: n.ui };
}

/**
 * Lock ALL of the burner's YES+NO for a market into the vault.
 * One tx: create vault ATAs (idempotent, burner pays rent) + transfers.
 * Resolves only after on-chain confirmation AND a vault-balance check.
 */
export async function lockCollateral(
  conn: Connection,
  kp: Keypair,
  market: { pda: string; name: string; yesMint: PublicKey; noMint: PublicKey },
): Promise<LockRecord> {
  const owner = kp.publicKey;
  const [yesBal, noBal] = await Promise.all([
    rawBalance(conn, owner, market.yesMint),
    rawBalance(conn, owner, market.noMint),
  ]);
  if (yesBal.raw === "0" && noBal.raw === "0") throw new Error("No YES/NO balance to lock for this market");
  const tx = new Transaction();
  const legs = [
    { mint: market.yesMint, bal: yesBal },
    { mint: market.noMint, bal: noBal },
  ].filter((l) => l.bal.raw !== "0");
  for (const leg of legs) {
    const vaultAta = getAssociatedTokenAddressSync(leg.mint, VAULT_PK);
    const ownerAta = getAssociatedTokenAddressSync(leg.mint, owner);
    tx.add(createAssociatedTokenAccountIdempotentInstruction(owner, vaultAta, VAULT_PK, leg.mint));
    tx.add(createTransferInstruction(ownerAta, vaultAta, owner, BigInt(leg.bal.raw)));
  }
  tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
  tx.feePayer = owner;
  tx.sign(kp);
  const sig = await conn.sendRawTransaction(tx.serialize());
  await pollConfirm(conn, sig);
  const vault = await readVaultBalances(conn, market.yesMint, market.noMint);
  if (vault.yes + vault.no <= 0) throw new Error("Transfer confirmed but vault balance reads 0 — check Solscan");
  return {
    market: market.pda,
    marketName: market.name,
    yesMint: market.yesMint.toBase58(),
    noMint: market.noMint.toBase58(),
    yesRaw: yesBal.raw,
    noRaw: noBal.raw,
    yes: yesBal.ui,
    no: noBal.ui,
    tx: sig,
    txs: [sig],
    time: Date.now(),
  };
}

/**
 * Signed release attestation binding wallet + market + exact mints +
 * exact raw amounts + nonce + timestamp:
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

/** Ask the server to release a lock back to the burner. Throws on failure. */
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
