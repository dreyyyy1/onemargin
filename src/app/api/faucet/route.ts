import { NextResponse } from "next/server";
import { Connection, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import bs58 from "bs58";

/**
 * OneMargin mUSDC drip — fallback when the pm-AMM faucet is capped.
 *
 * The pm-AMM faucet (https://pm-amm-devnet.vercel.app/api/faucet) has a
 * GLOBAL daily cap: it answers HTTP 429 {"error":"The faucet hit its daily
 * cap — try again in 9 h"} even for wallets that never claimed. A fresh
 * visitor then gets 0 mUSDC and cannot trade at all. This route sends a
 * small 10 mUSDC drip from the builder wallet (DRIP_SECRET, base58 secret
 * key, server-only env var — never NEXT_PUBLIC_) so a visitor can still
 * make $5 test trades and try the lock demo. Devnet only; mUSDC has no
 * real value. The pm-AMM faucet stays the first choice in the client
 * (free, 1,000 mUSDC); this route is called only when it fails.
 */
const RPCS = ["https://devnet.rpcpool.com", "https://api.devnet.solana.com"];
const USDC_MINT = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ"); // mUSDC, 6 dp
const DRIP_RAW = 10_000_000; // 10 mUSDC
const SKIP_ABOVE_RAW = 10_000_000; // wallet already has >= 10 mUSDC: no drip needed
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Rate limits (in-memory, per server instance): without these, one loop
// could drain the builder's mUSDC 20 at a time and kill the demo.
const WALLET_COOLDOWN_MS = 24 * 60 * 60 * 1000; // 1 drip per wallet per 24h
const GLOBAL_CAP_PER_DAY = 40; // ~400 mUSDC/day max draw on the builder
const lastDripByWallet = new Map<string, number>();
const dripTimes: number[] = [];

function rateLimited(wallet: string): string | null {
  const now = Date.now();
  while (dripTimes.length && now - dripTimes[0] > WALLET_COOLDOWN_MS) dripTimes.shift();
  const last = lastDripByWallet.get(wallet);
  if (last && now - last < WALLET_COOLDOWN_MS)
    return "drip cooldown: this wallet was dripped within the last 24 hours";
  if (dripTimes.length >= GLOBAL_CAP_PER_DAY)
    return "drip busy: daily drip cap reached, try again tomorrow";
  return null;
}

function recordDrip(wallet: string) {
  const now = Date.now();
  lastDripByWallet.set(wallet, now);
  dripTimes.push(now);
}

function dripKeypair(): Keypair | null {
  const secret = process.env.DRIP_SECRET;
  if (!secret) return null;
  try {
    return Keypair.fromSecretKey(bs58.decode(secret.trim()));
  } catch {
    return null;
  }
}

async function pollConfirm(conn: Connection, sig: string): Promise<void> {
  for (let i = 0; i < 30; i++) {
    const st = await conn.getSignatureStatus(sig, { searchTransactionHistory: true }).catch(() => null);
    const v = st?.value;
    if (v?.err) throw new Error(`drip transfer failed on-chain: ${JSON.stringify(v.err)}`);
    if (v?.confirmationStatus === "confirmed" || v?.confirmationStatus === "finalized") return;
    await sleep(2000);
  }
  throw new Error("drip transfer not confirmed in time");
}

async function drip(builder: Keypair, wallet: PublicKey): Promise<string> {
  let lastErr: unknown;
  for (const rpc of RPCS) {
    try {
      const conn = new Connection(rpc, { commitment: "confirmed", httpAgent: false });
      const ata = getAssociatedTokenAddressSync(USDC_MINT, wallet);
      const builderAta = getAssociatedTokenAddressSync(USDC_MINT, builder.publicKey);
      const tx = new Transaction().add(
        createAssociatedTokenAccountIdempotentInstruction(builder.publicKey, ata, wallet, USDC_MINT),
        createTransferInstruction(builderAta, ata, builder.publicKey, DRIP_RAW),
      );
      tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
      tx.feePayer = builder.publicKey;
      tx.sign(builder);
      const sig = await conn.sendRawTransaction(tx.serialize());
      await pollConfirm(conn, sig);
      return sig;
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

export async function POST(req: Request) {
  const builder = dripKeypair();
  if (!builder) return NextResponse.json({ error: "drip not configured" }, { status: 503 });
  let wallet: PublicKey;
  try {
    const body = (await req.json()) as { wallet?: string };
    wallet = new PublicKey(body.wallet ?? "");
  } catch {
    return NextResponse.json({ error: "invalid wallet" }, { status: 400 });
  }
  try {
    const conn = new Connection(RPCS[0], { commitment: "confirmed", httpAgent: false });
    const ata = getAssociatedTokenAddressSync(USDC_MINT, wallet);
    const bal = await conn.getTokenAccountBalance(ata).catch(() => null);
    if (bal && Number(bal.value.amount) >= SKIP_ABOVE_RAW)
      return NextResponse.json({ ok: true, skipped: true, usdc: Number(bal.value.uiAmount ?? 0) });
    const builderAta = getAssociatedTokenAddressSync(USDC_MINT, builder.publicKey);
    const builderBal = await conn.getTokenAccountBalance(builderAta).catch(() => null);
    if (!builderBal || Number(builderBal.value.amount) < DRIP_RAW)
      return NextResponse.json({ error: "drip empty: builder mUSDC exhausted, try the pm-AMM faucet later" }, { status: 503 });
    const limited = rateLimited(wallet.toBase58());
    if (limited) return NextResponse.json({ error: limited }, { status: 429 });
    const signature = await drip(builder, wallet);
    recordDrip(wallet.toBase58());
    return NextResponse.json({ ok: true, signature, amount: 10, source: "drip" });
  } catch (e) {
    return NextResponse.json({ error: String(e).slice(0, 200) }, { status: 502 });
  }
}
