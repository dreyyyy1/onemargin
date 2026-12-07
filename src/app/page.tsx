"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { PublicKey } from "@solana/web3.js";
import type { MarketAccount, SwapDirection } from "@pm-amm/sdk";
import { useBurnerWallet } from "../lib/useBurnerWallet";
import { marketState, minOutput, quoteSwap } from "../lib/pm-amm-helpers";
import { fmt, perpPreview, simulateHealth, valueCollateral } from "../lib/onemargin";
import { BASE_HAIRCUT, creditAt, effectiveHaircut, expiryAddOn, expiryBucket, runKeeperSim, runKeeperSimMulti } from "../lib/risk";
import { LOCK_PROGRAM_ADDR, MAX_WIN_USD, closePosition as closeOnChainPosition, fetchOnChainPositions, fetchPoolState, loadLocks, lockCollateral, locksFromHoldings, openPosition as openOnChainPosition, readProgramVaultBalances, readUsdcBalance, releaseLock, saveLocks } from "../lib/vault";
import type { PoolState } from "../lib/vault";
import type { LockRecord } from "../lib/vault";
import { fetchHoldingsApi, fetchHoldingsDirect, tokenUi } from "../lib/holdings";
import type { HoldingsResponse } from "../lib/holdings";
import { MAX_POSITIONS, combinedHealth, positionLiq, positionPnl, positionPnlPct, totalMargin, totalNotional, totalUPnl } from "../lib/positions";
import type { PreviewPosition } from "../lib/positions";
import { fetchStats } from "../lib/stats";
import type { MarketRef, StatsResponse } from "../lib/stats";
import { deserializeMarket } from "../lib/market-serialize";
import type { MarketsApiResponse } from "../lib/market-serialize";
import { SEEDED_MARKET_SNAPSHOT } from "../lib/seeded-markets-snapshot";
import statsSeed from "../lib/stats-seed.json";

// Static snapshot of verified traction (src/lib/stats-seed.json, kept current
// by the stats-seed cron) so the traction section renders on first paint instead
// of "Loading on-chain trades..." while /api/stats warms up. Marked stale: the
// live fetch replaces it in the background.
const SEEDED_STATS: StatsResponse = { ...(statsSeed.payload as StatsResponse), stale: true };
import { DEMO_MARKET_NAME, DEMO_MARKET_PDA, PRIZE_MARKET_NAME, PRIZE_MARKET_PDA, SEEDED_MARKET_PDAS, TRACTION_MARKET_NAME, TRACTION_MARKET_PDA } from "../lib/config";

