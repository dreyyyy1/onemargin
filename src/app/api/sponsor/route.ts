import { NextResponse } from "next/server";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import bs58 from "bs58";

/**
 * Sponsored devnet SOL for burner fee-payers.
 *
 * The pm-AMM faucet sometimes returns mUSDC with `sol: 0`
 * (solSkipped: "reserve"), leaving fresh burners unable to pay tx fees
 * ("This account may not be used to pay transaction fees"). This route
 * tops up any wallet below the fee threshold with a fixed 0.005 devnet SOL
 * from the sponsor keypair in SPONSOR_SECRET (base58 secret key, server-only
 * env var — never NEXT_PUBLIC_). Devnet only; the SOL has no real value.
 */
const RPCS = ["https://devnet.rpcpool.com", "https://api.devnet.solana.com"];
const THRESHOLD_LAMPORTS = 0.003 * LAMPORTS_PER_SOL;
const TOPUP_LAMPORTS = 0.005 * LAMPORTS_PER_SOL;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Rate limits (in-memory, per server instance): without these, any loop
// could drain the sponsor wallet 0.005 SOL at a time and kill the demo.
const WALLET_COOLDOWN_MS = 60 * 60 * 1000; // 1 top-up per wallet per hour
const GLOBAL_CAP_PER_HOUR = 20;
const lastTopUpByWallet = new Map<string, number>();
const topUpTimes: number[] = [];

function rateLimited(wallet: string): string | null {
  const now = Date.now();
  while (topUpTimes.length && now - topUpTimes[0] > WALLET_COOLDOWN_MS) topUpTimes.shift();
  const last = lastTopUpByWallet.get(wallet);
  if (last && now - last < WALLET_COOLDOWN_MS) return "sponsor cooldown: this wallet was topped up within the last hour";
  if (topUpTimes.length >= GLOBAL_CAP_PER_HOUR) return "sponsor busy: hourly top-up cap reached, retry later";
  return null;
}

function recordTopUp(wallet: string) {
  const now = Date.now();
  lastTopUpByWallet.set(wallet, now);
  topUpTimes.push(now);
}

function sponsorKeypair(): Keypair | null {
  const secret = process.env.SPONSOR_SECRET;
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
    if (v?.err) throw new Error(`sponsor transfer failed on-chain: ${JSON.stringify(v.err)}`);
    if (v?.confirmationStatus === "confirmed" || v?.confirmationStatus === "finalized") return;
    await sleep(2000);
  }
  throw new Error("sponsor transfer not confirmed in time");
}

async function topUp(sponsor: Keypair, wallet: PublicKey): Promise<string> {
  let lastErr: unknown;
  for (const rpc of RPCS) {
    try {
      const conn = new Connection(rpc, { commitment: "confirmed", httpAgent: false });
      const tx = new Transaction().add(
        SystemProgram.transfer({ fromPubkey: sponsor.publicKey, toPubkey: wallet, lamports: TOPUP_LAMPORTS }),
      );
      tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
      tx.feePayer = sponsor.publicKey;
      tx.sign(sponsor);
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
  const sponsor = sponsorKeypair();
  if (!sponsor) return NextResponse.json({ error: "sponsor not configured" }, { status: 503 });
  let wallet: PublicKey;
  try {
    const body = (await req.json()) as { wallet?: string };
    wallet = new PublicKey(body.wallet ?? "");
  } catch {
    return NextResponse.json({ error: "invalid wallet" }, { status: 400 });
  }
  try {
    const conn = new Connection(RPCS[0], { commitment: "confirmed", httpAgent: false });
    const balance = await conn.getBalance(wallet);
    if (balance >= THRESHOLD_LAMPORTS) return NextResponse.json({ ok: true, skipped: true, balance });
    const limited = rateLimited(wallet.toBase58());
    if (limited) return NextResponse.json({ error: limited }, { status: 429 });
    const signature = await topUp(sponsor, wallet);
    recordTopUp(wallet.toBase58());
    return NextResponse.json({ ok: true, signature, lamports: TOPUP_LAMPORTS });
  } catch (e) {
    return NextResponse.json({ error: String(e).slice(0, 200) }, { status: 502 });
  }
}
