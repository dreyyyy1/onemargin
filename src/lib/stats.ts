/**
 * Public on-chain traction stats for the seeded OneMargin markets.
 *
 * Method (honest approximation, also footnoted in the UI):
 * - A "trade" is a successful tx on a seeded market that invokes the pm-AMM
 *   program's `swap` instruction (Anchor discriminator sha256("global:swap")).
 *   Market creation and other program calls are NOT counted as trades.
 * - Trader = first signer (fee payer) of the tx.
 * - Volume = |trader's mUSDC token-balance delta| in that tx (pre/post token
 *   balances). For buys this is the USDC the trader paid in (net of the small
 *   fee slice routed elsewhere); for sells it is the USDC received. YES<->NO
 *   swaps move no USDC, so their volume is unknown and excluded from the sum.
 * - Side is inferred from the trader's YES/NO token deltas when the market's
 *   mints are known, else from the USDC delta direction (Buy/Sell), else "swap".
 * - Internal wallets (builder/sponsor/vault/test burners) are labeled and
 *   excluded from the "external traders" count; totals include everyone.
 */
import { Connection, PublicKey } from "@solana/web3.js";
import type { TokenBalance, VersionedTransactionResponse } from "@solana/web3.js";
import bs58 from "bs58";

export const PM_AMM_PROGRAM = "GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y";
export const MUSDC_MINT = "3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ";
const SWAP_DISCRIMINATOR = [248, 198, 158, 145, 225, 117, 135, 200]; // sha256("global:swap")[..8]

export const INTERNAL_WALLETS: Record<string, string> = {
  "7fWB8mScBAFEQgEqjAjxVQxj7wiBAw4a98GKtzrFeGLL": "builder",
  "42ekRCYsMuphceFcM55VZv6ubbPRThidL5e4Hbv4DSTF": "builder2",
  "Dn48495CrvQ1z4U91pcoHAGJic5X8NmgEgmtCft3redE": "sponsor",
  "EjnDEJnwCZBzB2Wz7bJ26u6U8yRLwYZmSbZY1vcitxsw": "vault",
  "C3b9nRADLmJ87ynkGKHuzQKXTnSaqdEiZD5fK5r6xXzR": "test burner",
  "9xBXErM3xSb9Je51Tt1JwYPcZYHYcYXo8SdG9b43vEd1": "recording burner",
  "3gVvtjSb6QAtwj6pFsbgSHyN2Q8EAXqZEEF9ja1PUume": "test burner",
  "2rXKeq2XjvAMrhzTFTxtbmuMhYML9Yussyx2eDv6NE5t": "lock test burner",
  "6tUJRmUZQRiLuLTGS8VHeSfxKpmwEhEvfY6pKvWPBLBZ": "release-hardening test burner",
  "cpLmMs3CpMvqCL1Wy3LWNoLQ585eS6bgk8kz5oagGKe": "release-hardening test burner",
  "7sTWpxRqvtD7E6LRsmKds8xYxpQKANkDuQqm8JvReL6h": "program test burner",
  "GTuFyHbnHKQDa9hZb3oGa2L9bmwoVRmatgzFxqB9Tnzw": "program flow test burner",
  "2cUNcw2UD1WipckmyCb5CHLbbxVYRHj59WEa3mZXbkjp": "recording burner v4",
  "58iecrZg6HCZfWywyA6yD7UNPQE1Wb962P21WX6hHSfq": "holdings test burner",
  "FDrwQjQHg9E1teUuo2mJotsbepAofiuJdedrPUa1H66e": "faucet drip test burner",
  "H58TUs2K9mdu8RAnmUizbxM8YyvYr96fWxJvCuYTaebs": "recording burner v6",
  "Fn3nxMzjGUBYuYnxLXDewjZDjvf4rRr2NzvaonNccnnJ": "close-feature test burner",
  "75gAD4GwT49kW2YQ1JsxisogeetnufSRi6cVktav1knk": "v11 dry-run burner",
  "2BRRhdPCvXLUqY9A6F1QHR1Ur4k6vX4BC4boeLAtt4Ad": "v11 record burner",
};