type MarketRow = { pda: string; account: MarketAccount };
type Toast = { id: number; text: string; tx?: string; err?: boolean };
type Activity = { time: string; market: string; side: string; amount: string; tx?: string };
const DEMO_URL = "https://dreyyyy1.github.io/onemargin/";
const REPO_URL = "https://github.com/dreyyyy1/onemargin";
const VAULT_ADDR = LOCK_PROGRAM_ADDR; // onemargin_lock program (per-user PDA vaults)
const BUILDER_ADDR = "7fWB8mScBAFEQgEqjAjxVQxj7wiBAw4a98GKtzrFeGLL";
const decodeName = (m: MarketAccount) => Buffer.from(m.name).toString().replace(/\0/g, "");
const short = (a: string) => (a.length > 10 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a);
const solscanTx = (s: string) => `https://solscan.io/tx/${s}?cluster=devnet`;
const solscanAcct = (a: string) => `https://solscan.io/account/${a}?cluster=devnet`;
function countdown(endTs: number) {
  const s = Math.max(0, endTs - Math.floor(Date.now() / 1000));
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${m}m` : `${m}m`;
}

function usePhoenixMark() {
  const [mark, setMark] = useState<number | null>(null);
  const [err, setErr] = useState("");
  const load = useCallback(async () => {
    try {
      const d = await fetch("/api/phoenix").then((r) => r.json());
      if (d.mark) { setMark(d.mark); setErr(""); return; }
      throw new Error("no mark");
    } catch {
      try {
        const c = await fetch("https://perp-api.phoenix.trade/v1/candles/SOL?timeframe=1m").then((r) => r.json());
        const last = c[c.length - 1];
        if (last?.markClose) { setMark(last.markClose); setErr(""); }
      } catch { setErr("Phoenix mark unavailable"); }
    }
  }, []);
  useEffect(() => { load(); const t = setInterval(load, 20000); return () => clearInterval(t); }, [load]);
  return { mark, err, reload: load };
}

/** fetch() with a hard timeout so a hung RPC-backed route can't stall the UI. */
async function fetchJsonTimeout(url: string, ms: number): Promise<unknown> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { signal: ctl.signal });
    return await r.json();
  } finally { clearTimeout(t); }
}

// Static snapshot of the seeded markets (see src/lib/seeded-markets-snapshot.ts)
// so the table renders on first paint instead of "Loading markets..." while the
// devnet RPC warms up (~30s). Prices are stale until the live fetch replaces
// them; rows are filtered to unexpired markets at init.
function seededSnapshotRows(): MarketRow[] {
  const now = Math.floor(Date.now() / 1000);
  return SEEDED_MARKET_SNAPSHOT.filter(
    (m) => !m.account.resolved && Number(m.account.endTs) > now,
  ).map((m) => ({ pda: m.pda, account: deserializeMarket(m.account) }));
}

function useMarkets(client: ReturnType<typeof useBurnerWallet>["client"]) {
  const [markets, setMarkets] = useState<MarketRow[]>(seededSnapshotRows);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState("");
  const [retrying, setRetrying] = useState(false);
  const [liveLoaded, setLiveLoaded] = useState(false);
  const load = useCallback(async () => {
    setLoading(true); setErr("");
    const apply = (all: MarketRow[]) => {
      const now = Math.floor(Date.now() / 1000);
      const live = all.filter((r) => !r.account.resolved && r.account.endTs.toNumber() > now);
      const seeded = SEEDED_MARKET_PDAS.map((p) => live.find((r) => r.pda === p)).filter(Boolean) as MarketRow[];
      // Display only: hide other teams' hourly markets (expiring within 24h)
      // from the main list; longest-lived public markets first. Seeded
      // markets are always shown, regardless of expiry.
      const rest = live
        .filter((r) => !SEEDED_MARKET_PDAS.includes(r.pda) && !decodeName(r.account).toLowerCase().includes("capmarkets"))
        .filter((r) => r.account.endTs.toNumber() > now + 86_400)
        .sort((a, b) => b.account.endTs.toNumber() - a.account.endTs.toNumber());
      setMarkets([...seeded, ...rest].slice(0, 20));
      setLiveLoaded(true);
    };
    try {
      // Fast path: server-side /api/markets (cached, seeded first). Phones
      // should never fire getProgramAccounts at the public RPC themselves.
      const d = (await fetchJsonTimeout("/api/markets", 20_000)) as MarketsApiResponse;
      if (d.loading) {
        // Placeholder while the server warms its cache: poll again shortly
        // instead of falling back to a heavy direct RPC read from the phone.
        setRetrying(true);
        return;
      }
      if (Array.isArray(d.markets) && d.markets.length > 0) {
        apply(d.markets.map((m) => ({ pda: m.pda, account: deserializeMarket(m.account) })));
        setRetrying(false);
        return;
      }
      throw new Error("markets API empty");
    } catch {
      // Fallback: direct SDK read (static GitHub Pages hosting has no API).
      if (!client) { setErr("Markets unavailable — RPC busy."); setRetrying(true); return; }
      try {
        // SDK returns { publicKey, account }[] — map to { pda, account }.
        // (Casting straight to {pda} left pda undefined -> new PublicKey(undefined)
        // threw "Cannot read properties of undefined (reading '_bn')" on every trade.)
        const raw = await client.fetchAllMarkets(443);
        apply(raw.map((r) => ({ pda: r.publicKey.toBase58(), account: r.account })));
        setRetrying(false);
      } catch (e) {
        // Keep any markets already on screen; flag retry instead of a dead list.
        setErr(`Markets unavailable: ${String(e).slice(0, 120)}`);
        setRetrying(true);
      }
    } finally { setLoading(false); }
  }, [client]);
  useEffect(() => { load(); }, [load]);
  // Auto-retry with backoff while live data has not arrived yet (the static
  // snapshot is on screen meanwhile, so retry even though rows exist).
  useEffect(() => {
    if (!retrying || liveLoaded) return;
    let n = 0;
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => { n += 1; load(); if (n < 4) timer = setTimeout(tick, [6_000, 15_000, 35_000][n - 1] ?? 35_000); };
    timer = setTimeout(tick, 6_000);
    return () => clearTimeout(timer);
  }, [retrying, liveLoaded, load]);
  return { markets, loading, err, retrying, load };
}

function Header(p: { mark: number | null; addr: string; sol: number; usdc: number; status: string }) {
  return (
    <header className="top"><div className="topin">
      <div className="logo"><span className="logoMark">1M</span> OneMargin</div>
      <nav className="links">
        <a href="#positions">Positions</a><a href="#traction">Traction</a><a href="#markets">Markets</a><a href="#vault">Vault</a><a href="#perp">Perp</a><a href="#health">Health</a><a href="#how">How it works</a>
      </nav>
      <div className="ticker">
        <span className="pill"><span className="dot" /> SOL {p.mark ? `$${fmt(p.mark)}` : "…"}</span>
        <span className="pill badge">Solana Devnet</span>
        <span className="pill">{p.addr ? short(p.addr) : "wallet…"} · {fmt(p.sol, 3)} SOL · {fmt(p.usdc)} mUSDC · {p.status}</span>
        <a className="pill" href={REPO_URL} target="_blank" rel="noreferrer">GitHub</a>
        <a className="pill" href={solscanAcct(TRACTION_MARKET_PDA)} target="_blank" rel="noreferrer">Solscan</a>
      </div>
    </div></header>
  );
}

function Hero(p: { mark: number | null; credit: number; seeded: number }) {
  return (
    <div className="hero">
      <span className="pill badge">Solana Perps × Prediction Markets Hackathon</span>
      <h1>Your prediction position<br /><span className="grad">is your perp margin.</span></h1>
      <p className="lede">Deposit pm-AMM YES/NO tokens, get margin credit at live AMM price minus haircut, and open an on-chain position in the OneMargin program — without selling your prediction trade. One combined health factor. Keeper sells prediction collateral first. This position is in the OneMargin program, because Phoenix has not accepted the credit.</p>
      <div className="row">
        <a href="#markets"><button>Start trading →</button></a>
        <a href="#how"><button className="ghost">How it works</button></a>
        <a href={REPO_URL} target="_blank" rel="noreferrer"><button className="ghost">View code</button></a>
      </div>
      <div className="stats">
        <div className="stat"><div className="k">Phoenix SOL mark (live)</div><div className="v">{p.mark ? `$${fmt(p.mark)}` : "—"}</div><div className="small">via Phoenix REST candles</div></div>
        <div className="stat"><div className="k">Your margin credit</div><div className="v">${fmt(p.credit)}</div><div className="small">from vaulted YES/NO below</div></div>
        <div className="stat"><div className="k">Seeded markets live</div><div className="v">{p.seeded}</div><div className="small">Dec 8 traction + 1h demo</div></div>
        <div className="stat"><div className="k">Verified proof (devnet)</div><div className="v">$50 → $16.55</div><div className="small">118.21 YES at 20% → credit → 10x on-chain position</div></div>
      </div>
    </div>
  );
}

type BurnerClient = ReturnType<typeof useBurnerWallet>["client"];
type BurnerConn = ReturnType<typeof useBurnerWallet>["connection"];

function useStats(client: BurnerClient, connection: BurnerConn) {
  const [stats, setStats] = useState<StatsResponse | null>(SEEDED_STATS);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState("");
  const [source, setSource] = useState("seeded snapshot");
  const [retrying, setRetrying] = useState(false);
  const load = useCallback(async () => {
    setLoading(true); setErr("");
    try {
      // Hard timeout: the RPC-backed route can stall for minutes under
      // throttling; never leave the section spinning forever. (Since the
      // 2026-12-07 SWR fix the route answers at once — with a loading
      // placeholder while the first scan runs in the background.)
      const d = (await fetchJsonTimeout("/api/stats", 25_000)) as StatsResponse & { error?: string };
      if (d.loading) {
        // Placeholder, not real numbers: keep polling until the scan lands.
        setStats(d);
        setSource("server (warming up)");
        setRetrying(true);
        return;
      }
      if (d.totals) {
        setStats(d);
        setSource(d.stale ? "server (cached — RPC busy)" : "server");
        setRetrying(false);
        return;
      }
      throw new Error(d.error ?? "no stats");
    } catch {
      // Static hosting (GitHub Pages) has no /api/stats — read devnet RPC
      // directly from the browser, capped at 50 signatures per market.
      try {
        const refs: MarketRef[] = [
          { pda: TRACTION_MARKET_PDA, name: TRACTION_MARKET_NAME },
          { pda: DEMO_MARKET_PDA, name: DEMO_MARKET_NAME },
          { pda: PRIZE_MARKET_PDA, name: PRIZE_MARKET_NAME },
        ].filter((r) => r.pda);
        const withMints = await Promise.all(refs.map(async (r) => {
          const acct = client ? await client.fetchMarket(new PublicKey(r.pda)).catch(() => null) : null;
          return acct ? { ...r, yesMint: acct.yesMint.toBase58(), noMint: acct.noMint.toBase58() } : r;
        }));
        setStats(await fetchStats([connection], withMints, 40));
        setSource("browser RPC (static host)");
        setRetrying(false);
      } catch (e) {
        // Keep last good numbers on screen if we have any; retry in background.
        setErr(`Stats unavailable: ${String(e).slice(0, 120)}`);
        setRetrying(true);
      }
    } finally { setLoading(false); }
  }, [client, connection]);
  useEffect(() => { load(); }, [load]);
  // Auto-retry with backoff while stats are missing, stale, or still warming
  // up (server returns a loading placeholder on a cold instance; the scan
  // takes ~15-25s in the background, and under RPC throttling the counts
  // climb over successive ~5-min refresh cycles, so poll up to ~5 min).
  useEffect(() => {
    if (!retrying && !stats?.loading && !stats?.stale) return;
    let n = 0;
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => { n += 1; load(); if (n < 10) timer = setTimeout(tick, [15_000, 30_000, 30_000, 30_000, 30_000, 30_000, 60_000, 60_000, 60_000][n - 1] ?? 60_000); };
    timer = setTimeout(tick, 15_000);
    return () => clearTimeout(timer);
  }, [retrying, stats?.loading, stats?.stale, load]);
  return { stats, loading, err, source, load };
}

function ago(ts: number | null) {
  if (!ts) return "—";
  const s = Math.max(0, Math.floor(Date.now() / 1000) - ts);
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

function TractionSection(p: { stats: StatsResponse | null; loading: boolean; err: string; source: string; onRefresh: () => void }) {
  const t = p.stats?.totals;
  return (
    <section className="card" id="traction">
      <div className="between"><h2>Live traction — on-chain, public</h2><button className="ghost" onClick={p.onRefresh} disabled={p.loading}>{p.loading ? "Refreshing…" : "↻ Refresh"}</button></div>
      <p className="small">Real trades on the seeded markets, read from Solana devnet — visible to every visitor, not just your session. Internal wallets (builder/sponsor/vault/test) are labeled and excluded from the external count.</p>
      {p.err && !t && <p className="bad">{p.err} <button className="ghost" onClick={p.onRefresh}>Retry</button></p>}
      {p.err && t && <p className="small warn">Live refresh failed (RPC busy) — showing last good numbers below. <button className="ghost" onClick={p.onRefresh}>Retry</button></p>}
      {p.stats?.stale && <p className="small warn">Showing cached numbers from {ago(Math.floor(p.stats.generatedAt / 1000))} — devnet RPC is throttling; auto-refreshing in the background.</p>}
      {p.stats?.loading && <><div className="skel" /><div className="skel" /><p className="small">Loading on-chain trades — warming up in the background, numbers appear in a few seconds.</p></>}
      {p.loading && !t ? <><div className="skel" /><div className="skel" /><p className="small">Loading on-chain trades… (devnet RPC can be slow on mobile — this retries automatically)</p></> : null}
      {t && !p.stats?.loading && <>
        <div className="stats" style={{ margin: "14px 0" }}>
          <div className="stat"><div className="k">Total trades</div><div className="v">{t.trades}</div><div className="small">pm-AMM swaps, seeded markets</div></div>
          <div className="stat"><div className="k">External traders</div><div className="v">{t.externalTraders}</div><div className="small">distinct wallets, excl. {t.internalTraders} internal</div></div>
          <div className="stat"><div className="k">Volume (mUSDC)</div><div className="v">${fmt(t.volumeUsdc)}</div><div className="small">approx. — see method below</div></div>
          <div className="stat"><div className="k">Last trade</div><div className="v">{ago(t.lastTrade)}</div><div className="small">{t.lastTrade ? new Date(t.lastTrade * 1000).toLocaleString() : "no trades yet"}</div></div>
        </div>
        <div className="tableScroll"><table className="cardTable"><thead><tr><th>Time</th><th>Market</th><th>Trader</th><th>Side</th><th>Amount</th><th>Tx</th></tr></thead><tbody>
          {p.stats!.recent.map((r) => (
            <tr key={r.signature}>
              <td data-l="Time">{r.time ? new Date(r.time * 1000).toLocaleTimeString() : "—"}</td>
              <td data-l="Market" className="small">{r.marketName}</td>
              <td data-l="Trader"><a href={solscanAcct(r.trader)} target="_blank" rel="noreferrer">{short(r.trader)}</a>{r.internal && <span className="pill badge" style={{ marginLeft: 6 }}>{r.internal}</span>}</td>
              <td data-l="Side">{r.side}</td>
              <td data-l="Amount">{r.volumeUsdc === null ? "—" : `$${fmt(r.volumeUsdc)}`}</td>
              <td data-l="Tx"><a href={solscanTx(r.signature)} target="_blank" rel="noreferrer">View ↗</a></td>
            </tr>))}
        </tbody></table></div>
        {p.stats!.recent.length === 0 && <p className="small">No trades recorded yet on the seeded markets.</p>}
        <p className="small" style={{ marginTop: 10 }}>{p.stats!.method} Source: {p.source}. Per market: {p.stats!.markets.map((m) => `${m.name} — ${m.trades} trades, $${fmt(m.volumeUsdc)}`).join(" · ")}</p>
      </>}
    </section>
  );
}

function Toasts(p: { toasts: Toast[] }) {
  return <div className="toastWrap">{p.toasts.map((t) => (
    <div key={t.id} className={`toast${t.err ? " err" : ""}`}>{t.text} {t.tx && <a href={solscanTx(t.tx)} target="_blank" rel="noreferrer">View tx ↗</a>}</div>
  ))}</div>;
}

function MarketsSection(p: {
  rows: MarketRow[]; loading: boolean; err: string; retrying?: boolean; picked: string; busy: string;
  amount: number; setAmount: (n: number) => void; custom: string; setCustom: (s: string) => void;
  onPick: (r: MarketRow) => void; onTrade: (r: MarketRow, d: SwapDirection) => void; onRefresh: () => void;
  quote: string; baseHaircut: number; lockedPdas: string[];
}) {
  const [q, setQ] = useState("");
  const [sort, setSort] = useState<"seeded" | "price" | "expiry">("seeded");
  const rows = useMemo(() => {
    let r = p.rows.filter((x) => decodeName(x.account).toLowerCase().includes(q.toLowerCase()));
    if (sort === "price") r = [...r].sort((a, b) => marketState(b.account).price - marketState(a.account).price);
    if (sort === "expiry") r = [...r].sort((a, b) => a.account.endTs.toNumber() - b.account.endTs.toNumber());
    return r;
  }, [p.rows, q, sort]);
  const amt = p.custom ? Number(p.custom) || 0 : p.amount;
  return (
    <section className="card" id="markets">
      <div className="between"><h2>Markets — pm-AMM devnet</h2><button className="ghost" onClick={p.onRefresh} disabled={p.loading}>{p.loading ? "Refreshing…" : "↻ Refresh"}</button></div>
      <p className="small">Burner wallet auto-funds with free devnet mUSDC. Pick a market, set an amount, preview the exact quote, then trade. YES price bar shows YES vs NO.</p>
      <div className="row" style={{ margin: "10px 0" }}>
        <input placeholder="Search markets…" value={q} onChange={(e) => setQ(e.target.value)} style={{ flex: 1, minWidth: 180 }} />
        <select value={sort} onChange={(e) => setSort(e.target.value as typeof sort)}>
          <option value="seeded">Seeded first</option><option value="price">Sort: YES price</option><option value="expiry">Sort: expiry</option>
        </select>
        {[5, 10, 25, 50].map((n) => <button key={n} className={`chip${!p.custom && p.amount === n ? " on" : ""}`} onClick={() => { p.setAmount(n); p.setCustom(""); }}>${n}</button>)}
        <input placeholder="Custom $" value={p.custom} onChange={(e) => p.setCustom(e.target.value.replace(/[^0-9.]/g, ""))} style={{ width: 110 }} />
        <span className="pill">Trade size: ${fmt(amt)}</span>
      </div>
      {p.quote && <div className="card" style={{ background: "#0a0f1c", padding: 12 }}><b>Quote preview:</b> <span className="small">{p.quote}</span></div>}
      {p.err && rows.length === 0 && <p className="bad">{p.err} <button className="ghost" onClick={p.onRefresh}>Retry</button></p>}
      {p.retrying && rows.length === 0 && <p className="small warn">Devnet RPC is busy (rate-limited) — retrying automatically…</p>}
      {p.retrying && rows.length > 0 && <p className="small warn">Showing cached markets — updating prices…</p>}
      {p.loading && rows.length === 0 ? <><div className="skel" /><div className="skel" /><div className="skel" /><p className="small">Loading markets…</p></> : null}
      {!p.loading && !p.retrying && rows.length === 0 && <p className="small">No live markets match. <button className="ghost" onClick={p.onRefresh}>Retry</button></p>}
      <div className="tableScroll"><table className="cardTable"><thead><tr><th>Market</th><th>YES / NO</th><th>Ends in</th><th>Expiry haircut</th><th>Trade</th></tr></thead><tbody>
        {rows.map((r) => { const y = marketState(r.account).price * 100; const sLeft = Math.max(0, r.account.endTs.toNumber() - Math.floor(Date.now() / 1000)); const eff = Math.round(effectiveHaircut(p.baseHaircut, sLeft) * 100); const bucket = expiryBucket(sLeft); const bColor = bucket === "safe" ? "var(--green)" : bucket === "watch" ? "var(--amber)" : "var(--red)"; return (
          <tr key={r.pda} className={p.picked === r.pda ? "sel" : undefined}>
            <td data-l="Market"><b>{decodeName(r.account)}</b><br /><span className="small">{SEEDED_MARKET_PDAS.includes(r.pda) ? "★ Seeded · " : ""}<a href={solscanAcct(r.pda)} target="_blank" rel="noreferrer">Solscan ↗</a></span></td>
            <td data-l="YES / NO" style={{ minWidth: 150 }}><div className="bar"><div className="y" style={{ width: `${y}%` }} /><div className="n" style={{ width: `${100 - y}%` }} /></div><span className="small">YES {fmt(y)}% · NO {fmt(100 - y)}%</span></td>
            <td data-l="Ends in">{countdown(r.account.endTs.toNumber())}</td>
            <td data-l="Expiry haircut"><span className="pill" style={{ color: bColor, borderColor: bColor }} title="Effective haircut incl. expiry add-on">{eff}%</span></td>
            <td data-l="Trade"><div className="row">
              <button className="ghost" onClick={() => p.onPick(r)}>Select</button>
              <button className="green" disabled={!!p.busy} onClick={() => p.onTrade(r, "usdcToYes")}>Buy YES</button>
              <button className="red" disabled={!!p.busy} onClick={() => p.onTrade(r, "usdcToNo")}>Buy NO</button>
              <button className="ghost" disabled={!!p.busy || p.lockedPdas.includes(r.pda)} title={p.lockedPdas.includes(r.pda) ? "Locked in vault — close perp positions and withdraw first" : undefined} onClick={() => p.onTrade(r, "yesToUsdc")}>Sell YES</button>
              <button className="ghost" disabled={!!p.busy || p.lockedPdas.includes(r.pda)} title={p.lockedPdas.includes(r.pda) ? "Locked in vault — close perp positions and withdraw first" : undefined} onClick={() => p.onTrade(r, "noToUsdc")}>Sell NO</button>
              {p.lockedPdas.includes(r.pda) && <span className="pill" title="Tokens are in your program vault (PDA); they cannot be sold while locked">🔒 Locked</span>}
            </div></td>
          </tr>); })}
      </tbody></table></div>
      {p.busy && <p className="small">{p.busy}</p>}
    </section>
  );
}

function VaultSection(p: {
  marketName: string; yes: number; no: number; yesPrice: number;
  lock: LockRecord | null; locks: LockRecord[]; vaultYes: number; vaultNo: number;
  addOn: number; effHaircut: number; secsLeft: number; totalCredit: number;
  busyLock: string; positionsOpen: number; pool: PoolState | null;
  onLock: () => void; onWithdraw: (l: LockRecord) => void; toast: (t: string) => void;
}) {
  const lockedYes = p.lock?.yes ?? 0, lockedNo = p.lock?.no ?? 0;
  const yv = valueCollateral(lockedYes, p.yesPrice), nv = valueCollateral(lockedNo, 1 - p.yesPrice);
  const gross = yv.grossUsd + nv.grossUsd;
  const credit = gross * (1 - p.effHaircut);
  const creditLate = creditAt(gross, BASE_HAIRCUT, 300); // at expiry − 5 min
  const decayPct = credit > 0 ? Math.min(100, (creditLate / credit) * 100) : 0;
  const bucket = expiryBucket(p.secsLeft);
  const bColor = bucket === "safe" ? "var(--green)" : bucket === "watch" ? "var(--amber)" : "var(--red)";
  const copy = (a: string, label: string) => { navigator.clipboard?.writeText(a); p.toast(`${label} copied`); };
  const canLock = (p.yes > 0 || p.no > 0) && !p.busyLock;
  return (
    <div>
      <div className="between"><h3 style={{ margin: 0 }}>Collateral → margin credit</h3>
        {p.lock
          ? <span className="pill" style={{ color: "var(--green)", borderColor: "var(--green)" }}>🔒 Locked on-chain</span>
          : <span className="pill">Not locked</span>}</div>
      <p className="small">Locking calls the OneMargin lock program: your YES/NO tokens move into your per-user PDA vault on devnet — while locked you hold 0 and <b>cannot sell them</b>. Credit appears only after the lock confirms, computed from the on-chain LockRecord. <b>Locked in program vault (PDA) — no server key</b> can move these tokens; the program refuses release while a perp position is open on the lock. This position is in the OneMargin program, because Phoenix has not accepted the credit.</p>
      <div className="row" style={{ margin: "10px 0" }}>
        <button className="green" disabled={!canLock} onClick={p.onLock}>{p.busyLock ? p.busyLock : `🔒 Lock collateral (${p.marketName ? "selected market" : "pick a market"})`}</button>
        {p.lock && <button className="ghost" disabled={!!p.busyLock || p.positionsOpen > 0} title={p.positionsOpen > 0 ? "Close all perp positions first — the program refuses release while a position is open" : undefined} onClick={() => p.onWithdraw(p.lock!)}>Withdraw (program release)</button>}
        {p.lock && p.positionsOpen > 0 && <span className="small">Withdraw blocked: {p.positionsOpen} perp position(s) open — the lock program refuses release while a position account exists. Close them first.</span>}
        {!p.lock && (p.yes + p.no) <= 0 && <span className="small">Buy YES/NO first, then lock.</span>}
      </div>
      {p.lock && <p className="small">{p.lock.tx && <>Lock tx: <a href={solscanTx(p.lock.tx)} target="_blank" rel="noreferrer">{short(p.lock.tx)} ↗</a> · locked {new Date(p.lock.time).toLocaleTimeString()} · </>}your program vault holds YES {fmt(p.vaultYes, 4)} / NO {fmt(p.vaultNo, 4)} for this market.</p>}
      <div className="kv" style={{ marginTop: 10 }}>
        <span>Unlocked in wallet: YES {fmt(p.yes, 4)} · NO {fmt(p.no, 4)}</span><span>not credited</span>
        <span>Locked YES {fmt(lockedYes, 4)} × ${fmt(p.yesPrice, 4)}</span><span>${fmt(yv.grossUsd)} gross</span>
        <span>Locked NO {fmt(lockedNo, 4)} × ${fmt(1 - p.yesPrice, 4)}</span><span>${fmt(nv.grossUsd)} gross</span>
        <span>Base haircut (fixed protocol parameter)</span><span>{Math.round(BASE_HAIRCUT * 100)}%</span>
        <span>Expiry add-on (auto, {countdown(Math.floor(Date.now() / 1000) + p.secsLeft)} left)</span><span style={{ color: bColor }}>+{Math.round(p.addOn * 100)}%</span>
        <span><b>Effective haircut</b></span><span><b>{Math.round(p.effHaircut * 100)}%</b></span>
        <span><b>Margin credit — this market</b></span><span><b>${fmt(credit)}</b></span>
        <span><b>Margin credit — all locks</b></span><span><b>${fmt(p.totalCredit)}</b></span>
        <span>Credit at expiry − 5 min</span><span>${fmt(creditLate)}</span>
        <span><b>House pool (mUSDC)</b></span><span><b>{p.pool ? `$${fmt(p.pool.balanceUsd)} · $${fmt(p.pool.reservedUsd)} reserved · $${fmt(p.pool.availableUsd)} available` : "loading…"}</b></span>
      </div>
      <div className="meter" style={{ marginTop: 10 }}><div style={{ width: `${decayPct}%`, background: bColor }} /></div>
      <p className="small">Haircut fixed at 30% + expiry add-on (protocol parameter — not user-settable). Credit decay: margin credit shrinks as settlement approaches (expiry add-on ramps 0% → +50%, effective capped at 90%), forcing the perp smaller before collateral can gap to $0. Bar = credit at expiry−5min vs now.</p>
      <div className="bar" style={{ marginTop: 12 }}><div className="y" style={{ width: `${yv.grossUsd + nv.grossUsd > 0 ? (yv.grossUsd / (yv.grossUsd + nv.grossUsd)) * 100 : 50}%` }} /><div className="n" style={{ width: `${yv.grossUsd + nv.grossUsd > 0 ? (nv.grossUsd / (yv.grossUsd + nv.grossUsd)) * 100 : 50}%` }} /></div>
      <p className="small">Locked collateral mix: YES vs NO gross value.</p>
      {p.locks.length > 0 && <>
        <h4 style={{ margin: "10px 0 4px" }}>Your locks ({p.locks.length})</h4>
        <div className="tableScroll"><table className="cardTable"><thead><tr><th>Market</th><th>YES</th><th>NO</th><th>Lock tx</th><th /></tr></thead><tbody>
          {p.locks.map((l) => <tr key={l.market}>
            <td data-l="Market">{l.marketName}</td><td data-l="YES">{fmt(l.yes, 4)}</td><td data-l="NO">{fmt(l.no, 4)}</td>
            <td data-l="Lock tx"><a href={solscanTx(l.tx)} target="_blank" rel="noreferrer">View ↗</a></td>
            <td data-l=""><button className="ghost" disabled={!!p.busyLock || p.positionsOpen > 0} title={p.positionsOpen > 0 ? "Close all perp positions first" : undefined} onClick={() => p.onWithdraw(l)}>Withdraw</button></td>
          </tr>)}
        </tbody></table></div>
      </>}
      <div className="row">
        <button className="ghost" onClick={() => copy(VAULT_ADDR, "Lock program ID")}>Copy lock program ID</button>
        <button className="ghost" onClick={() => copy(BUILDER_ADDR, "Builder address")}>Copy builder address</button>
        <a href={solscanAcct(VAULT_ADDR)} target="_blank" rel="noreferrer"><button className="ghost">Lock program on Solscan ↗</button></a>
      </div>
    </div>
  );
}

function PerpPositionsTab(p: {
  positions: PreviewPosition[]; mark: number | null; credit: number; realizedPnl: number;
  onClose: (id: string) => void; onCloseAll: () => void;
}) {
  const used = totalMargin(p.positions);
  const available = Math.max(0, p.credit - used);
  const usedPct = p.credit > 0 ? Math.min(100, (used / p.credit) * 100) : 0;
  const totalUp = p.mark ? totalUPnl(p.positions, p.mark) : 0;
  return (
    <div>
      <div className="between">
        <h3 style={{ margin: 0 }}>Open perp positions ({p.positions.length})</h3>
        <div className="row">
          <span className="pill">uPnL <span className={totalUp >= 0 ? "good" : "bad"}>${fmt(totalUp)}</span></span>
          <span className="pill">Realized <span className={p.realizedPnl >= 0 ? "good" : "bad"}>${fmt(p.realizedPnl)}</span></span>
          {p.positions.length > 0 && <button className="red" onClick={p.onCloseAll}>Close all</button>}
        </div>
      </div>
      <p className="small" style={{ margin: "8px 0 0" }}>Credit ${fmt(p.credit)} · Used ${fmt(used)} · Available ${fmt(available)}</p>
      <div className="meter" style={{ margin: "6px 0 4px" }}><div style={{ width: `${usedPct}%`, background: usedPct > 85 ? "var(--red)" : usedPct > 60 ? "var(--amber)" : "var(--green)" }} /></div>
      {p.positions.length === 0 ? (
        <p className="small" style={{ marginTop: 12 }}>No open perp positions yet — <a href="#perp">open one below ↓</a></p>
      ) : (
        <div className="tableScroll"><table className="cardTable"><thead><tr><th>Side</th><th>Size</th><th>Entry → Mark</th><th>PnL</th><th>Written terms</th><th>Ends</th><th /></tr></thead><tbody>
          {p.positions.map((pos) => { const pnl = p.mark ? positionPnl(pos, p.mark) : 0; const pastDeadline = pos.deadline ? Date.now() / 1000 > pos.deadline : false; return (
            <tr key={pos.id}>
              <td data-l="Side"><span className={`pill side${pos.side === "long" ? "Long" : "Short"}`}>{pos.side === "long" ? "Long" : "Short"}</span>{pos.onChain && <><br /><span className="small">on-chain</span></>}</td>
              <td data-l="Size">${fmt(pos.notionalUsd)}<br /><span className="small">{pos.leverage}x · margin ${fmt(pos.marginUsd)}</span></td>
              <td data-l="Entry → Mark">${fmt(pos.entryMark)} → {p.mark ? `$${fmt(p.mark)}` : "—"}</td>
              <td data-l="PnL" className={pnl >= 0 ? "good" : "bad"}>{p.mark ? `$${fmt(pnl)} (${fmt(positionPnlPct(pos, p.mark))}%)` : "—"}</td>
              <td data-l="Written terms">{pos.onChain ? <>win ≤ ${fmt(pos.maxWinUsd ?? 0)} · loss ≤ ${fmt(pos.maxLossUsd ?? 0)}<br /><span className="small">paid from the house pool</span></> : <>liq. ~${fmt(positionLiq(pos))}<br /><span className="small">estimate</span></>}</td>
              <td data-l="Ends">{pos.deadline ? <>{countdown(pos.deadline)}<br />{pastDeadline && <span className="small bad">past deadline — anyone can settle</span>}</> : "—"}</td>
              <td data-l=""><button className="ghost" onClick={() => p.onClose(pos.id)}>{pastDeadline ? "Settle" : "Close"}</button></td>
            </tr>); })}
        </tbody></table></div>
      )}
    </div>
  );
}

type PredHolding = { row: MarketRow; yes: number; no: number };

function PredictionPositionsTab(p: { holdings: PredHolding[]; baseHaircut: number; loading?: boolean; onClose: (h: PredHolding) => void; busy: string; lockedPdas: string[] }) {
  if (p.holdings.length === 0) {
    if (p.loading) return <><div className="skel" /><p className="small">Loading your positions from devnet…</p></>;
    return <p className="small">No prediction positions yet — <a href="#markets">buy YES/NO in Markets below ↓</a></p>;
  }
  const total = p.holdings.reduce((a, h) => a + valueCollateral(h.yes, marketState(h.row.account).price).grossUsd + valueCollateral(h.no, 1 - marketState(h.row.account).price).grossUsd, 0);
  return (
    <div>
      <p className="small" style={{ margin: "0 0 8px" }}>{p.holdings.length} market(s) held · total value <b>${fmt(total)}</b> — this is the collateral behind your margin credit (see Credit vault tab). Close sells the full YES and NO holding back to USDC.</p>
      <div className="tableScroll"><table className="cardTable"><thead><tr><th>Market</th><th>YES</th><th>NO</th><th>Value</th><th>Ends in</th><th>Haircut</th><th>Close</th></tr></thead><tbody>
        {p.holdings.map((h) => { const yp = marketState(h.row.account).price; const yv = valueCollateral(h.yes, yp).grossUsd; const nv = valueCollateral(h.no, 1 - yp).grossUsd; const sLeft = Math.max(0, h.row.account.endTs.toNumber() - Math.floor(Date.now() / 1000)); const eff = Math.round(effectiveHaircut(p.baseHaircut, sLeft) * 100); const bucket = expiryBucket(sLeft); const bColor = bucket === "safe" ? "var(--green)" : bucket === "watch" ? "var(--amber)" : "var(--red)"; const locked = p.lockedPdas.includes(h.row.pda); return (
          <tr key={h.row.pda}>
            <td data-l="Market"><b>{decodeName(h.row.account)}</b><br /><span className="small">YES {fmt(yp * 100)}% · <a href={solscanAcct(h.row.pda)} target="_blank" rel="noreferrer">Solscan ↗</a></span></td>
            <td data-l="YES">{h.yes > 0 ? <>{fmt(h.yes, 4)}<br /><span className="small">${fmt(yv)}</span></> : "—"}</td>
            <td data-l="NO">{h.no > 0 ? <>{fmt(h.no, 4)}<br /><span className="small">${fmt(nv)}</span></> : "—"}</td>
            <td data-l="Value"><b>${fmt(yv + nv)}</b></td>
            <td data-l="Ends in">{countdown(h.row.account.endTs.toNumber())}</td>
            <td data-l="Haircut"><span className="pill" style={{ color: bColor, borderColor: bColor }} title="Effective haircut incl. expiry add-on">{eff}%</span></td>
            <td data-l="Close"><button className="ghost" disabled={!!p.busy || locked} title={locked ? "Locked in vault — close perp positions and withdraw first" : "Sell the full YES and NO holding back to USDC"} onClick={() => p.onClose(h)}>Close</button>{locked && <span className="pill" title="Tokens are in your program vault (PDA); they cannot be sold while locked">🔒 Locked</span>}</td>
          </tr>); })}
      </tbody></table></div>
    </div>
  );
}

type PosTab = "pred" | "perp" | "vault";

function PositionsTabs(p: {
  holdings: PredHolding[]; baseHaircut: number;
  positions: PreviewPosition[]; mark: number | null; credit: number; realizedPnl: number;
  onClose: (id: string) => void; onCloseAll: () => void;
  onClosePred: (h: PredHolding) => void; busy: string; lockedPdas: string[];
  vault: React.ReactNode;
  holdingsLoading?: boolean; holdingsRefreshing?: boolean; holdingsStale?: boolean;
}) {
  const [tab, setTab] = useState<PosTab>("perp");
  const [touched, setTouched] = useState(false);
  const pick = (t: PosTab) => { setTouched(true); setTab(t); };
  useEffect(() => {
    const fromHash = () => { if (window.location.hash === "#vault") { setTouched(true); setTab("vault"); } };
    fromHash();
    window.addEventListener("hashchange", fromHash);
    return () => window.removeEventListener("hashchange", fromHash);
  }, []);
  useEffect(() => {
    if (touched) return;
    if (p.positions.length > 0) setTab("perp");
    else if (p.holdings.length > 0) setTab("pred");
  }, [touched, p.positions.length, p.holdings.length]);
  const btn = (t: PosTab, label: string, count?: number) => (
    <button key={t} className={`tabbtn${tab === t ? " on" : ""}`} onClick={() => pick(t)} role="tab" aria-selected={tab === t}>{label}{count !== undefined ? ` (${count})` : ""}</button>
  );
  return (
    <section className="card" id="positions">
      <div className="tabbar" role="tablist">
        {btn("pred", "Prediction positions", p.holdings.length)}
        {btn("perp", "Perp positions", p.positions.length)}
        {btn("vault", "Credit vault")}
        {p.holdingsRefreshing && <span className="pill">↻ refreshing…</span>}
        {!p.holdingsRefreshing && p.holdingsStale && <span className="pill warn">last known — RPC busy</span>}
      </div>
      {tab === "pred" && <PredictionPositionsTab holdings={p.holdings} baseHaircut={p.baseHaircut} loading={p.holdingsLoading} onClose={p.onClosePred} busy={p.busy} lockedPdas={p.lockedPdas} />}
      {tab === "perp" && <PerpPositionsTab positions={p.positions} mark={p.mark} credit={p.credit} realizedPnl={p.realizedPnl} onClose={p.onClose} onCloseAll={p.onCloseAll} />}
      {tab === "vault" && p.vault}
    </section>
  );
}

function PerpSection(p: {
  credit: number; mark: number | null; markErr: string; reloadMark: () => void; toast: (t: string, tx?: string, err?: boolean) => void;
  positions: PreviewPosition[];
  backingLock: { market: string; name: string; credit: number } | null;
  poolAvailable: number;
  onOpen: (side: "long" | "short", lev: number, margin: number) => void;
}) {
  const [lev, setLev] = useState(10);
  const [side, setSide] = useState<"long" | "short">("long");
  const [marginMode, setMarginMode] = useState<{ kind: "usd" | "pct"; v: number }>({ kind: "pct", v: 100 });
  const [customMargin, setCustomMargin] = useState("");
  if (!p.mark) return <section className="card" id="perp"><h2>Perp — SOL (OneMargin program)</h2><p>Loading SOL mark… {p.markErr && <span className="bad">{p.markErr}</span>}</p><button className="ghost" onClick={p.reloadMark}>Retry mark</button></section>;
  const mark = p.mark;
  const usedMargin = totalMargin(p.positions);
  const available = Math.max(0, p.credit - usedMargin);
  const margin = customMargin ? Number(customMargin) || 0 : marginMode.kind === "usd" ? marginMode.v : available * (marginMode.v / 100);
  const prev = perpPreview(margin, mark, lev);
  const liq = side === "long" ? prev.liqLong : prev.liqShort;
  const fundingDay = prev.notionalUsd * 0.0001 * 24;
  const tryOpen = () => {
    if (p.positions.length >= MAX_POSITIONS) { p.toast(`Position limit reached (${MAX_POSITIONS} max) — close one first`, undefined, true); return; }
    if (!p.backingLock) { p.toast("Lock prediction tokens in the Credit vault first — a position needs locked collateral", undefined, true); return; }
    if (margin <= 0) { p.toast("Set a margin amount first", undefined, true); return; }
    if (margin > p.backingLock.credit + 1e-9) { p.toast(`Not enough credit on the backing lock: need $${fmt(margin)} margin, $${fmt(p.backingLock.credit)} on “${p.backingLock.name}”`, undefined, true); return; }
    if (Math.min(MAX_WIN_USD, p.poolAvailable) <= 0) { p.toast("House pool is empty — positions cannot open until the pool is funded", undefined, true); return; }
    p.onOpen(side, lev, margin);
  };
  return (
    <section className="card" id="perp">
      <h2>Perp — SOL (OneMargin program) ${fmt(mark)}</h2>
      <p className="small">Open a new on-chain position here. Everything already open lives in the <a href="#positions">Perp positions tab ↑</a> (${fmt(available)} of ${fmt(p.credit)} credit available). {p.backingLock ? <>Backing lock: <b>{p.backingLock.name}</b> — credit ${fmt(p.backingLock.credit)} · house pool ${fmt(p.poolAvailable)} available · max win ${fmt(Math.min(MAX_WIN_USD, p.poolAvailable))} per position.</> : "No unlocked backing lock yet — lock prediction tokens in the Credit vault first."}</p>
      <div className="row">
        <button className={side === "long" ? "green" : "ghost"} onClick={() => setSide("long")}>Long</button>
        <button className={side === "short" ? "red" : "ghost"} onClick={() => setSide("short")}>Short</button>
        {[5, 10, 20].map((l) => <button key={l} className={`chip${lev === l ? " on" : ""}`} onClick={() => setLev(l)}>{l}x</button>)}
        {[5, 10, 25].map((n) => <button key={n} className={`chip${!customMargin && marginMode.kind === "usd" && marginMode.v === n ? " on" : ""}`} onClick={() => { setMarginMode({ kind: "usd", v: n }); setCustomMargin(""); }}>${n}</button>)}
        {[25, 50, 75, 100].map((s) => <button key={s} className={`chip${!customMargin && marginMode.kind === "pct" && marginMode.v === s ? " on" : ""}`} onClick={() => { setMarginMode({ kind: "pct", v: s }); setCustomMargin(""); }}>{s === 100 ? "Max" : `${s}%`}</button>)}
        <input placeholder="Custom margin $" value={customMargin} onChange={(e) => setCustomMargin(e.target.value.replace(/[^0-9.]/g, ""))} style={{ width: 130 }} />
      </div>
      <label className="small">Leverage: {lev}x (1–20x) · new position margin ${fmt(margin)}</label>
      <input type="range" min={1} max={20} value={lev} onChange={(e) => setLev(Number(e.target.value))} />
      <div className="kv" style={{ marginTop: 10 }}>
        <span>New position margin</span><span>${fmt(margin)} of ${fmt(available)} available</span>
        <span>Entry (mark)</span><span>${fmt(mark)}</span>
        <span>Notional / size</span><span>${fmt(prev.notionalUsd)} · {fmt(prev.sizeSol, 4)} SOL</span>
        <span>Liquidation ({side}, est.)</span><span>${fmt(liq)}</span>
        <span>Funding est. (1bp/h)</span><span>~${fmt(fundingDay)}/day</span>
      </div>
      <div className="tableScroll keepScroll"><table><thead><tr><th>SOL move</th><th>-20%</th><th>-10%</th><th>-5%</th><th>+5%</th><th>+10%</th><th>+20%</th></tr></thead>
      <tbody><tr><td>uPnL ({side})</td>{[-20, -10, -5, 5, 10, 20].map((m) => { const v = prev.notionalUsd * (m / 100) * (side === "long" ? 1 : -1); return <td key={m} className={v >= 0 ? "good" : "bad"}>${fmt(v)}</td>; })}</tr></tbody></table></div>
      <div className="row" style={{ marginTop: 12 }}>
        <button onClick={tryOpen}>Open on-chain position</button>
        <span className="pill badge">{p.positions.length} / {MAX_POSITIONS} open · adds a new position, keeps existing</span>
      </div>
      <p className="small warn">On-chain position, written terms: the program reads the entry SOL price from Pyth and your collateral value from the pm-AMM market on-chain, fixes your max win (${fmt(Math.min(MAX_WIN_USD, p.poolAvailable))}) and max loss at open, and reserves the max win from the house pool first. A win pays the written dollar amount from the pool. A loss takes the number of locked tokens that matched that dollar loss at the price saved at open, and never takes more than the max loss. After the prediction market ends, anyone can settle. This position is in the OneMargin program, because Phoenix has not accepted the credit, so it is not a Phoenix fill.</p>
    </section>
  );
}

function HealthSection(p: { credit: number; mark: number | null; gross: number; baseHaircut: number; secsLeft: number; positions: PreviewPosition[]; realizedPnl: number }) {
  const [move, setMove] = useState(-10);
  const [side, setSide] = useState<"long" | "short">("long");
  const [lev] = useState(10);
  const [resLoss, setResLoss] = useState(true);
  const [expiryOn, setExpiryOn] = useState(true);
  const [collateral, setCollateral] = useState("");
  const gross = collateral ? Number(collateral) || 0 : p.gross > 0 ? p.gross : 50;
  const hasPos = p.positions.length > 0 && p.mark !== null;
  // With open positions the sim runs on ALL of them (shock hits every
  // position, keeper closes worst-first). Without, fall back to the
  // hypothetical single-position Scenario B comparison.
  const simIn = { grossUsd: gross, baseHaircut: p.baseHaircut, secondsToExpiry: p.secsLeft, leverage: lev, side, shockPct: move, resolutionLoss: resLoss };
  const on = runKeeperSim({ ...simIn, expiryHaircutOn: true });
  const off = runKeeperSim({ ...simIn, expiryHaircutOn: false });
  const multiIn = hasPos ? { positions: p.positions, grossUsd: gross, baseHaircut: p.baseHaircut, secondsToExpiry: p.secsLeft, mark: p.mark as number, shockPct: move, resolutionLoss: resLoss, realizedPnlUsd: p.realizedPnl } : null;
  const mOn = multiIn ? runKeeperSimMulti({ ...multiIn, expiryHaircutOn: true }) : null;
  const mOff = multiIn ? runKeeperSimMulti({ ...multiIn, expiryHaircutOn: false }) : null;
  const shownSteps = hasPos ? (expiryOn ? mOn! : mOff!).steps : (expiryOn ? on : off).steps;
  const cur = p.mark && p.credit > 0 ? simulateHealth(p.credit, p.mark, lev, move, side) : null;
  const live = hasPos ? combinedHealth(p.positions, p.credit, p.realizedPnl, (p.mark as number) * (1 + move / 100)) : null;
  const liveNow = hasPos ? combinedHealth(p.positions, p.credit, p.realizedPnl, p.mark as number) : null;
  const verdict = (r: typeof on, label: string) => (
    <div className="stat" style={{ borderColor: r.survives ? "var(--green)" : "var(--red)" }}>
      <div className="k">{label}</div>
      <div className="v" style={{ color: r.survives ? "var(--green)" : "var(--red)" }}>{r.survives ? `Survives · $${fmt(r.finalEquityUsd)}` : `Bad debt $${fmt(r.badDebtUsd)}`}</div>
      <div className="small">haircut {Math.round(r.effectiveHaircut * 100)}% → credit ${fmt(r.creditUsd)} → {lev}x = ${fmt(r.notionalUsd)} · uPnL ${fmt(r.uPnlUsd)}</div>
    </div>
  );
  const mVerdict = (r: NonNullable<typeof mOn>, label: string) => (
    <div className="stat" style={{ borderColor: r.survives ? "var(--green)" : "var(--red)" }}>
      <div className="k">{label}</div>
      <div className="v" style={{ color: r.survives ? "var(--green)" : "var(--red)" }}>{r.survives ? `Survives · $${fmt(r.finalEquityUsd)}` : `Bad debt $${fmt(r.badDebtUsd)}`}</div>
      <div className="small">haircut {Math.round(r.effectiveHaircut * 100)}% → credit ${fmt(r.creditUsd)} · margin ${fmt(r.totalMarginUsd)} · notional ${fmt(r.totalNotionalUsd)} · uPnL ${fmt(r.uPnlUsd)} · keeper closed {r.closedCount}/{p.positions.length}</div>
    </div>
  );
  return (
    <section className="card" id="health">
      <div className="between"><h2>Combined health + keeper simulation{hasPos ? ` — your ${p.positions.length} open position(s)` : ` (${lev}x ${side})`}</h2><span className="pill badge">Simulation — no real trades</span></div>
      <p className="small">Scenario B: the prediction loses (collateral gaps to $0 at resolution) while the perp is also losing. Compare the same shock with the expiry haircut ON vs OFF. Keeper sells prediction collateral first (2% pm-AMM fee), then closes positions worst-first. On-chain keeper is roadmap — this is a browser simulation.{hasPos ? " The shock applies to all your open positions." : " Open on-chain positions above to run this on your actual positions."}</p>
      {liveNow && <div className="stats" style={{ margin: "12px 0" }}>
        <div className="stat"><div className="k">Combined health (live)</div><div className="v" style={{ color: liveNow.healthFactor >= 1.5 ? "var(--green)" : liveNow.healthFactor >= 1 ? "var(--amber)" : "var(--red)" }}>{fmt(liveNow.healthFactor)}</div><div className="small">equity ${fmt(liveNow.equityUsd)} / maintenance ${fmt(liveNow.maintenanceUsd)}</div></div>
        <div className="stat"><div className="k">Equity</div><div className="v">${fmt(liveNow.equityUsd)}</div><div className="small">credit ${fmt(p.credit)} + realized ${fmt(p.realizedPnl)} + uPnL ${fmt(liveNow.uPnlUsd)}</div></div>
        <div className="stat"><div className="k">Maintenance</div><div className="v">${fmt(liveNow.maintenanceUsd)}</div><div className="small">Σ notional×0.5% + Σ margin×10%</div></div>
        <div className="stat"><div className="k">Keeper status</div><div className="v" style={{ fontSize: 15 }}>{liveNow.keeperAction}</div><div className="small">{p.positions.length} position(s) · notional ${fmt(totalNotional(p.positions))}</div></div>
      </div>}
      <div className="row">
        {!hasPos && <><button className={side === "long" ? "green" : "ghost"} onClick={() => setSide("long")}>Long</button>
        <button className={side === "short" ? "red" : "ghost"} onClick={() => setSide("short")}>Short</button></>}
        <button className="red" onClick={() => setMove(-10)}>Crash −10%</button>
        <button className="ghost" onClick={() => setMove(10)}>Pump +10%</button>
        <button className="ghost" onClick={() => setMove(0)}>Reset 0%</button>
        <button className={resLoss ? "red" : "ghost"} onClick={() => setResLoss(!resLoss)}>{resLoss ? "● Resolution loss ON" : "Resolution loss OFF"}</button>
        <button className={expiryOn ? "green" : "ghost"} onClick={() => setExpiryOn(!expiryOn)}>{expiryOn ? "● Expiry haircut ON" : "Expiry haircut OFF"}</button>
        <input placeholder={`Collateral $ (default ${fmt(gross)})`} value={collateral} onChange={(e) => setCollateral(e.target.value.replace(/[^0-9.]/g, ""))} style={{ width: 190 }} />
      </div>
      <label className="small">SOL shock: {move}% (−30%…+30%) · market expires in {countdown(Math.floor(Date.now() / 1000) + p.secsLeft)}</label>
      <input type="range" min={-30} max={30} value={move} onChange={(e) => setMove(Number(e.target.value))} />
      <div className="stats" style={{ margin: "12px 0" }}>
        {hasPos ? <>{mVerdict(mOn!, "Your positions — with expiry haircut")}{mVerdict(mOff!, "Your positions — without (flat only)")}</> : <>{verdict(on, "With expiry haircut")}{verdict(off, "Without (flat haircut only)")}</>}
      </div>
      <h3 style={{ margin: "8px 0 4px" }}>Keeper sequence — expiry haircut {expiryOn ? "ON" : "OFF"}</h3>
      <ol className="small" style={{ margin: "4px 0 4px 18px", lineHeight: 1.7 }}>
        {shownSteps.map((s, i) => <li key={i}>{s}</li>)}
      </ol>
      {live && <p className="small">Your {p.positions.length} position(s) at this shock: health <b>{fmt(live.healthFactor)}</b> · mark ${fmt((p.mark as number) * (1 + move / 100))} · total uPnL <span className={live.uPnlUsd >= 0 ? "good" : "bad"}>${fmt(live.uPnlUsd)}</span> · {live.keeperAction}</p>}
      {!hasPos && cur && <p className="small">Hypothetical {lev}x {side} on your credit at this shock: health <b>{fmt(cur.healthFactor)}</b> · mark ${fmt(cur.markAfter)} · uPnL <span className={cur.uPnlUsd >= 0 ? "good" : "bad"}>${fmt(cur.uPnlUsd)}</span> · {cur.keeperAction}</p>}
    </section>
  );
}

function ActivitySection(p: { items: Activity[]; clear: () => void }) {
  return (
    <section className="card"><div className="between"><h2>Your activity (this session)</h2><button className="ghost" onClick={p.clear} disabled={!p.items.length}>Clear history</button></div>
      {p.items.length === 0 ? <p className="small">No trades yet this session. Your buys/sells appear here with Solscan links; perp opens/closes are on-chain program transactions too.</p> :
        <div className="tableScroll"><table className="cardTable"><thead><tr><th>Time</th><th>Market</th><th>Side</th><th>Amount</th><th>Tx</th></tr></thead><tbody>
          {p.items.map((a, i) => <tr key={i}><td data-l="Time">{a.time}</td><td data-l="Market">{a.market}</td><td data-l="Side">{a.side}</td><td data-l="Amount">{a.amount}</td><td data-l="Tx">{a.tx ? <a href={solscanTx(a.tx)} target="_blank" rel="noreferrer">View ↗</a> : "—"}</td></tr>)}
        </tbody></table></div>}
    </section>
  );
}

function ShareSection(p: { toast: (t: string) => void }) {
  const copyText = "Your prediction position can't margin a perp. OneMargin fixes that. $50 → $16.55 credit → 10x on-chain position in the OneMargin program. Live on Solana devnet, $0 to try:";
  const xUrl = `https://twitter.com/intent/tweet?text=${encodeURIComponent(copyText)}&url=${encodeURIComponent(DEMO_URL)}`;
  const tgUrl = `https://t.me/share/url?url=${encodeURIComponent(DEMO_URL)}&text=${encodeURIComponent(copyText)}`;
  const copy = () => { navigator.clipboard?.writeText(DEMO_URL); p.toast("Demo link copied"); };
  return (
    <section className="card"><h2>Share the demo</h2>
      <p className="small">Share buttons only — nothing is posted for you. Review the draft copy before posting.</p>
      <div className="row">
        <button className="ghost" onClick={copy}>Copy demo link</button>
        <a href={xUrl} target="_blank" rel="noreferrer"><button>Share on X ↗</button></a>
        <a href={tgUrl} target="_blank" rel="noreferrer"><button className="ghost">Share on Telegram ↗</button></a>
        <a href={solscanAcct(TRACTION_MARKET_PDA)} target="_blank" rel="noreferrer"><button className="ghost">Dec 8 market ↗</button></a>
      </div>
    </section>
  );
}

