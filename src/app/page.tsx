"use client";
import { useCallback, useEffect, useState } from "react";
import { PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import type { MarketAccount } from "@pm-amm/sdk";
import { useBurnerWallet } from "../lib/useBurnerWallet";
import { marketState, minOutput, quoteSwap } from "../lib/pm-amm-helpers";
import { fmt, perpPreview, simulateHealth, valueCollateral } from "../lib/onemargin";
import { SEEDED_MARKET_PDAS } from "../lib/config";

type MarketRow = { pda: string; account: MarketAccount };
const decodeName = (m: MarketAccount) => Buffer.from(m.name).toString().replace(/\0/g, "");

function usePhoenixMark() {
  const [mark, setMark] = useState<number | null>(null);
  useEffect(() => {
    let live = true;
    // Primary: /api/phoenix proxy (Vercel/server). Fallback: direct Phoenix REST
    // (verified CORS access-control-allow-origin: * 2026-12-05) for static hosting.
    const load = async () => {
      try {
        const d = await fetch("/api/phoenix").then((r) => r.json());
        if (live && d.mark) { setMark(d.mark); return; }
        throw new Error("no mark from proxy");
      } catch {
        try {
          const candles = await fetch("https://perp-api.phoenix.trade/v1/candles/SOL?timeframe=1m").then((r) => r.json());
          const last = candles[candles.length - 1];
          if (live && last?.markClose) setMark(last.markClose);
        } catch { /* keep last mark */ }
      }
    };
    load();
    const t = setInterval(load, 20000); // poll ≥15s per pm-AMM kit guidance
    return () => { live = false; clearInterval(t); };
  }, []);
  return mark;
}

function useMarkets(client: ReturnType<typeof useBurnerWallet>["client"]) {
  const [markets, setMarkets] = useState<MarketRow[]>([]);
  const [loading, setLoading] = useState(false);
  const load = useCallback(async () => {
    if (!client) return;
    setLoading(true);
    try {
      const all = (await client.fetchAllMarkets(443)) as unknown as MarketRow[];
      const now = Math.floor(Date.now() / 1000);
      const live = all.filter((r) => !r.account.resolved && r.account.endTs.toNumber() > now);
      const seeded = SEEDED_MARKET_PDAS.map((pda) => live.find((r) => r.pda === pda)).filter(Boolean) as MarketRow[];
      const rest = live.filter((r) => !SEEDED_MARKET_PDAS.includes(r.pda));
      setMarkets([...seeded, ...rest].slice(0, 12));
    } finally { setLoading(false); }
  }, [client]);
  useEffect(() => { load(); }, [load]);
  return { markets, loading, load };
}

function MarketsSection(props: { rows: MarketRow[]; onPick: (r: MarketRow) => void; picked: string; onBuy: (r: MarketRow, dir: "usdcToYes" | "usdcToNo") => void; busy: string }) {
  return (
    <section>
      <h2>1 · Markets — buy YES/NO on pm-AMM (devnet)</h2>
      <p className="small">Live devnet markets. Buy $5 YES or NO with your burner wallet, then use the tokens as margin below.</p>
      <table><thead><tr><th>Market</th><th>YES price</th><th>Actions</th></tr></thead>
      <tbody>{props.rows.map((r) => (
        <tr key={r.pda} style={props.picked === r.pda ? { background: "#1b2432" } : undefined}>
          <td>{decodeName(r.account)}</td>
          <td>{fmt(marketState(r.account).price * 100)}%</td>
          <td>
            <button onClick={() => props.onPick(r)}>Select</button>{" "}
            <button disabled={!!props.busy} onClick={() => props.onBuy(r, "usdcToYes")}>Buy YES $5</button>{" "}
            <button disabled={!!props.busy} onClick={() => props.onBuy(r, "usdcToNo")}>Buy NO $5</button>
          </td>
        </tr>))}</tbody></table>
      {props.busy && <p className="small">{props.busy}</p>}
    </section>
  );
}

function VaultSection(props: { yes: number; no: number; yesPrice: number }) {
  const yv = valueCollateral(props.yes, props.yesPrice);
  const nv = valueCollateral(props.no, 1 - props.yesPrice);
  const credit = yv.creditUsd + nv.creditUsd;
  return (
    <section>
      <h2>2 · Vault — prediction tokens → margin credit</h2>
      <p>YES tokens: {fmt(props.yes, 4)} × ${fmt(props.yesPrice, 4)} = ${fmt(yv.grossUsd)} gross → <b>${fmt(yv.creditUsd)}</b> credit (30% haircut)</p>
      <p>NO tokens: {fmt(props.no, 4)} × ${fmt(1 - props.yesPrice, 4)} = ${fmt(nv.grossUsd)} gross → <b>${fmt(nv.creditUsd)}</b> credit</p>
      <p><b>Total margin credit: ${fmt(credit)}</b> <span className="small">(demo vault: tokens stay in your burner wallet; production vault is an SPL vault account — see README)</span></p>
    </section>
  );
}

function PerpSection(props: { credit: number; mark: number | null }) {
  const [lev, setLev] = useState(10);
  if (!props.mark) return <section><h2>3 · Perp preview</h2><p>Loading Phoenix SOL mark…</p></section>;
  const p = perpPreview(props.credit, props.mark, lev);
  return (
    <section>
      <h2>3 · Perp preview — Phoenix SOL mark ${fmt(props.mark)}</h2>
      <label>Leverage <select value={lev} onChange={(e) => setLev(Number(e.target.value))}>{[5, 10, 20].map((l) => <option key={l} value={l}>{l}x</option>)}</select></label>
      <p>Margin credit ${fmt(props.credit)} → notional <b>${fmt(p.notionalUsd)}</b> ({fmt(p.sizeSol, 4)} SOL)</p>
      <p>Liquidation (preview est.): long ${fmt(p.liqLong)} · short ${fmt(p.liqShort)}</p>
      <p className="small">Unsigned preview only — Phoenix mainnet does not accept vault credit without integration (see README honest limits).</p>
    </section>
  );
}

function HealthSection(props: { credit: number; mark: number | null }) {
  if (!props.mark || props.credit <= 0) return <section><h2>4 · Combined health + keeper</h2><p>Buy YES/NO above to see health simulation.</p></section>;
  const rows = [-10, -5, 0, 5, 10].map((mv) => simulateHealth(props.credit, props.mark!, 10, mv, "long"));
  return (
    <section>
      <h2>4 · Combined health + keeper (10x long)</h2>
      <table><thead><tr><th>SOL move</th><th>Mark</th><th>uPnL</th><th>Health</th><th>Keeper</th></tr></thead>
      <tbody>{rows.map((r) => (
        <tr key={r.movePct}><td>{r.movePct}%</td><td>${fmt(r.markAfter)}</td><td>${fmt(r.uPnlUsd)}</td>
        <td className={r.healthFactor < 1 ? "bad" : r.healthFactor < 1.5 ? "warn" : "good"}>{fmt(r.healthFactor)}</td><td>{r.keeperAction}</td></tr>))}
      </tbody></table>
    </section>
  );
}

export default function Page() {
  const { client, connection, publicKey, balances, status, error, refresh } = useBurnerWallet({ storageKey: "onemargin" });
  const { markets, loading, load } = useMarkets(client);
  const mark = usePhoenixMark();
  const [picked, setPicked] = useState<MarketRow | null>(null);
  const [pos, setPos] = useState({ yes: 0, no: 0 });
  const [busy, setBusy] = useState("");
  const yesPrice = picked ? marketState(picked.account).price : 0.5;
  const credit = valueCollateral(pos.yes, yesPrice).creditUsd + valueCollateral(pos.no, 1 - yesPrice).creditUsd;

  const readPos = useCallback(async (r: MarketRow) => {
    if (!publicKey) return;
    const bal = async (mint: PublicKey) => {
      try { return Number((await connection.getTokenAccountBalance(getAssociatedTokenAddressSync(mint, publicKey))).value.uiAmount); } catch { return 0; }
    };
    setPos({ yes: await bal(r.account.yesMint), no: await bal(r.account.noMint) });
  }, [connection, publicKey]);

  const onPick = (r: MarketRow) => { setPicked(r); readPos(r); };
  const onBuy = async (r: MarketRow, dir: "usdcToYes" | "usdcToNo") => {
    if (!client) return;
    setBusy(`Buying ${dir === "usdcToYes" ? "YES" : "NO"}…`);
    try {
      const q = quoteSwap(r.account, dir, 5_000_000);
      await client.send.swap(new PublicKey(r.pda), dir, 5_000_000, minOutput(q));
      await refresh(); await load(); setPicked(r); await readPos(r); setBusy("Done.");
    } catch (e) { setBusy(`Failed: ${String(e)}`); }
  };

  return (
    <main>
      <h1>OneMargin</h1>
      <p>Use pm-AMM prediction positions as Phoenix perp margin — without selling them. Demo: <b>$50 YES → margin credit → leveraged SOL long, prediction position intact.</b></p>
      <p className="small">Wallet: {publicKey?.toBase58() ?? "…"} · Status: {status} · {balances ? `${fmt(balances.sol, 3)} SOL · ${fmt(balances.usdc)} mUSDC` : ""} {error && <span className="bad">{error}</span>}</p>
      {loading && <p>Loading markets…</p>}
      <MarketsSection rows={markets} onPick={onPick} picked={picked?.pda ?? ""} onBuy={onBuy} busy={busy} />
      <VaultSection yes={pos.yes} no={pos.no} yesPrice={yesPrice} />
      <PerpSection credit={credit} mark={mark} />
      <HealthSection credit={credit} mark={mark} />
      <p className="small">Devnet only. Program GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y · mUSDC 3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ</p>
    </main>
  );
}