export interface MarketRef { pda: string; name: string; yesMint?: string; noMint?: string }
export interface TradeRecord {
  signature: string; market: string; marketName: string; trader: string;
  internal: string | null; side: string; volumeUsdc: number | null; time: number | null;
}
export interface MarketStats {
  pda: string; name: string; trades: number; volumeUsdc: number; lastTrade: number | null;
  /** Newest signature seen on this market account (swap or not). The
   * incremental refresh fetches only signatures newer than this cursor
   * (getSignaturesForAddress `until`), so a cold instance does not
   * re-fetch the whole history. Undefined = no cursor yet (old seed). */
  lastSig?: string | null;
}
export interface StatsResponse {
  generatedAt: number;
  /** True when served from cache after a failed refresh (RPC throttled). */
  stale?: boolean;
  /** True when this is a placeholder served while the first on-chain scan runs in the background. */
  loading?: boolean;
  /** True when at least one market fell back to previously parsed trades
   * because its fresh scan failed (RPC throttled). Numbers are the last
   * verified ones for that market, honestly labeled stale. */
  partial?: boolean;
  markets: MarketStats[];
  totals: { trades: number; traders: number; externalTraders: number; internalTraders: number; volumeUsdc: number; volumeUnknown: number; lastTrade: number | null };
  recent: TradeRecord[];
  method: string;
  /** Full trader address sets. A cold instance rebuilds the trader counts
   * from these instead of re-scanning, and the incremental refresh extends
   * them with new traders. Public on-chain addresses (also in `recent`). */
  traders?: string[];
  externalTraders?: string[];
}

export const METHOD = "Trades = successful pm-AMM swap instructions on the seeded markets. Volume = |trader mUSDC balance delta| per tx (approx.; YES↔NO swaps excluded). Internal = builder/sponsor/vault/test wallets.";

/**
 * Incremental cache: a parsed trade is immutable (a tx + market mints never
 * change), so a refresh only needs getTransaction for signatures it has not
 * seen before. Before this, every cold cache miss re-fetched every tx
 * sequentially (~90s against throttled public RPCs); with it a refresh costs
 * only the new signatures (usually 0-2 calls, seconds).
 */
const parsedTradeCache = new Map<string, TradeRecord>();

/**
 * Shared request pacer: at most one getTransaction *starts* per 350ms across
 * all markets (~3 req/s, the rate the old sequential code used), but latency
 * overlaps across concurrent fetches instead of serializing. This keeps the
 * 429-safe rate while cutting a full scan from ~90s to ~15-25s.
 */
let lastTxStart = 0;
/**
 * Round-robin across the RPC endpoints: the public devnet RPCs throttle
 * per-method per egress IP, and Vercel's egress IPs are shared, so one
 * endpoint alone 429s under load. Alternating spreads the scan across both.
 */
let rrIdx = 0;
function pickConn(conns: Connection[]): Connection {
  return conns[rrIdx++ % conns.length];
}
async function pacedFetchTx(conn: Connection, sig: string): Promise<VersionedTransactionResponse | null> {
  const wait = lastTxStart + 350 - Date.now();
  if (wait > 0) await sleep(wait);
  lastTxStart = Date.now();
  return fetchTx(conn, sig);
}

function isSwapIx(programId: string, data: string | undefined): boolean {
  if (programId !== PM_AMM_PROGRAM || !data) return false;
  try {
    const bytes = bs58.decode(data);
    return SWAP_DISCRIMINATOR.every((b, i) => bytes[i] === b);
  } catch { return false; }
}

/**
 * Full account-key list for a (possibly versioned) tx: static keys plus any
 * address-lookup-table keys the RPC resolved into meta.loadedAddresses.
 * Compiled instruction programIdIndex values index into this list.
 */
function allKeys(tx: VersionedTransactionResponse): PublicKey[] {
  const msg = tx.transaction.message as unknown as {
    accountKeys?: PublicKey[];
    staticAccountKeys?: PublicKey[];
  };
  const keys = [...(msg.staticAccountKeys ?? msg.accountKeys ?? [])];
  const loaded = tx.meta?.loadedAddresses;
  if (loaded) keys.push(...loaded.writable, ...loaded.readonly);
  return keys;
}

