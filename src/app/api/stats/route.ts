import { NextResponse, after } from "next/server";
import { Connection, Keypair, PublicKey, Transaction, VersionedTransaction } from "@solana/web3.js";
import { AnchorProvider } from "@anchor-lang/core";
import { PmAmmClient } from "@pm-amm/sdk";
import { fetchStats, fetchStatsIncremental, METHOD } from "../../../lib/stats";
import type { MarketRef, StatsResponse } from "../../../lib/stats";
import seedFile from "../../../lib/stats-seed.json";
import { DEMO_MARKET_NAME, DEMO_MARKET_PDA, MONTHLY_55_MARKET_NAME, MONTHLY_55_MARKET_PDA, MONTHLY_70_MARKET_NAME, MONTHLY_70_MARKET_PDA, PRIZE_MARKET_NAME, PRIZE_MARKET_PDA, TRACTION_MARKET_NAME, TRACTION_MARKET_PDA } from "../../../lib/config";

export const dynamic = "force-dynamic";
/** Background refresh budget: an incremental refresh is ~1-3s when nothing
 * is new (one signature-list call per market past each cursor); a first
 * full scan is ~15-25s. Both fit the 60s serverless limit. */
export const maxDuration = 60;

/**
 * Public traction stats for judges: real on-chain trades on the seeded
 * markets (see lib/stats.ts for the counting method). Read-only; uses a
 * throwaway keypair only to construct the SDK client for market reads.
 *
 * Stale-while-revalidate (fixed 2026-12-07: cold hits used to take ~90s
 * because a cache miss blocked the response on a full sequential on-chain
 * scan against throttled public devnet RPCs, and the 60s in-memory cache
 * expired on every serverless cold start):
 * - Cache exists: it is served IMMEDIATELY. If older than CACHE_MS it is
 *   marked stale and a refresh runs in the background via after() — the
 *   visitor never waits on the scan.
 * - Cache empty (first hit on a fresh instance): a minimal loading payload
 *   is returned at once and the refresh runs in the background; the client
 *   polls again a few seconds later.
 * - A failed refresh never clears the cache: the last good payload keeps
 *   being served (stale) instead of a 502.
 * Fresh window is 5 min — traction changes slowly, and the incremental
 * refresh in lib/stats.ts costs only signatures newer than each market's
 * cursor (usually none), so a refresh finishes in seconds and the site
 * self-updates without any external seed push.
 */
const RPCS = ["https://devnet.rpcpool.com", "https://api.devnet.solana.com"];
const PROGRAM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
const MUSDC = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
const CACHE_MS = 300_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/**
 * Seeded cache: a snapshot of verified on-chain traction (see
 * lib/stats-seed.json) so a cold serverless instance serves REAL numbers
 * instantly instead of a loading placeholder for minutes while the first
 * scan fights RPC throttling. The payload is honestly old (generatedAt is
 * the snapshot time, served with stale: true) and the background refresh
 * replaces it with fresh data. New trades since the snapshot appear as soon
 * as any refresh completes.
 */
const seedPayload = seedFile.payload as StatsResponse;
let cache: { at: number; data: StatsResponse } | null = { at: seedPayload.generatedAt, data: seedPayload };
let refreshing: Promise<void> | null = null;
/**
 * Herd guard: a cold hit on EVERY serverless instance starts its own full
 * scan, and N concurrent scans multiply the RPC 429s that slow them all
 * down. At most one refresh attempt per 45s per instance.
 */
let lastAttemptAt = 0;
/** Market mints never change; fetching them on every refresh wasted 5 calls. */
const mintCache = new Map<string, { yesMint: string; noMint: string }>();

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

function marketRefs(): MarketRef[] {
  return [
    { pda: TRACTION_MARKET_PDA, name: TRACTION_MARKET_NAME },
    { pda: DEMO_MARKET_PDA, name: DEMO_MARKET_NAME },
    { pda: MONTHLY_55_MARKET_PDA, name: MONTHLY_55_MARKET_NAME },
    { pda: MONTHLY_70_MARKET_PDA, name: MONTHLY_70_MARKET_NAME },
    { pda: PRIZE_MARKET_PDA, name: PRIZE_MARKET_NAME },
  ].filter((r) => r.pda);
}