function HowSection() {
  return (
    <section className="card" id="how"><h2>How it works</h2>
      <div className="grid3">
        <div><h3>1 · Buy YES/NO</h3><p className="small">Trade binary outcome tokens on PREDICT pm-AMM (devnet mUSDC, burner wallet). 1 winning token = 1 USDC at settlement.</p></div>
        <div><h3>2 · Lock → credit</h3><p className="small">Outcome tokens are standard SPL tokens. Locking calls the OneMargin lock program, which moves them into your per-user PDA vault — you cannot sell them while locked, and no server key can move them. Credit = locked value (read from the on-chain LockRecord) at live AMM price minus the fixed 30% haircut (plus expiry add-on 0% → +50% as settlement nears, so credit decays before collateral can gap to $0), and appears only after the lock confirms. The program refuses release while a perp position is open on the lock.</p></div>
        <div><h3>3 · Perp + keeper</h3><p className="small">Open on-chain positions in the OneMargin program against that credit under one combined health factor — margin is shared, so each new position draws from the same available credit. This position is in the OneMargin program, because Phoenix has not accepted the credit. Each position fixes its max win (paid from the house pool, capped at $5) and max loss at open, at the Pyth entry price. If health drops, the keeper sells prediction collateral first, then closes positions worst-first.</p></div>
      </div>
      <h3>Honest limits</h3>
      <p className="small">Devnet only, $0 mainnet spend. Perp leg is an on-chain position in the OneMargin lock program (entry from Pyth, written max win/loss, house pool pays wins) — Phoenix mainnet acceptance of vault credit needs a Phoenix integration, so the perp is not a Phoenix fill. The vault lock is real and program-enforced: tokens move into your per-user PDA vault via the OneMargin lock program (<code>{LOCK_PROGRAM_ADDR}</code>) and cannot be sold while locked (haircut fixed at 30% + expiry add-on); the program refuses release while a position is open on the lock — there is no flag the owner can clear. Keeper is a browser simulation. Liquidation prices are estimates. Demo market PDA: <code>{DEMO_MARKET_PDA}</code></p>
    </section>
  );
}