function txHasSwap(tx: VersionedTransactionResponse): boolean {
  const keys = allKeys(tx);
  // Legacy Message exposes `instructions`; MessageV0 exposes `compiledInstructions`.
  const msg = tx.transaction.message as unknown as {
    instructions?: { programIdIndex: number; data: string }[];
    compiledInstructions?: { programIdIndex: number; data: Uint8Array }[];
  };
  const top = (msg.instructions ?? msg.compiledInstructions ?? []).map((ix) => ({
    programIdIndex: ix.programIdIndex,
    data: typeof ix.data === "string" ? ix.data : bs58.encode(ix.data),
  }));
  const inner = (tx.meta?.innerInstructions ?? []).flatMap((g) => g.instructions);
  return [...top, ...inner].some((ix) => {
    const pid = keys[ix.programIdIndex]?.toBase58();
    return pid !== undefined && isSwapIx(pid, ix.data);
  });
}

function traderOf(tx: VersionedTransactionResponse): string | null {
  // Fee payer is always the first account key.
  return allKeys(tx)[0]?.toBase58() ?? null;
}

/** Net UI-amount delta per mint for one owner in a tx. */
function ownerDeltas(tx: VersionedTransactionResponse, owner: string): Map<string, number> {
  const pre = new Map<number, TokenBalance>((tx.meta?.preTokenBalances ?? []).map((b) => [b.accountIndex, b]));
  const out = new Map<string, number>();
  for (const b of tx.meta?.postTokenBalances ?? []) {
    if (b.owner !== owner) continue;
    const before = Number(pre.get(b.accountIndex)?.uiTokenAmount.uiAmount ?? 0);
    const delta = Number(b.uiTokenAmount.uiAmount ?? 0) - before;
    if (delta !== 0) out.set(b.mint, (out.get(b.mint) ?? 0) + delta);
  }
  return out;
}

function inferSide(deltas: Map<string, number>, m: MarketRef): string {
  const yes = m.yesMint ? deltas.get(m.yesMint) ?? 0 : 0;
  const no = m.noMint ? deltas.get(m.noMint) ?? 0 : 0;
  if (yes > 0 && no < 0) return "NO→YES";
  if (yes < 0 && no > 0) return "YES→NO";
  if (yes > 0) return "Buy YES";
  if (yes < 0) return "Sell YES";
  if (no > 0) return "Buy NO";
  if (no < 0) return "Sell NO";
  const usdc = deltas.get(MUSDC_MINT) ?? 0;
  return usdc < 0 ? "Buy" : usdc > 0 ? "Sell" : "swap";
}

