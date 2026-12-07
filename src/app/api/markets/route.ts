import { NextResponse, after } from "next/server";
import { Connection, Keypair, PublicKey, Transaction, VersionedTransaction } from "@solana/web3.js";
import { AnchorProvider } from "@anchor-lang/core";
import { PmAmmClient } from "@pm-amm/sdk";
import type { MarketAccount } from "@pm-amm/sdk";
import { fetchMarkets, marketState } from "../../../lib/pm-amm-helpers";
import { serializeMarket } from "../../../lib/market-serialize";
import type { MarketApiRow, MarketsApiResponse } from "../../../lib/market-serialize";
import { SEEDED_MARKET_PDAS } from "../../../lib/config";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Server-side market list so mobile browsers don't each fire a heavy
 * getProgramAccounts at the rate-limited public devnet RPCs (the cause of
 * "markets not loading" on phones: 429 storms + multi-minute stalls).
 *
 * Stale-while-revalidate (2026-12-07, same fix as /api/stats): the last good
 * payload is served immediately and refreshed in the background via after(),
 * so a cold instance never makes the visitor wait on getProgramAccounts.
 * On a truly empty cache a minimal loading payload is returned at once.
 */
const RPCS = ["https://devnet.rpcpool.com", "https://api.devnet.solana.com"];
const PROGRAM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
const MUSDC = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
const CACHE_MS = 45_000;
const MAX_ROWS = 60;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let cache: { at: number; data: MarketsApiResponse } | null = null;
let refreshing: Promise<void> | null = null;
/**
 * Herd guard: a cold hit on EVERY serverless instance starts its own full
 * scan, and N concurrent scans multiply the RPC 429s that slow them all
 * down. At most one refresh attempt per 45s per instance.
 */
let lastAttemptAt = 0;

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

const decodeName = (m: MarketAccount) => Buffer.from(m.name).toString().replace(/\0/g, "");

function toRow(pda: string, account: MarketAccount, seeded: boolean): MarketApiRow {
  const st = marketState(account);
  return {
    pda,
    name: decodeName(account),
    yesPrice: st.price,
    noPrice: 1 - st.price,
    endTs: account.endTs.toNumber(),
    yesMint: account.yesMint.toBase58(),
    noMint: account.noMint.toBase58(),
    seeded,
    account: serializeMarket(account),
  };
}

async function fetchOnce(rpc: string): Promise<MarketsApiResponse> {
  const conn = new Connection(rpc, { commitment: "confirmed", httpAgent: false });
  const client = readOnlyClient(conn);
  const now = Math.floor(Date.now() / 1000);

  // Seeded markets first (cheap fetchMultiple, always included).
  const seededPks = SEEDED_MARKET_PDAS.map((p) => new PublicKey(p));
  const seededAccts = await fetchMarkets(client, seededPks);
  const rows: MarketApiRow[] = [];
  const seen = new Set<string>();
  seededAccts.forEach((acct, i) => {
    if (!acct) return;
    const pda = SEEDED_MARKET_PDAS[i];
    seen.add(pda);
    rows.push(toRow(pda, acct, true));
  });

  // Bounded set of live public markets (one getProgramAccounts per window).
  // Hourly markets (other teams' 1h markets) are hidden from the main list:
  // only public markets living longer than 24h are shown, longest-lived
  // first. We cannot delete them from pm-AMM — this is display only.
  // Seeded markets are always included above, regardless of expiry.
  const all = await client.fetchAllMarkets(443);
  const live = all
    .map((r) => ({ pda: r.publicKey.toBase58(), account: r.account }))
    .filter((r) => !seen.has(r.pda))
    .filter((r) => !r.account.resolved && r.account.endTs.toNumber() > now + 86_400)
    .filter((r) => !decodeName(r.account).toLowerCase().includes("capmarkets"))
    .sort((a, b) => b.account.endTs.toNumber() - a.account.endTs.toNumber());
  for (const r of live) {
    if (rows.length >= MAX_ROWS) break;
    rows.push(toRow(r.pda, r.account, false));
  }
  return { generatedAt: Date.now(), markets: rows };
}

export async function GET() {
  if (cache) {
    if (Date.now() - cache.at >= CACHE_MS) {
      after(() => scheduleRefresh());
      return NextResponse.json({ ...cache.data, stale: true });
    }
    return NextResponse.json(cache.data);
  }
  after(() => scheduleRefresh());
  return NextResponse.json({ generatedAt: 0, loading: true, markets: [] });
}

async function refreshOnce(): Promise<void> {
  let lastErr: unknown;
  for (const rpc of RPCS) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const data = await fetchOnce(rpc);
        cache = { at: Date.now(), data };
        return;
      } catch (e) {
        lastErr = e;
        await sleep(1200 * (attempt + 1));
      }
    }
  }
  // Failed refresh: keep the old cache (served stale); log for diagnosis.
  console.error("[markets] refresh failed:", String(lastErr).slice(0, 200));
}

/**
 * Single-flight background refresh; safe to call from any request.
 * Returns the in-flight promise so after() can await it — on serverless
 * the function is frozen after the response unless the after() callback
 * returns a promise for its work (returning void lets the refresh die
 * mid-scan; observed live 2026-12-07: cache stayed empty 35s+).
 */
function scheduleRefresh(): Promise<void> {
  if (refreshing) return refreshing;
  if (Date.now() - lastAttemptAt < 45_000) return Promise.resolve();
  lastAttemptAt = Date.now();
  refreshing = refreshOnce().catch(() => undefined).finally(() => { refreshing = null; });
  return refreshing;
}