function loadingPayload(): StatsResponse {
  return {
    generatedAt: 0, loading: true, method: METHOD, recent: [],
    markets: marketRefs().map((r) => ({ pda: r.pda, name: r.name, trades: 0, volumeUsdc: 0, lastTrade: null })),
    totals: { trades: 0, traders: 0, externalTraders: 0, internalTraders: 0, volumeUsdc: 0, volumeUnknown: 0, lastTrade: null },
  };
}

async function withMints(conns: Connection[], refs: MarketRef[]): Promise<MarketRef[]> {
  try {
    return await Promise.all(refs.map(async (r, i) => {
      const cached = mintCache.get(r.pda);
      if (cached) return { ...r, ...cached };
      const client = readOnlyClient(conns[i % conns.length]);
      const acct = await client.fetchMarket(new PublicKey(r.pda)).catch(() => null);
      if (!acct) return r;
      const mints = { yesMint: acct.yesMint.toBase58(), noMint: acct.noMint.toBase58() };
      mintCache.set(r.pda, mints);
      return { ...r, ...mints };
    }));
  } catch { return refs; }
}

async function refreshOnce(): Promise<void> {
  const refs = marketRefs();
  const conns = RPCS.map((rpc) => new Connection(rpc, { commitment: "confirmed", httpAgent: false }));
  let lastErr: unknown;
  // Two attempts, RPCs round-robined inside the scan (see lib/stats.ts).
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const minted = await withMints(conns, refs);
      const base = cache?.data;
      // Incremental refresh when the cached state carries per-market
      // cursors + the full trader sets (new seed format, or a previous
      // refresh). That fetches only signatures newer than each cursor —
      // ~1-3s when nothing is new — so the after() background refresh
      // reliably finishes inside the 60s serverless limit and the site
      // self-updates. Without cursors (old seed) fall back to a full scan,
      // which also computes the cursors for the next refresh.
      const canIncremental = !!base
        && Array.isArray(base.traders) && Array.isArray(base.externalTraders)
        && base.markets.every((m) => m.lastSig !== undefined);
      const data = canIncremental
        ? (await fetchStatsIncremental(conns, minted, base)).data
        // No explicit limit: fetchStats paginates signatures (page 1000) so
        // no market is truncated. Previously `40` here silently dropped
        // older trades on any market past 40 signatures.
        : await fetchStats(conns, minted);
      // Monotonic guard (2026-12-07 undercount): a throttled refresh can
      // return a partial payload with FEWER trades than the last good one
      // (skipped getTransaction calls; newest-first fetch keeps only the
      // newest trades). Never let that overwrite fuller cached numbers —
      // keep serving the last good payload (stale) and let the next
      // refresh cycle retry the skipped signatures. A partial payload is
      // only accepted when it counts at least as much as the cache, i.e.
      // counts climb monotonically, never down.
      const prev = cache?.data.totals.trades ?? 0;
      if (!data.partial || data.totals.trades >= prev) {
        cache = { at: Date.now(), data };
      } else {
        console.warn(`[stats] refusing partial undercount (${data.totals.trades} < cached ${prev} trades); keeping last good payload`);
      }
      return;
    } catch (e) {
      lastErr = e;
      await sleep(2000);
    }
  }
  // Failed refresh: keep the old cache (served stale); log for diagnosis.
  console.error("[stats] refresh failed:", String(lastErr).slice(0, 200));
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

export async function GET() {
  if (cache) {
    if (Date.now() - cache.at >= CACHE_MS) {
      // A cold serverless instance starts from the seed snapshot. Returning
      // that snapshot immediately made the first visitor see "cached" stats
      // for at least the client's 15s poll delay, and the background refresh
      // could land on an instance that never served another request. The
      // incremental refresh normally finishes in a few seconds, so wait for
      // it briefly and answer fresh. If RPC is slow, fall back to the last
      // good payload and let the same refresh continue in after().
      const refresh = scheduleRefresh();
      const finished = await Promise.race([
        refresh.then(() => true),
        sleep(12_000).then(() => false),
      ]);
      if (finished && cache && Date.now() - cache.at < CACHE_MS) {
        return NextResponse.json(cache.data);
      }
      after(() => refresh);
      return NextResponse.json({ ...cache.data, stale: true });
    }
    return NextResponse.json(cache.data);
  }
  // No payload yet on this instance: answer at once, scan in background.
  after(() => scheduleRefresh());
  return NextResponse.json(loadingPayload());
}
