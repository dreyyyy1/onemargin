import { NextResponse } from "next/server";
import { Connection, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import type { ParsedTransactionWithMeta, TokenBalance } from "@solana/web3.js";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { AnchorProvider, Wallet } from "@anchor-lang/core";
import { PmAmmClient } from "@pm-amm/sdk";
import bs58 from "bs58";
import nacl from "tweetnacl";

/**
 * Vault release (devnet) — chain-verified, stateless accounting.
 *
 * The burner signs
 *   onemargin-release:<wallet>:<market>:<yesMint>:<yesRaw>:<noMint>:<noRaw>:<nonce>:<ts>
 * attesting its preview positions are closed (the UI enforces zero open
 * positions before calling). This route:
 *   1. verifies the ed25519 signature and that EVERY body field equals the
 *      signed field (mint + exact raw amounts are bound into the signature);
 *   2. whitelists mints: yesMint/noMint must be the claimed pm-AMM market's
 *      own outcome mints (fetched on-chain) — mUSDC or any other mint is
 *      rejected outright;
 *   3. verifies each presented lockTx on-chain: the tx succeeded, the
 *      wallet signed it, and raw token-balance deltas show an exact
 *      wallet → vault transfer of the outcome mints. Locked amounts are
 *      summed from chain, never trusted from the request;
 *   4. computes already-released amounts by scanning the vault ATA's
 *      recent signatures (bounded, see SCAN_LIMIT) for vault → wallet
 *      transfers of those mints since the earliest lock slot;
 *   5. releases at most (verified locked − already released) per mint,
 *      signed by VAULT_SECRET (base58 secret key, server-only env —
 *      never NEXT_PUBLIC_).
 *
 * Replay: nonces are remembered in-memory for 10 min (best-effort per
 * serverless instance); the chain-derived already-released accounting is
 * the durable protection — a replayed request finds locked − released = 0.
 *
 * Honest scope: positions are off-chain previews, so "no release while
 * credit is in use" is enforced by the UI + this signed attestation, not
 * by a program. The vault is one shared custodial account; per-user PDA
 * vaults in an Anchor program (release instruction carries exact mint +
 * amount, program refuses release while credit is in use, no server key)
 * are the production design — see README roadmap.
 */
const RPCS = ["https://devnet.rpcpool.com", "https://api.devnet.solana.com"];
const PM_AMM_PROGRAM = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
const MUSDC_MINT = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
const MAX_SKEW_SECS = 600; // signed message must be <10 min old
const LOCK_GRACE_SECS = 7 * 24 * 3600; // lock tx may land up to 7d after market end
const SCAN_LIMIT = 50; // vault-ATA signatures scanned for prior releases (fail closed beyond this)
const MAX_LOCK_TXS = 5;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class Reject extends Error {
  status: number;
  constructor(status: number, msg: string) {
    super(msg);
    this.status = status;
  }
}

// Best-effort replay guard (per instance). Chain accounting is authoritative.
const seenNonces = new Map<string, number>();
function nonceSeen(nonce: string): boolean {
  const now = Date.now();
  for (const [n, t] of seenNonces) if (now - t > MAX_SKEW_SECS * 1000) seenNonces.delete(n);
  return seenNonces.has(nonce);
}

function vaultKeypair(): Keypair | null {
  const secret = process.env.VAULT_SECRET;
  if (!secret) return null;
  try {
    return Keypair.fromSecretKey(bs58.decode(secret.trim()));
  } catch {
    return null;
  }
}

interface ReleaseBody {
  wallet?: string; market?: string; yesMint?: string; noMint?: string;
  yesRaw?: string; noRaw?: string; lockTxs?: string[];
  message?: string; signature?: string;
}

interface ParsedRelease {
  wallet: PublicKey; market: PublicKey; yesMint: PublicKey; noMint: PublicKey;
  yesRaw: bigint; noRaw: bigint; lockTxs: string[]; nonce: string;
}

/** Verify signature + that every signed field equals the body field. */
function verifyRelease(body: ReleaseBody): ParsedRelease {
  const wallet = new PublicKey(body.wallet ?? "");
  const market = new PublicKey(body.market ?? "");
  const yesMint = new PublicKey(body.yesMint ?? "");
  const noMint = new PublicKey(body.noMint ?? "");
  const yesRaw = BigInt(body.yesRaw ?? "0");
  const noRaw = BigInt(body.noRaw ?? "0");
  if (!body.message || !body.signature) throw new Reject(400, "missing fields");
  if (yesRaw < BigInt(0) || noRaw < BigInt(0) || (yesRaw === BigInt(0) && noRaw === BigInt(0))) {
    throw new Reject(400, "bad amounts");
  }
  const lockTxs = body.lockTxs ?? [];
  if (!Array.isArray(lockTxs) || lockTxs.length === 0 || lockTxs.length > MAX_LOCK_TXS) {
    throw new Reject(400, "lockTxs required (1-5 lock transaction signatures)");
  }
  for (const s of lockTxs) bs58.decode(s); // throws on malformed signature

  const p = body.message.split(":");
  // onemargin-release:<wallet>:<market>:<yesMint>:<yesRaw>:<noMint>:<noRaw>:<nonce>:<ts>
  if (p.length !== 9 || p[0] !== "onemargin-release") throw new Reject(401, "bad message format");
  if (
    p[1] !== wallet.toBase58() || p[2] !== market.toBase58() ||
    p[3] !== yesMint.toBase58() || p[4] !== yesRaw.toString() ||
    p[5] !== noMint.toBase58() || p[6] !== noRaw.toString()
  ) {
    throw new Reject(401, "signed fields do not match request body");
  }
  const nonce = p[7];
  if (!/^[0-9a-f]{16,64}$/.test(nonce)) throw new Reject(401, "bad nonce");
  const ts = Number(p[8]);
  if (!Number.isFinite(ts) || Math.abs(Math.floor(Date.now() / 1000) - ts) > MAX_SKEW_SECS) {
    throw new Reject(401, "signed message expired");
  }
  let ok = false;
  try {
    ok = nacl.sign.detached.verify(
      new TextEncoder().encode(body.message),
      bs58.decode(body.signature),
      wallet.toBytes(),
    );
  } catch {
    ok = false;
  }
  if (!ok) throw new Reject(401, "signature verification failed");
  if (nonceSeen(nonce)) throw new Reject(409, "nonce already used (replay)");
  return { wallet, market, yesMint, noMint, yesRaw, noRaw, lockTxs, nonce };
}

/** Net RAW token delta per mint for one owner in a tx (exact, no floats). */
function ownerRawDeltas(tx: ParsedTransactionWithMeta, owner: string): Map<string, bigint> {
  const pre = new Map<number, TokenBalance>((tx.meta?.preTokenBalances ?? []).map((b) => [b.accountIndex, b]));
  const out = new Map<string, bigint>();
  for (const b of tx.meta?.postTokenBalances ?? []) {
    if (b.owner !== owner) continue;
    const before = BigInt(pre.get(b.accountIndex)?.uiTokenAmount.amount ?? "0");
    const delta = BigInt(b.uiTokenAmount.amount) - before;
    if (delta !== BigInt(0)) out.set(b.mint, (out.get(b.mint) ?? BigInt(0)) + delta);
  }
  return out;
}

async function parsedTx(conn: Connection, sig: string): Promise<ParsedTransactionWithMeta> {
  const tx = await conn.getParsedTransaction(sig, { maxSupportedTransactionVersion: 0, commitment: "confirmed" });
  if (!tx || !tx.meta) throw new Reject(404, `transaction not found: ${sig.slice(0, 12)}…`);
  if (tx.meta.err) throw new Reject(403, `transaction failed on-chain: ${sig.slice(0, 12)}…`);
  return tx;
}

/**
 * Verify lock txs: wallet-signed, successful, in the market's time window,
 * with exact wallet → vault raw transfers of the outcome mints.
 * Returns verified locked raw amounts per mint + earliest lock slot.
 */
async function verifiedLocked(
  conn: Connection,
  r: ParsedRelease,
  vaultAddr: string,
  startTs: number,
  endTs: number,
): Promise<{ locked: Map<string, bigint>; minSlot: number }> {
  const locked = new Map<string, bigint>();
  let minSlot = Number.POSITIVE_INFINITY;
  const walletAddr = r.wallet.toBase58();
  for (const sig of r.lockTxs) {
    const tx = await parsedTx(conn, sig);
    const signer = tx.transaction.message.accountKeys.some((k) => k.signer && k.pubkey.toBase58() === walletAddr);
    if (!signer) throw new Reject(403, "lock tx was not signed by this wallet");
    const bt = tx.blockTime ?? 0;
    if (bt < startTs - 3600 || bt > endTs + LOCK_GRACE_SECS) {
      throw new Reject(403, "lock tx outside the market's time window");
    }
    const wDeltas = ownerRawDeltas(tx, walletAddr);
    const vDeltas = ownerRawDeltas(tx, vaultAddr);
    let legs = 0;
    for (const mint of [r.yesMint.toBase58(), r.noMint.toBase58()]) {
      const w = wDeltas.get(mint) ?? BigInt(0);
      const v = vDeltas.get(mint) ?? BigInt(0);
      if (w === BigInt(0) && v === BigInt(0)) continue;
      if (w >= BigInt(0) || v <= BigInt(0) || -w !== v) {
        throw new Reject(403, "lock tx deltas are not an exact wallet→vault transfer");
      }
      locked.set(mint, (locked.get(mint) ?? BigInt(0)) + v);
      legs++;
    }
    if (legs === 0) throw new Reject(403, "lock tx moved no outcome tokens to the vault");
    minSlot = Math.min(minSlot, tx.slot);
  }
  return { locked, minSlot };
}

/**
 * Sum prior vault → wallet releases of `mint` since `minSlot` by scanning
 * the vault ATA's recent signatures. Fails closed if the bounded scan
 * cannot reach back to the earliest lock.
 */
async function alreadyReleased(
  conn: Connection,
  vault: PublicKey,
  wallet: PublicKey,
  mint: PublicKey,
  minSlot: number,
  exclude: Set<string>,
): Promise<bigint> {
  const vaultAta = getAssociatedTokenAddressSync(mint, vault);
  const sigs = await conn.getSignaturesForAddress(vaultAta, { limit: SCAN_LIMIT });
  if (sigs.length >= SCAN_LIMIT && sigs[sigs.length - 1].slot > minSlot) {
    throw new Reject(409, "release scan limit exceeded — cannot verify accounting");
  }
  let released = BigInt(0);
  const vaultAddr = vault.toBase58();
  const walletAddr = wallet.toBase58();
  const mintAddr = mint.toBase58();
  for (const s of sigs) {
    if (s.err || s.slot < minSlot || exclude.has(s.signature)) continue;
    const tx = await parsedTx(conn, s.signature).catch(() => null);
    if (!tx) continue;
    const v = ownerRawDeltas(tx, vaultAddr).get(mintAddr) ?? BigInt(0);
    const w = ownerRawDeltas(tx, walletAddr).get(mintAddr) ?? BigInt(0);
    if (v < BigInt(0) && w > BigInt(0)) released += -v < w ? -v : w;
  }
  return released;
}

async function pollConfirm(conn: Connection, sig: string): Promise<void> {
  for (let i = 0; i < 30; i++) {
    const st = await conn.getSignatureStatus(sig, { searchTransactionHistory: true }).catch(() => null);
    const v = st?.value;
    if (v?.err) throw new Error(`release transfer failed on-chain: ${JSON.stringify(v.err)}`);
    if (v?.confirmationStatus === "confirmed" || v?.confirmationStatus === "finalized") return;
    await sleep(2000);
  }
  throw new Error("release transfer not confirmed in time");
}

async function rawBalance(conn: Connection, owner: PublicKey, mint: PublicKey): Promise<bigint> {
  try {
    const b = await conn.getTokenAccountBalance(getAssociatedTokenAddressSync(mint, owner));
    return BigInt(b.value.amount);
  } catch {
    return BigInt(0);
  }
}

async function runRelease(conn: Connection, vault: Keypair, r: ParsedRelease): Promise<string> {
  // Whitelist: claimed mints must be the market's own outcome mints.
  const provider = new AnchorProvider(conn, new Wallet(vault), { commitment: "confirmed" });
  const client = PmAmmClient.fromProvider(provider, PM_AMM_PROGRAM, MUSDC_MINT);
  const mkt = await client.fetchMarket(r.market).catch(() => null);
  if (!mkt) throw new Reject(404, "market not found");
  if (!mkt.yesMint.equals(r.yesMint) || !mkt.noMint.equals(r.noMint)) {
    throw new Reject(403, "mints are not this market's outcome tokens");
  }
  const startTs = mkt.startTs.toNumber();
  const endTs = mkt.endTs.toNumber();

  const vaultAddr = vault.publicKey.toBase58();
  const { locked, minSlot } = await verifiedLocked(conn, r, vaultAddr, startTs, endTs);
  const exclude = new Set(r.lockTxs);

  const legs = [
    { mint: r.yesMint, want: r.yesRaw },
    { mint: r.noMint, want: r.noRaw },
  ].filter((l) => l.want > BigInt(0));

  for (const leg of legs) {
    const lockedAmt = locked.get(leg.mint.toBase58()) ?? BigInt(0);
    const released = await alreadyReleased(conn, vault.publicKey, r.wallet, leg.mint, minSlot, exclude);
    if (leg.want > lockedAmt - released) {
      throw new Reject(409, "release exceeds verified locked amount (net of prior releases)");
    }
    const bal = await rawBalance(conn, vault.publicKey, leg.mint);
    if (bal < leg.want) throw new Reject(409, "vault balance below requested release");
  }

  const tx = new Transaction();
  for (const leg of legs) {
    const vaultAta = getAssociatedTokenAddressSync(leg.mint, vault.publicKey);
    const walletAta = getAssociatedTokenAddressSync(leg.mint, r.wallet);
    tx.add(createAssociatedTokenAccountIdempotentInstruction(vault.publicKey, walletAta, r.wallet, leg.mint));
    tx.add(createTransferInstruction(vaultAta, walletAta, vault.publicKey, leg.want));
  }
  tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
  tx.feePayer = vault.publicKey;
  tx.sign(vault);
  const sig = await conn.sendRawTransaction(tx.serialize());
  await pollConfirm(conn, sig);
  return sig;
}

export async function POST(req: Request) {
  const vault = vaultKeypair();
  if (!vault) return NextResponse.json({ error: "vault not configured" }, { status: 503 });
  let r: ParsedRelease;
  try {
    const body = (await req.json()) as ReleaseBody;
    r = verifyRelease(body);
  } catch (e) {
    if (e instanceof Reject) return NextResponse.json({ error: e.message }, { status: e.status });
    return NextResponse.json({ error: "invalid request" }, { status: 400 });
  }
  let lastErr: unknown;
  for (const rpc of RPCS) {
    try {
      const conn = new Connection(rpc, { commitment: "confirmed", httpAgent: false });
      const sig = await runRelease(conn, vault, r);
      seenNonces.set(r.nonce, Date.now());
      return NextResponse.json({ ok: true, signature: sig });
    } catch (e) {
      if (e instanceof Reject) return NextResponse.json({ error: e.message }, { status: e.status });
      lastErr = e;
    }
  }
  return NextResponse.json({ error: String(lastErr).slice(0, 200) }, { status: 502 });
}
