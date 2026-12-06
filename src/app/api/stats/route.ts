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
 */
const RPCS = ["https://devnet.rpcpool.com", "https://api.devnet.solana.com"];
const PROGRAM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
const MUSDC = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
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
  if (cache && Date.now() - cache.at < 60_000) return NextResponse.json(cache.data);
  const refs: MarketRef[] = [
    { pda: TRACTION_MARKET_PDA, name: TRACTION_MARKET_NAME },
    { pda: DEMO_MARKET_PDA, name: DEMO_MARKET_NAME },
    { pda: PRIZE_MARKET_PDA, name: PRIZE_MARKET_NAME },
  ].filter((r) => r.pda);
  let lastErr: unknown;
  for (const rpc of RPCS) {
    try {
      const conn = new Connection(rpc, { commitment: "confirmed", httpAgent: false });
      const data = await fetchStats(conn, await withMints(conn, refs), 200);
      cache = { at: Date.now(), data };
      return NextResponse.json(data);
    } catch (e) { lastErr = e; }
  }
  return NextResponse.json({ error: String(lastErr).slice(0, 200) }, { status: 502 });
}
