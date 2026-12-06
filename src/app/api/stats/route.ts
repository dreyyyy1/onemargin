import { NextResponse } from "next/server";
import { Connection, Keypair, PublicKey, Transaction, VersionedTransaction } from "@solana/web3.js";
import { AnchorProvider } from "@anchor-lang/core";
import { PmAmmClient } from "@pm-amm/sdk";
import { fetchStats } from "../../../lib/stats";
import type { MarketRef, StatsResponse } from "../../../lib/stats";
import { DEMO_MARKET_NAME, DEMO_MARKET_PDA, PRIZE_MARKET_NAME, PRIZE_MARKET_PDA, TRACTION_MARKET_NAME, TRACTION_MARKET_PDA } from "../../../lib/config";

/**
 * Public traction stats for judges: real on-chain trades on the seeded
 * markets (see lib/stats.ts for the counting method). Read-only; uses a
 * throwaway keypair only to construct the SDK client for market reads.
 * Cached in-memory for 60s so judge refreshes don't hammer the RPC.
 *
 * Resilience: public devnet RPCs throttle getParsedTransactions per-method
 * (429 "Too many requests for a specific RPC call"), which used to surface
 * as multi-minute hangs and 502s. lib/stats now reads txs via getTransaction
 * (json), which is not throttled the same way; plus retry across both RPCs,
 * a smaller signature window, and stale-on-error — once any good payload
 * exists it is served (marked `stale: true`, original generatedAt) instead
 * of failing.
 */
const RPCS = ["https://devnet.rpcpool.com", "https://api.devnet.solana.com"];
const PROGRAM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
const MUSDC = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
const CACHE_MS = 60_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let cache: { at: number; data: StatsResponse } | null = null;

function readOnlyClient(conn: Connection): PmAmmClient {
  const kp = Keypair.generate();
  const sign = <T extends Transaction | VersionedTransaction>(tx: T): T => tx;
  const wallet = {
    publicKey: kp.publicKey, payer: kp,
    signTransaction: async <T extends Transaction | VersionedTransaction>(tx: T) => sign(tx),
    signAllTransactions: async <T extends Transaction | VersionedTransaction>(txs: T[]) => txs.map(sign),
  };
  return PmAmmClient.fromProvider(new AnchorProvider(conn, wallet, { commitment: "confirmed" }), PROGRAM_ID, MUSDC);
}

async function withMints(conn: Connection, refs: MarketRef[]): Promise<MarketRef[]> {
  try {
    const client = readOnlyClient(conn);
    return await Promise.all(refs.map(async (r) => {
      const acct = await client.fetchMarket(new PublicKey(r.pda)).catch(() => null);
      return acct ? { ...r, yesMint: acct.yesMint.toBase58(), noMint: acct.noMint.toBase58() } : r;
    }));
  } catch { return refs; }
}

export async function GET() {
  if (cache && Date.now() - cache.at < CACHE_MS) return NextResponse.json(cache.data);
  const refs: MarketRef[] = [
    { pda: TRACTION_MARKET_PDA, name: TRACTION_MARKET_NAME },
    { pda: DEMO_MARKET_PDA, name: DEMO_MARKET_NAME },
    { pda: PRIZE_MARKET_PDA, name: PRIZE_MARKET_NAME },
  ].filter((r) => r.pda);
  let lastErr: unknown;
  // One pass per RPC (fetchStats retries internally); a second full pass
  // under throttling just multiplies the load that caused the 429s.
  for (const rpc of RPCS) {
    try {
      const conn = new Connection(rpc, { commitment: "confirmed", httpAgent: false });
      const data = await fetchStats(conn, await withMints(conn, refs), 40);
      cache = { at: Date.now(), data };
      return NextResponse.json(data);
    } catch (e) {
      lastErr = e;
      await sleep(2000);
    }
  }
  // Never 502 when a previous good payload exists.
  if (cache) return NextResponse.json({ ...cache.data, stale: true });
  return NextResponse.json({ error: String(lastErr).slice(0, 200) }, { status: 502 });
}