export function parseTrade(tx: VersionedTransactionResponse, m: MarketRef, signature: string): TradeRecord | null {
  if (!tx.meta || tx.meta.err || !txHasSwap(tx)) return null;
  const trader = traderOf(tx);
  if (!trader) return null;
  // Trust the tx's own embedded signature over batch position (RPC batch
  // results have been observed misaligned with the requested order).
  signature = tx.transaction.signatures[0] ?? signature;
  const deltas = ownerDeltas(tx, trader);
  const usdcDelta = deltas.get(MUSDC_MINT);
  return {
    signature, market: m.pda, marketName: m.name, trader,
    internal: INTERNAL_WALLETS[trader] ?? null,
    side: inferSide(deltas, m),
    volumeUsdc: usdcDelta === undefined ? null : Math.abs(usdcDelta),
    time: tx.blockTime ?? null,
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function fetchTx(conn: Connection, sig: string): Promise<VersionedTransactionResponse | null> {
  // 2 attempts only: the web3.js Connection already retries 429s internally
  // with backoff (visible in Vercel logs); more outer retries just compound
  // a throttled call toward the 60s serverless limit.
  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try { return await conn.getTransaction(sig, { maxSupportedTransactionVersion: 0 }); }
    catch (e) { lastErr = e; await sleep(1500 * (attempt + 1)); }
  }
  throw lastErr;
}

/**
 * Advance a per-market signature cursor. `sigsNewestFirst` are signatures
 * newer than `oldCursor` (newest first); `processed` is the set of those
 * whose transaction was successfully read (or that are known non-trades).
 * Returns the newest cursor C such that every signature newer than C was
 * processed — i.e. C is the signature immediately older than the oldest
 * unprocessed one, or the newest signature when all were processed, or
 * `oldCursor` when the oldest new signature itself was not processed.
 * A throttled signature therefore blocks the cursor instead of being
 * silently skipped: the next refresh retries it (counts climb
 * monotonically, never down). `until: C` on the next fetch returns exactly
 * the unprocessed signatures plus anything brand new.
 */
function advanceCursor(oldCursor: string | null, sigsNewestFirst: string[], processed: Set<string>): string | null {
  if (sigsNewestFirst.length === 0) return oldCursor;
  let oldestUnprocessed = -1;
  for (let i = 0; i < sigsNewestFirst.length; i++) {
    if (!processed.has(sigsNewestFirst[i])) oldestUnprocessed = i;
  }
  if (oldestUnprocessed === -1) return sigsNewestFirst[0];
  return sigsNewestFirst[oldestUnprocessed + 1] ?? oldCursor;
}

async function fetchMarketTrades(conns: Connection[], m: MarketRef, sigLimit: number): Promise<{ trades: TradeRecord[]; partial: boolean; lastSig: string | null | undefined }> {
  try {
    return await fetchMarketTradesInner(conns, m, sigLimit);
  } catch (e) {
    // A market whose fresh scan failed under throttling falls back to trades
    // already parsed for it (this attempt or earlier ones — parsed trades are
    // immutable, so they stay valid). The payload is flagged partial/stale
    // instead of failing the whole refresh. Only a market with NO verified
    // trades at all still fails the refresh, so a first scan never publishes
    // a market as "0 trades" when it simply could not be read.
    // lastSig is undefined here: the cursor is unknown after a failed scan,
    // so the caller must NOT advance it (keep the previous cursor).
    const cached = [...parsedTradeCache.values()].filter((t) => t.market === m.pda);
    if (cached.length > 0) return { trades: cached, partial: true, lastSig: undefined };
    throw e;
  }
}

/**
 * Paginate getSignaturesForAddress (newest first) until a short page or
 * the page cap: a single `limit` call returns only the most recent N
 * signatures, and any market that outgrows the limit silently loses its
 * oldest trades. Current seeded markets are tiny (traction 15 sigs), but
 * the cap must not be the thing that undercounts them as they grow.
 * Deliberately NOT getParsedTransactions: public devnet RPCs throttle that
 * method after ~3 calls ("Too many requests for a specific RPC call" 429,
 * verified 2026-12-06), while getTransaction (json) sustains steady calls.
 */
async function fetchAllSignatures(conns: Connection[], pda: string, pageLimit: number): Promise<{ signature: string; err: unknown }[]> {
  const out: { signature: string; err: unknown }[] = [];
  let before: string | undefined;
  for (let page = 0; page < 10; page++) {
    const opts: { limit: number; before?: string } = { limit: pageLimit };
    if (before) opts.before = before;
    const batch = await pickConn(conns).getSignaturesForAddress(new PublicKey(pda), opts);
    out.push(...batch);
    if (batch.length < pageLimit) break;
    before = batch[batch.length - 1].signature;
  }
  return out;
}

async function fetchMarketTradesInner(conns: Connection[], m: MarketRef, sigLimit: number): Promise<{ trades: TradeRecord[]; partial: boolean; lastSig: string | null }> {
  const sigs = await fetchAllSignatures(conns, m.pda, sigLimit);
  const ok = sigs.filter((s) => !s.err).map((s) => s.signature);
  const trades: TradeRecord[] = [];
  const uncached: string[] = [];
  // Signatures whose transaction was successfully read (or that are already
  // cached trades). The cursor only advances past these (see advanceCursor).
  const fetched = new Set<string>();
  for (const sig of ok) {
    const cached = parsedTradeCache.get(sig);
    if (cached && cached.market === m.pda) { trades.push(cached); fetched.add(sig); }
    else uncached.push(sig);
  }
  // Fetch only unseen signatures, up to 3 in flight, starts paced at ~3/s,
  // spread across both RPC endpoints. A single signature that still fails
  // after retries is SKIPPED, not fatal: one throttled tx must not kill the
  // whole market's scan (observed live 2026-12-07: a 429 on one tx left the
  // market at 3/14 trades). The skipped signature stays uncached, so the
  // next refresh cycle retries it — counts climb monotonically, and the
  // payload is flagged partial until every signature is verified.
  let skipped = 0;
  let idx = 0;
  const workers = Array.from({ length: 3 }, async () => {
    while (idx < uncached.length) {
      const sig = uncached[idx++];
      try {
        const tx = await pacedFetchTx(pickConn(conns), sig);
        fetched.add(sig);
        const t = tx && parseTrade(tx, m, sig);
        if (t) { trades.push(t); parsedTradeCache.set(sig, t); }
      } catch { skipped += 1; }
    }
  });
  await Promise.all(workers);
  // Cursor: newest signature such that every newer signature was read.
  // A skipped (throttled) signature blocks it, so the next refresh retries
  // that signature instead of silently dropping its trade.
  return { trades, partial: skipped > 0, lastSig: advanceCursor(null, ok, fetched) };
}

export async function fetchStats(conns: Connection[], markets: MarketRef[], sigLimit = 1000): Promise<StatsResponse> {
  // Markets scan in parallel (signature lists are one cheap call each);
  // the shared pacer keeps total getTransaction starts at ~3/s, spread
  // across the RPC endpoints.
  const results = await Promise.all(markets.map((m) => fetchMarketTrades(conns, m, sigLimit)));
  const tradeLists = results.map((r) => r.trades);
  const partial = results.some((r) => r.partial);
  const all = tradeLists.flat();
  const perMarket: MarketStats[] = markets.map((m, i) => {
    const trades = tradeLists[i];
    return {
      pda: m.pda, name: m.name, trades: trades.length,
      volumeUsdc: trades.reduce((s, t) => s + (t.volumeUsdc ?? 0), 0),
      lastTrade: trades.reduce<number | null>((mx, t) => (t.time && (!mx || t.time > mx) ? t.time : mx), null),
      // Cursor for the incremental refresh (undefined when this market's
      // scan fell back to cache and the cursor is unknown).
      lastSig: results[i].lastSig,
    };
  });
  const traders = new Set(all.map((t) => t.trader));
  const external = new Set(all.filter((t) => !t.internal).map((t) => t.trader));
  const recent = [...all].sort((a, b) => (b.time ?? 0) - (a.time ?? 0)).slice(0, 15);
  return {
    generatedAt: Date.now(), markets: perMarket, recent, method: METHOD,
    // Full trader sets + per-market cursors: a cold instance rebuilds the
    // counts from these and the next refresh is incremental (see
    // fetchStatsIncremental), instead of re-scanning the whole history.
    traders: [...traders], externalTraders: [...external],
    // Partial = at least one market fell back to previously verified trades.
    // Flagged stale so the UI says so and keeps polling for a full refresh.
    ...(partial ? { partial: true, stale: true } : {}),
    totals: {
      trades: all.length, traders: traders.size, externalTraders: external.size,
      internalTraders: traders.size - external.size,
      volumeUsdc: all.reduce((s, t) => s + (t.volumeUsdc ?? 0), 0),
      volumeUnknown: all.filter((t) => t.volumeUsdc === null).length,
      lastTrade: recent[0]?.time ?? null,
    },
  };
}

/**
 * Signatures on one market newer than `cursor` (newest first), paginated
 * with `until`. `cursor` null = no cursor yet: return the newest page.
 * `hitCap` means pagination stopped at 10 pages with a full last page, so
 * older new signatures may exist — the caller falls back to a full scan
 * for that market instead of advancing the cursor past unseen signatures.
 */
async function fetchNewSignatures(conns: Connection[], pda: string, cursor: string | null): Promise<{ sigs: { signature: string; err: unknown }[]; hitCap: boolean }> {
  const out: { signature: string; err: unknown }[] = [];
  let before: string | undefined;
  let hitCap = false;
  for (let page = 0; page < 10; page++) {
    const opts: { limit: number; before?: string; until?: string } = { limit: 100 };
    if (before) opts.before = before;
    if (cursor) opts.until = cursor;
    const batch = await pickConn(conns).getSignaturesForAddress(new PublicKey(pda), opts);
    out.push(...batch);
    if (batch.length < 100) break;
    before = batch[batch.length - 1].signature;
    if (page === 9) hitCap = true;
  }
  return { sigs: out, hitCap };
}

/**
 * Incremental refresh — the fix for the "cached Xh ago" staleness.
 *
 * Why the full scan kept dying on Vercel: a cold serverless instance has
 * an empty in-memory trade cache, so every refresh re-fetched every
 * transaction for every market (~15-25s even after the parallel-fetch
 * fix, worse under throttling), and the after() background refresh was
 * killed before it finished. The seed timestamp then sat stale for hours
 * even though the numbers were still correct.
 *
 * This instead starts from the last verified state (seed or previous
 * refresh, which carries per-market `lastSig` cursors and the full trader
 * sets) and fetches only signatures newer than each cursor. When nothing
 * is new that is one cheap signature-list call per market (~1-3s total),
 * so the background refresh reliably finishes inside the 60s limit and
 * the site self-updates without any external cron or seed push.
 *
 * Correctness notes:
 * - The cursor only advances past signatures whose transaction was
 *   successfully read (see advanceCursor); a throttled signature blocks
 *   it, so the next refresh retries it instead of dropping its trade.
 * - At most 25 new signatures per market are attempted per refresh (the
 *   oldest 25, so the cursor advances contiguously); more than that flags
 *   partial and the next refresh continues the catch-up.
 * - A trade already in the in-memory parsed cache is never counted twice
 *   (it was counted by the refresh that first parsed it); the cursor
 *   guarantees a cold instance never re-fetches a counted signature.
 * - A market whose signature list cannot be read keeps its old state and
 *   flags partial; a market with >1000 new signatures falls back to a
 *   full scan for that market (essentially impossible at current volumes).
 */
const INCREMENTAL_SIG_CAP = 25;

export async function fetchStatsIncremental(
  conns: Connection[],
  markets: MarketRef[],
  base: StatsResponse,
): Promise<{ data: StatsResponse; partial: boolean }> {
  const traderSet = new Set(base.traders ?? []);
  const externalSet = new Set(base.externalTraders ?? []);
  // Per-market working state, cloned from the base payload.
  const mState = new Map<string, { trades: number; volumeUsdc: number; lastTrade: number | null; lastSig: string | null | undefined }>();
  for (const m of base.markets) {
    mState.set(m.pda, { trades: m.trades, volumeUsdc: m.volumeUsdc, lastTrade: m.lastTrade, lastSig: m.lastSig });
  }
  let partial = false;
  const allNew: TradeRecord[] = [];

  await Promise.all(markets.map(async (m) => {
    const st = mState.get(m.pda) ?? { trades: 0, volumeUsdc: 0, lastTrade: null, lastSig: null };
    mState.set(m.pda, st);
    const cursor = st.lastSig ?? null;
    let fetched: { signature: string; err: unknown }[];
    try {
      const r = await fetchNewSignatures(conns, m.pda, cursor);
      if (r.hitCap) { partial = true; return; }
      fetched = r.sigs;
    } catch { partial = true; return; }
    if (fetched.length === 0) return;
    // Attempt only the oldest INCREMENTAL_SIG_CAP new signatures, so the
    // cursor advances contiguously from the old cursor; the rest are
    // picked up by the next refresh (partial flags the catch-up).
    if (fetched.length > INCREMENTAL_SIG_CAP) partial = true;
    const attempted = fetched.slice(-INCREMENTAL_SIG_CAP).map((s) => s.signature);
    // Errored signatures are known non-trades (the RPC reports err): mark
    // them processed without a getTransaction call.
    const processed = new Set<string>();
    const toFetch: string[] = [];
    for (const sig of attempted) {
      const entry = fetched.find((f) => f.signature === sig);
      if (entry && entry.err) processed.add(sig);
      else toFetch.push(sig);
    }
    // Fetch new transactions, up to 3 in flight, starts paced at ~3/s.
    // A signature already in the parsed cache was counted by an earlier
    // refresh: mark it processed but do NOT count it again.
    let idx = 0;
    const workers = Array.from({ length: 3 }, async () => {
      while (idx < toFetch.length) {
        const sig = toFetch[idx++];
        const cached = parsedTradeCache.get(sig);
        if (cached && cached.market === m.pda) { processed.add(sig); continue; }
        try {
          const tx = await pacedFetchTx(pickConn(conns), sig);
          processed.add(sig);
          const t = tx && parseTrade(tx, m, sig);
          if (t) { allNew.push(t); parsedTradeCache.set(sig, t); }
        } catch { partial = true; /* not processed: blocks the cursor */ }
      }
    });
    await Promise.all(workers);
    const newCursor = advanceCursor(cursor, attempted, processed);
    // Count only the newly parsed trades (cached ones were counted before).
    // allNew holds exactly the trades parsed in this refresh.
    st.lastSig = newCursor;
    // Per-market aggregates are updated from allNew below (shared merge);
    // stash this market's new trades on the state for the merge step.
    (st as { newTrades?: TradeRecord[] }).newTrades = allNew.filter((t) => t.market === m.pda);
  }));

  // Merge: per-market aggregates + global totals + trader sets + recent.
  let totalVolume = base.totals.volumeUsdc;
  let volumeUnknown = base.totals.volumeUnknown;
  const recent = [...base.recent];
  for (const m of markets) {
    const st = mState.get(m.pda);
    if (!st) continue;
    const newTrades = (st as { newTrades?: TradeRecord[] }).newTrades ?? [];
    if (newTrades.length === 0) continue;
    st.trades += newTrades.length;
    const vol = newTrades.reduce((s, t) => s + (t.volumeUsdc ?? 0), 0);
    st.volumeUsdc += vol;
    totalVolume += vol;
    volumeUnknown += newTrades.filter((t) => t.volumeUsdc === null).length;
    st.lastTrade = newTrades.reduce<number | null>((mx, t) => (t.time && (!mx || t.time > mx) ? t.time : mx), st.lastTrade);
    for (const t of newTrades) {
      traderSet.add(t.trader);
      if (!t.internal) externalSet.add(t.trader);
    }
    recent.push(...newTrades);
  }
  recent.sort((a, b) => (b.time ?? 0) - (a.time ?? 0));
  const newMarkets: MarketStats[] = markets.map((m) => {
    const st = mState.get(m.pda) ?? { trades: 0, volumeUsdc: 0, lastTrade: null, lastSig: null };
    return { pda: m.pda, name: m.name, trades: st.trades, volumeUsdc: st.volumeUsdc, lastTrade: st.lastTrade, lastSig: st.lastSig };
  });
  // Markets in the base that are no longer in the refs list (should not
  // happen) are kept as-is so totals never drop.
  for (const bm of base.markets) {
    if (!newMarkets.some((nm) => nm.pda === bm.pda)) newMarkets.push(bm);
  }
  const data: StatsResponse = {
    generatedAt: Date.now(),
    markets: newMarkets,
    recent: recent.slice(0, 15),
    method: METHOD,
    traders: [...traderSet],
    externalTraders: [...externalSet],
    ...(partial ? { partial: true, stale: true } : {}),
    totals: {
      trades: base.totals.trades + allNew.length,
      traders: traderSet.size,
      externalTraders: externalSet.size,
      internalTraders: traderSet.size - externalSet.size,
      volumeUsdc: totalVolume,
      volumeUnknown,
      lastTrade: recent[0]?.time ?? null,
    },
  };
  return { data, partial };
}