export default function Page() {
  const { client, connection, publicKey, keypair, balances, status, error, fundNote, refresh, retryFunding } = useBurnerWallet({ storageKey: "onemargin" });
  const { markets, loading, err, retrying: marketsRetrying, load } = useMarkets(client);
  const { mark, err: markErr, reload: reloadMark } = usePhoenixMark();
  const { stats, loading: statsLoading, err: statsErr, source: statsSource, load: loadStats } = useStats(client, connection);
  const [picked, setPicked] = useState<MarketRow | null>(null);
  const [busy, setBusy] = useState("");
  // Holdings (balances + program locks) come from /api/holdings — one
  // batched server read. A failed read keeps last-known values (never 0).
  const [holdingsData, setHoldingsData] = useState<HoldingsResponse | null>(null);
  const [holdingsLoaded, setHoldingsLoaded] = useState(false);
  const [holdingsRefreshing, setHoldingsRefreshing] = useState(false);
  const [holdingsStale, setHoldingsStale] = useState(false);
  // Optimistic post-trade display: mint -> expected ui balance after the
  // trade, shown until the chain read catches up (or 35s pass).
  const [optimistic, setOptimistic] = useState<Record<string, { target: number; until: number }>>({});
  const releasedRef = useRef<Record<string, number>>({});
  const [amount, setAmount] = useState(5);
  const [custom, setCustom] = useState("");
  const haircut = BASE_HAIRCUT; // fixed protocol parameter — not user-settable
  const [locks, setLocks] = useState<LockRecord[]>([]);
  const [busyLock, setBusyLock] = useState("");
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [activity, setActivity] = useState<Activity[]>([]);
  const [positions, setPositions] = useState<PreviewPosition[]>([]);
  const [realizedPnl, setRealizedPnl] = useState(0);
  const [poolState, setPoolState] = useState<PoolState | null>(null);
  // Positions live ON-CHAIN (program Position accounts), not in this
  // browser — wiping storage changes nothing. Only realized PnL (closed
  // positions' accounting) persists locally per burner wallet.
  const realizedKey = publicKey ? `onemargin-realized-${publicKey.toBase58()}` : "";
  useEffect(() => {
    if (!realizedKey) return;
    try {
      const raw = localStorage.getItem(realizedKey);
      if (raw) setRealizedPnl(Number(JSON.parse(raw)) || 0);
    } catch { /* corrupted storage — start fresh */ }
  }, [realizedKey]);
  useEffect(() => {
    if (!realizedKey) return;
    try { localStorage.setItem(realizedKey, JSON.stringify(realizedPnl)); } catch { /* storage full/blocked */ }
  }, [realizedKey, realizedPnl]);
  // Sync on-chain positions from the program whenever locks change.
  const refreshPositions = useCallback(async () => {
    if (!publicKey || locks.length === 0) { setPositions([]); return; }
    try {
      const onChain = await fetchOnChainPositions(connection, publicKey, locks);
      setPositions(onChain.map((p) => ({
        id: p.pda, side: p.side, leverage: p.leverage,
        marginUsd: p.creditUsd, notionalUsd: p.notionalUsd, entryMark: p.entryPrice,
        openedAt: p.openedAt * 1000,
        onChain: true, market: p.market, mint: p.mint,
        maxWinUsd: p.maxWinUsd, maxLossUsd: p.maxLossUsd, creditUsd: p.creditUsd, deadline: p.deadline,
      })));
    } catch {
      // RPC failure keeps last-known positions — never render as "no positions".
    }
  }, [publicKey, connection, locks]);
  useEffect(() => { void refreshPositions(); }, [refreshPositions]);
  // Pool state (house mUSDC + reserved) refreshes with holdings.
  const refreshPool = useCallback(async () => {
    try { setPoolState(await fetchPoolState(connection)); } catch { /* keep last-known */ }
  }, [connection]);
  useEffect(() => { void refreshPool(); }, [refreshPool]);
  const toast = useCallback((text: string, tx?: string, isErr?: boolean) => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t.slice(-3), { id, text, tx, err: isErr }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 9000);
  }, []);
  const yesPrice = picked ? marketState(picked.account).price : 0.5;
  const secsLeft = picked ? Math.max(0, picked.account.endTs.toNumber() - Math.floor(Date.now() / 1000)) : 86400 * 3;
  const addOn = expiryAddOn(secsLeft);
  const effHaircut = effectiveHaircut(haircut, secsLeft);
  // Credit comes ONLY from tokens actually locked in the vault (confirmed
  // on-chain transfers), valued at each market's live AMM price with that
  // market's own effective haircut. Unlocked wallet balance earns nothing.
  const lockPrice = (l: LockRecord) => {
    const row = markets.find((m) => m.pda === l.market);
    return row ? marketState(row.account).price : null;
  };
  const lockSecsLeft = (l: LockRecord) => {
    const row = markets.find((m) => m.pda === l.market);
    return row ? Math.max(0, row.account.endTs.toNumber() - Math.floor(Date.now() / 1000)) : 0;
  };
  const gross = locks.reduce((a, l) => {
    const px = lockPrice(l);
    return px === null ? a : a + valueCollateral(l.yes, px).grossUsd + valueCollateral(l.no, 1 - px).grossUsd;
  }, 0);
  const credit = locks.reduce((a, l) => {
    const px = lockPrice(l);
    if (px === null) return a;
    const g = valueCollateral(l.yes, px).grossUsd + valueCollateral(l.no, 1 - px).grossUsd;
    return a + g * (1 - effectiveHaircut(BASE_HAIRCUT, lockSecsLeft(l)));
  }, 0);
  const pickedLock = picked ? locks.find((l) => l.market === picked.pda) ?? null : null;
  const lockedPdas = locks.map((l) => l.market);
  // Credit of one lock (same formula as the total above) — the backing
  // lock for a new position is the largest-credit lock with no open
  // position (one position per lock, program-enforced).
  const lockCredit = (l: LockRecord) => {
    const px = lockPrice(l);
    if (px === null) return 0;
    const g = valueCollateral(l.yes, px).grossUsd + valueCollateral(l.no, 1 - px).grossUsd;
    return g * (1 - effectiveHaircut(BASE_HAIRCUT, lockSecsLeft(l)));
  };
  const backingLock = useMemo(() => {
    const openMarkets = new Set(positions.map((p) => p.market));
    const cands = locks
      .filter((l) => !openMarkets.has(l.market))
      .map((l) => ({ market: l.market, name: l.marketName, credit: lockCredit(l) }))
      .filter((c) => c.credit > 0)
      .sort((a, b) => b.credit - a.credit);
    return cands[0] ?? null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [locks, positions, markets]);
  // ---- holdings: one batched server read drives positions, vault credit,
  // locks and the wallet pill. Failed reads keep last-known values.
  const marketsRef = useRef<MarketRow[]>([]);
  marketsRef.current = markets;
  const refreshHoldings = useCallback(async (): Promise<HoldingsResponse | null> => {
    if (!publicKey) return null;
    setHoldingsRefreshing(true);
    try {
      let h: HoldingsResponse;
      try {
        h = await fetchHoldingsApi(publicKey.toBase58());
      } catch {
        // Static hosting (GitHub Pages) has no API — batched direct read.
        h = await fetchHoldingsDirect(
          connection,
          publicKey,
          marketsRef.current
            .filter((m) => SEEDED_MARKET_PDAS.includes(m.pda))
            .map((m) => ({ pda: m.pda, yesMint: m.account.yesMint, noMint: m.account.noMint })),
        );
      }
      setHoldingsData(h);
      setHoldingsLoaded(true);
      setHoldingsStale(!!h.stale);
      // Settle optimistic entries the chain now reflects (or that expired).
      setOptimistic((prev) => {
        const now = Date.now();
        const next: typeof prev = {};
        for (const [mint, o] of Object.entries(prev)) {
          const chain = tokenUi(h, mint);
          const reached = o.target >= chain ? chain >= o.target - 1e-6 : chain <= o.target + 1e-6;
          if (!reached && now < o.until) next[mint] = o;
        }
        return next;
      });
      return h;
    } catch {
      setHoldingsStale(true);
      return null;
    } finally {
      setHoldingsRefreshing(false);
    }
  }, [publicKey, connection]);
  const pollHoldingsUntil = useCallback(async (pred: (h: HoldingsResponse) => boolean, timeoutMs = 30_000) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const h = await refreshHoldings();
      if (h && pred(h)) return true;
      if (Date.now() >= deadline) return false;
      await new Promise((r) => setTimeout(r, 4_000));
    }
  }, [refreshHoldings]);
  // Initial + periodic holdings refresh (30s) once the wallet exists.
  useEffect(() => {
    if (!publicKey) return;
    void refreshHoldings();
    void refreshPool();
    const t = setInterval(() => { void refreshHoldings(); void refreshPool(); }, 30_000);
    return () => clearInterval(t);
  }, [publicKey, refreshHoldings, refreshPool]);
  // Displayed ui balance for a mint: chain value, with the optimistic
  // post-trade target shown until the chain catches up.
  const displayUi = useCallback((mint: string): number => {
    const chain = tokenUi(holdingsData, mint);
    const o = optimistic[mint];
    if (o && Date.now() < o.until) {
      return o.target >= chain ? Math.max(chain, o.target) : Math.min(chain, o.target);
    }
    return chain;
  }, [holdingsData, optimistic]);
  // Locks from the holdings payload (LockRecord PDAs are the source of
  // truth); localStorage only carries tx/time display data. Guards: a lock
  // made seconds ago survives a lagging read; a just-released lock is not
  // resurrected by a stale cached payload.
  useEffect(() => {
    if (!publicKey || !holdingsData) return;
    const wallet = publicKey.toBase58();
    const fromChain = locksFromHoldings(
      holdingsData,
      marketsRef.current.map((m) => ({ pda: m.pda, name: decodeName(m.account) })),
      loadLocks(wallet),
    );
    setLocks((prev) => {
      const now = Date.now();
      const merged = fromChain.filter((l) => {
        const rel = releasedRef.current[l.market];
        return !(rel && now - rel < 90_000);
      });
      for (const p of prev) {
        if (!merged.some((l) => l.market === p.market) && now - p.time < 90_000 && !releasedRef.current[p.market]) merged.push(p);
      }
      saveLocks(wallet, merged);
      return merged;
    });
  }, [holdingsData, publicKey]);
  const amtUsd = custom ? Number(custom) || 0 : amount;

  const pos = useMemo(() => picked
    ? { yes: displayUi(picked.account.yesMint.toBase58()), no: displayUi(picked.account.noMint.toBase58()) }
    : { yes: 0, no: 0 }, [picked, displayUi]);
  const holdings = useMemo<PredHolding[]>(() => {
    if (!holdingsData && Object.keys(optimistic).length === 0) return [];
    const out: PredHolding[] = [];
    for (const r of markets) {
      const yes = displayUi(r.account.yesMint.toBase58());
      const no = displayUi(r.account.noMint.toBase58());
      if (yes > 0 || no > 0) out.push({ row: r, yes, no });
    }
    return out;
  }, [markets, holdingsData, optimistic, displayUi]);
  const vaultBal = useMemo(() => {
    if (!picked) return { yes: 0, no: 0 };
    const hl = holdingsData?.locks.find((l) => l.market === picked.pda);
    if (hl) return { yes: hl.vaultYes, no: hl.vaultNo };
    const lk = locks.find((l) => l.market === picked.pda);
    return { yes: lk?.yes ?? 0, no: lk?.no ?? 0 };
  }, [picked, holdingsData, locks]);
  useEffect(() => { if (!picked && markets.length) setPicked(markets[0]); }, [markets, picked]);
  const onPick = (r: MarketRow) => { setPicked(r); void refreshHoldings(); };

  const logPreview = (sideLabel: string, amount: string) =>
    setActivity((a) => [{ time: new Date().toLocaleTimeString(), market: "SOL perp (on-chain)", side: sideLabel, amount }, ...a]);
  // Open an ON-CHAIN position: the program writes a Position account, reads
  // the entry price from Pyth and the collateral value from the pm-AMM
  // market on-chain, fixes max win/loss, and reserves the max win from the
  // house pool. Margin here is the max loss (<= the backing lock's credit);
  // the whole backing lock's credit is committed while the position is open.
  const openPosition = async (side: "long" | "short", lev: number, margin: number) => {
    if (!mark) { toast("Phoenix mark unavailable — retry in a few seconds", undefined, true); return; }
    if (!keypair || !backingLock) { toast("Lock prediction tokens in the Credit vault first", undefined, true); return; }
    const lock = locks.find((l) => l.market === backingLock.market);
    if (!lock) { toast("Backing lock not found — refresh the page", undefined, true); return; }
    if (margin > backingLock.credit + 1e-9) { toast(`Not enough credit on the backing lock: $${fmt(backingLock.credit)} available`, undefined, true); return; }
    const maxWin = Math.min(MAX_WIN_USD, poolState?.availableUsd ?? 0);
    if (maxWin <= 0) { toast("House pool is empty — positions cannot open until the pool is funded", undefined, true); return; }
    setBusy("Opening on-chain position…");
    try {
      const sig = await openOnChainPosition(connection, keypair, lock, side, lev, margin, maxWin);
      toast(`On-chain ${side} opened: $${fmt(margin * lev)} notional at ${lev}x, max win $${fmt(maxWin)}, max loss $${fmt(margin)}`, sig);
      logPreview(`Open ${side} ${lev}x (on-chain)`, `$${fmt(margin)} margin · max win $${fmt(maxWin)}`);
      setActivity((a) => [{ time: new Date().toLocaleTimeString(), market: lock.marketName, side: "Backing lock", amount: `credit $${fmt(backingLock.credit)} committed`, tx: sig }, ...a]);
      await refreshPositions();
      await refreshPool();
      void refreshHoldings();
    } catch (e) {
      toast(`Open failed: ${String(e).replace(/^Error:\s*/, "").slice(0, 140)}`, undefined, true);
    } finally { setBusy(""); }
  };
  // Close (or settle) one on-chain position. Realized PnL is measured from
  // chain: USDC payout received minus the value of locked tokens sent to
  // the pool, at the live AMM price.
  const closePosition = async (id: string) => {
    const pos = positions.find((x) => x.id === id);
    if (!pos || !keypair || !publicKey || !pos.onChain || !pos.market || !pos.mint) return;
    const lock = locks.find((l) => l.market === pos.market);
    const marketPk = new PublicKey(pos.market);
    const yesMint = lock ? new PublicKey(lock.yesMint) : null;
    const noMint = lock ? new PublicKey(lock.noMint) : null;
    setBusy("Closing on-chain position…");
    try {
      const usdcBefore = await readUsdcBalance(connection, publicKey).catch(() => null);
      const vaultBefore = yesMint && noMint ? await readProgramVaultBalances(connection, publicKey, marketPk, yesMint, noMint).catch(() => null) : null;
      const sig = await closeOnChainPosition(connection, keypair, pos.market, pos.mint);
      const usdcAfter = await readUsdcBalance(connection, publicKey).catch(() => null);
      const vaultAfter = yesMint && noMint ? await readProgramVaultBalances(connection, publicKey, marketPk, yesMint, noMint).catch(() => null) : null;
      let pnl = 0;
      if (usdcBefore !== null && usdcAfter !== null) pnl += usdcAfter - usdcBefore;
      if (vaultBefore && vaultAfter && lock) {
        const px = lockPrice(lock);
        const legBefore = pos.mint === lock.yesMint ? vaultBefore.yes : vaultBefore.no;
        const legAfter = pos.mint === lock.yesMint ? vaultAfter.yes : vaultAfter.no;
        const lost = Math.max(0, legBefore - legAfter);
        if (px !== null) pnl -= lost * (pos.mint === lock.yesMint ? px : 1 - px);
      }
      setRealizedPnl((r) => r + pnl);
      toast(`On-chain ${pos.side} ${pos.leverage}x closed: realized PnL $${fmt(pnl)}`, sig);
      logPreview(`Close ${pos.side} ${pos.leverage}x (on-chain)`, `PnL $${fmt(pnl)}`);
      await refreshPositions();
      await refreshPool();
      void refreshHoldings();
    } catch (e) {
      toast(`Close failed: ${String(e).replace(/^Error:\s*/, "").slice(0, 140)}`, undefined, true);
    } finally { setBusy(""); }
  };
  const closeAllPositions = async () => {
    if (!keypair || positions.length === 0) return;
    setBusy("Closing all on-chain positions…");
    try {
      for (const pos of [...positions]) await closePosition(pos.id);
    } finally { setBusy(""); }
  };

  const onLock = async () => {
    if (!keypair || !picked) { toast("Wallet not ready yet", undefined, true); return; }
    setBusyLock("Locking on-chain…");
    try {
      const rec = await lockCollateral(connection, keypair, {
        pda: picked.pda, name: decodeName(picked.account),
        yesMint: picked.account.yesMint, noMint: picked.account.noMint,
      });
      setLocks((ls) => {
        const prev = ls.find((l) => l.market === rec.market);
        const merged: LockRecord = prev
          ? { ...rec, yes: prev.yes + rec.yes, no: prev.no + rec.no, yesRaw: (BigInt(prev.yesRaw) + BigInt(rec.yesRaw)).toString(), noRaw: (BigInt(prev.noRaw) + BigInt(rec.noRaw)).toString(), txs: [...(prev.txs ?? [prev.tx]), rec.tx] }
          : rec;
        const next = [...ls.filter((l) => l.market !== rec.market), merged];
        if (publicKey) saveLocks(publicKey.toBase58(), next);
        return next;
      });
      toast(`Locked ${fmt(rec.yes, 4)} YES + ${fmt(rec.no, 4)} NO in vault — credit active`, rec.tx);
      setActivity((a) => [{ time: new Date().toLocaleTimeString(), market: rec.marketName, side: "Lock collateral", amount: `${fmt(rec.yes, 4)} YES / ${fmt(rec.no, 4)} NO`, tx: rec.tx }, ...a]);
      await refresh();
      // Poll until the holdings read shows the LockRecord (credit settles).
      void pollHoldingsUntil((h) => h.locks.some((l) => l.market === rec.market && (l.yesRaw !== "0" || l.noRaw !== "0")));
    } catch (e) {
      toast(`Lock failed: ${String(e).replace(/^Error:\s*/, "").slice(0, 140)}`, undefined, true);
    } finally { setBusyLock(""); }
  };
  const onWithdraw = async (lock: LockRecord) => {
    if (!keypair) { toast("Wallet not ready yet", undefined, true); return; }
    if (positions.length > 0) { toast("Close all perp positions first — the lock program refuses release while a position is open", undefined, true); return; }
    setBusyLock("Releasing via program…");
    try {
      const sig = await releaseLock(connection, keypair, lock);
      setLocks((ls) => {
        const next = ls.filter((l) => l.market !== lock.market);
        if (publicKey) saveLocks(publicKey.toBase58(), next);
        return next;
      });
      releasedRef.current[lock.market] = Date.now();
      toast(`Withdrawn: ${fmt(lock.yes, 4)} YES + ${fmt(lock.no, 4)} NO back in wallet`, sig);
      setActivity((a) => [{ time: new Date().toLocaleTimeString(), market: lock.marketName, side: "Withdraw collateral", amount: `${fmt(lock.yes, 4)} YES / ${fmt(lock.no, 4)} NO`, tx: sig }, ...a]);
      await refresh();
      // Poll until the holdings read shows the lock released + tokens back.
      void pollHoldingsUntil((h) => !h.locks.some((l) => l.market === lock.market));
    } catch (e) {
      toast(`Withdraw failed: ${String(e).replace(/^Error:\s*/, "").slice(0, 140)}`, undefined, true);
    } finally { setBusyLock(""); }
  };

  const quoteText = useMemo(() => {
    if (!picked || amtUsd <= 0) return "";
    try {
      const raw = Math.round(amtUsd * 1_000_000);
      const q1 = quoteSwap(picked.account, "usdcToYes", raw);
      const q2 = quoteSwap(picked.account, "usdcToNo", raw);
      const f = (q: typeof q1, unit: string) => `${fmt(q.out / 1_000_000, 4)} ${unit} · fee $${fmt(q.fee / 1_000_000)} · avg $${fmt(q.avgPrice, 4)}`;
      return `Buy YES $${fmt(amtUsd)} → ${f(q1, "YES")} | Buy NO $${fmt(amtUsd)} → ${f(q2, "NO")} | Sell uses token amount = $ amount in tokens.`;
    } catch { return "Quote unavailable for this size."; }
  }, [picked, amtUsd]);

  const onTrade = async (r: MarketRow, dir: SwapDirection) => {
    if (!client || amtUsd <= 0) { toast("Set a trade amount first", undefined, true); return; }
    if ((dir === "yesToUsdc" || dir === "noToUsdc") && lockedPdas.includes(r.pda)) {
      toast("Locked in vault — close perp positions and withdraw first", undefined, true); return;
    }
    const label = { usdcToYes: "Buy YES", usdcToNo: "Buy NO", yesToUsdc: "Sell YES", noToUsdc: "Sell NO", yesToNo: "YES→NO", noToYes: "NO→YES" }[dir];
    setBusy(`${label} $${fmt(amtUsd)}…`);
    try {
      const raw = Math.round(amtUsd * 1_000_000);
      const marketPk = new PublicKey(r.pda);
      // Re-fetch the market so the quote uses fresh reserves, not the list snapshot.
      const fresh = (await client.fetchMarket(marketPk)) ?? r.account;
      const q = quoteSwap(fresh, dir, raw);
      const res = await client.send.swap(marketPk, dir, raw, minOutput(q)) as { signature?: string };
      const sig = res?.signature;
      toast(`${label} done on ${decodeName(r.account)}`, sig);
      setActivity((a) => [{ time: new Date().toLocaleTimeString(), market: decodeName(r.account), side: label, amount: `$${fmt(amtUsd)}`, tx: sig }, ...a]);
      // Show the traded amount immediately (optimistic, from the quote),
      // then poll the holdings read until the chain reflects it.
      const yesMint = r.account.yesMint.toBase58();
      const noMint = r.account.noMint.toBase58();
      const opt: Record<string, { target: number; until: number }> = {};
      const until = Date.now() + 35_000;
      if (dir === "usdcToYes") opt[yesMint] = { target: displayUi(yesMint) + q.out / 1e6, until };
      else if (dir === "usdcToNo") opt[noMint] = { target: displayUi(noMint) + q.out / 1e6, until };
      else if (dir === "yesToUsdc") opt[yesMint] = { target: Math.max(0, displayUi(yesMint) - amtUsd), until };
      else if (dir === "noToUsdc") opt[noMint] = { target: Math.max(0, displayUi(noMint) - amtUsd), until };
      if (Object.keys(opt).length) setOptimistic((prev) => ({ ...prev, ...opt }));
      setPicked(r);
      await refresh(); await load();
      void pollHoldingsUntil((h) => Object.entries(opt).every(([mint, o]) => {
        const chain = tokenUi(h, mint);
        return o.target >= chain ? chain >= o.target - 0.02 : chain <= o.target + 0.02;
      }));
    } catch (e) {
      console.error(`${label} failed`, e);
      const msg = String(e);
      const friendly = msg.includes("pay transaction fees") || msg.includes("fee-payer") || msg.includes("no record of a prior credit")
        ? "Burner has no SOL for fees — use Retry funding above."
        : msg.includes("SlippageExceeded") || msg.includes("6007")
        ? "price moved — try again"
        : msg.includes("insufficient") || msg.includes("0x1")
          ? "insufficient balance for this size"
          : msg.includes("fetch") || msg.includes("429")
            ? "devnet RPC busy — retry in a few seconds"
            : msg.replace(/^Error:\s*/, "").slice(0, 120);
      toast(`${label} failed: ${friendly}`, undefined, true);
    }
    finally { setBusy(""); }
  };

  // Close a prediction position from the Prediction positions tab: sell the
  // entire YES and/or NO holding back to USDC (same pm-AMM swap as the
  // Markets table's Sell buttons, but for the full balance, not the fixed
  // trade-size amount). Refuses when the market's tokens are locked in the
  // vault — close perp positions and withdraw first.
  const closePred = async (h: PredHolding) => {
    if (!client) { toast("Burner not ready yet", undefined, true); return; }
    if (busy) return;
    if (lockedPdas.includes(h.row.pda)) { toast("Locked in vault — close perp positions and withdraw first", undefined, true); return; }
    const yesMint = h.row.account.yesMint.toBase58();
    const noMint = h.row.account.noMint.toBase58();
    // Raw token amount to sell: prefer the confirmed on-chain balance so a
    // just-bought (optimistically shown) amount can't overshoot it.
    const rawOf = (mint: string, ui: number): number => {
      const tok = holdingsData?.tokens[mint];
      if (tok?.raw) {
        const r = Number(tok.raw);
        if (Number.isFinite(r) && r > 0) return Math.floor(r);
      }
      return Math.floor(ui * 10 ** (tok?.decimals ?? 6));
    };
    const sides: { dir: SwapDirection; raw: number; mint: string; label: string }[] = [];
    const yesRaw = rawOf(yesMint, h.yes);
    const noRaw = rawOf(noMint, h.no);
    if (yesRaw > 0) sides.push({ dir: "yesToUsdc", raw: yesRaw, mint: yesMint, label: `Sell ${fmt(h.yes, 4)} YES` });
    if (noRaw > 0) sides.push({ dir: "noToUsdc", raw: noRaw, mint: noMint, label: `Sell ${fmt(h.no, 4)} NO` });
    if (sides.length === 0) { toast("Nothing to close on this market", undefined, true); return; }
    const name = decodeName(h.row.account);
    setBusy(`Closing ${name}…`);
    try {
      for (const s of sides) {
        const fresh = (await client.fetchMarket(new PublicKey(h.row.pda))) ?? h.row.account;
        const q = quoteSwap(fresh, s.dir, s.raw);
        const res = await client.send.swap(new PublicKey(h.row.pda), s.dir, s.raw, minOutput(q)) as { signature?: string };
        toast(`${s.label} done on ${name} (~$${fmt(q.out / 1e6)})`, res?.signature);
        setActivity((a) => [{ time: new Date().toLocaleTimeString(), market: name, side: s.label, amount: `$${fmt(q.out / 1e6)}`, tx: res?.signature }, ...a]);
        setOptimistic((prev) => ({ ...prev, [s.mint]: { target: 0, until: Date.now() + 35_000 } }));
      }
      setPicked(h.row);
      await refresh(); await load();
      void pollHoldingsUntil((hd) => sides.every((s) => tokenUi(hd, s.mint) <= 0.02));
    } catch (e) {
      console.error("Close prediction failed", e);
      const msg = String(e);
      const friendly = msg.includes("pay transaction fees") || msg.includes("fee-payer") || msg.includes("no record of a prior credit")
        ? "Burner has no SOL for fees — use Retry funding above."
        : msg.includes("SlippageExceeded") || msg.includes("6007")
        ? "price moved — try again"
        : msg.includes("insufficient") || msg.includes("0x1")
          ? "insufficient balance for this size"
          : msg.includes("fetch") || msg.includes("429")
            ? "devnet RPC busy — retry in a few seconds"
            : msg.replace(/^Error:\s*/, "").slice(0, 120);
      toast(`Close failed: ${friendly}`, undefined, true);
    } finally { setBusy(""); }
  };

  return (
    <>
      <Header mark={mark} addr={publicKey?.toBase58() ?? ""} sol={balances?.sol ?? 0} usdc={balances?.usdc ?? 0} status={status} />
      <div className="wrap">
        <Hero mark={mark} credit={credit} seeded={markets.filter((m) => SEEDED_MARKET_PDAS.includes(m.pda)).length} />
        <PositionsTabs holdings={holdings} baseHaircut={haircut} positions={positions} mark={mark} credit={credit} realizedPnl={realizedPnl}
          onClose={closePosition} onCloseAll={closeAllPositions} onClosePred={closePred} busy={busy} lockedPdas={lockedPdas}
          holdingsLoading={!holdingsLoaded && holdingsRefreshing} holdingsRefreshing={holdingsRefreshing} holdingsStale={holdingsStale}
          vault={<VaultSection marketName={picked ? decodeName(picked.account) : ""} yes={pos.yes} no={pos.no} yesPrice={yesPrice} lock={pickedLock} locks={locks} vaultYes={vaultBal.yes} vaultNo={vaultBal.no} addOn={addOn} effHaircut={effHaircut} secsLeft={secsLeft} totalCredit={credit} busyLock={busyLock} positionsOpen={positions.length} pool={poolState} onLock={onLock} onWithdraw={onWithdraw} toast={(t) => toast(t)} />} />
        <TractionSection stats={stats} loading={statsLoading} err={statsErr} source={statsSource} onRefresh={loadStats} />
        {error && <p className="bad">Wallet: {error} <button className="ghost" onClick={() => refresh()}>Retry wallet</button></p>}
        {fundNote && !error && <p className="small">💧 {fundNote}</p>}
        {balances && balances.sol < 0.003 && status !== "funding" && (
          <section className="card" style={{ borderColor: "#f59e0b" }}>
            <h3 style={{ marginTop: 0 }}>⚠ Your burner needs devnet SOL for fees</h3>
            <p className="small">Trades pay a tiny Solana fee in SOL. Your burner has {fmt(balances.sol, 4)} SOL, so trades will fail until it is topped up. Retry funding asks the faucet + sponsor again, or send devnet SOL to your burner address from the Solana faucet.</p>
            <div className="row">
              <button onClick={() => { retryFunding(); toast("Retrying funding…"); }}>Retry funding</button>
              <button className="ghost" onClick={() => { if (publicKey) { navigator.clipboard.writeText(publicKey.toBase58()); toast("Burner address copied"); } }}>Copy burner address</button>
              <a href="https://faucet.solana.com" target="_blank" rel="noreferrer"><button className="ghost">Solana devnet faucet ↗</button></a>
            </div>
            {publicKey && <p className="small">Burner: <code>{publicKey.toBase58()}</code></p>}
          </section>
        )}
        <MarketsSection rows={markets} loading={loading} err={err} retrying={marketsRetrying} picked={picked?.pda ?? ""} busy={busy}
          amount={amount} setAmount={setAmount} custom={custom} setCustom={setCustom}
          onPick={onPick} onTrade={onTrade} onRefresh={load} quote={quoteText} baseHaircut={haircut} lockedPdas={lockedPdas} />
        <PerpSection credit={credit} mark={mark} markErr={markErr} reloadMark={reloadMark} toast={toast}
          positions={positions} backingLock={backingLock} poolAvailable={poolState?.availableUsd ?? 0} onOpen={openPosition} />
        <HealthSection credit={credit} mark={mark} gross={gross} baseHaircut={haircut} secsLeft={secsLeft} positions={positions} realizedPnl={realizedPnl} />
        <div className="grid2">
          <ActivitySection items={activity} clear={() => setActivity([])} />
          <ShareSection toast={(t) => toast(t)} />
        </div>
        <HowSection />
        <footer>
          OneMargin · Solana devnet only · pm-AMM program <code>GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y</code> · lock program <code>{LOCK_PROGRAM_ADDR}</code> · mUSDC <code>3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ</code><br />
          <a href={REPO_URL} target="_blank" rel="noreferrer">GitHub repo</a> · <a href={solscanAcct(TRACTION_MARKET_PDA)} target="_blank" rel="noreferrer">Dec 8 traction market</a> · Built for Solana Perps &amp; Prediction Markets Hackathon (closes Dec 8, 22:00 WAT).
        </footer>
      </div>
      <Toasts toasts={toasts} />
    </>
  );
}
