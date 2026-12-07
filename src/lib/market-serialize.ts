/**
 * JSON serialization for pm-AMM MarketAccount so the server can ship market
 * state to the browser in one HTTP response (see /api/markets) instead of
 * every phone hammering the public devnet RPC with getProgramAccounts.
 * BN -> decimal string, PublicKey -> base58. The client rehydrates real
 * BN/PublicKey objects, so marketState()/quoteSwap() work unchanged.
 */
import { BN } from "@anchor-lang/core";
import { PublicKey } from "@solana/web3.js";
import type { MarketAccount } from "@pm-amm/sdk";

export interface SerializedMarketAccount {
  authority: string;
  marketId: string;
  collateralMint: string;
  yesMint: string;
  noMint: string;
  vault: string;
  startTs: string;
  endTs: string;
  lZero: string;
  reserveYes: string;
  reserveNo: string;
  lastAccrualTs: string;
  cumYesPerShare: string;
  cumNoPerShare: string;
  totalYesDistributed: string;
  totalNoDistributed: string;
  totalLpShares: string;
  resolved: boolean;
  winningSide: number;
  bump: number;
  name: number[];
  initialPriceBps: number;
  group: string;
  unclaimedExcessYes: string;
  unclaimedExcessNo: string;
}

const bn = (v: { toString(): string } | undefined) => (v ? v.toString() : "0");
const pk = (v: PublicKey | undefined) => (v ? v.toBase58() : PublicKey.default.toBase58());

export function serializeMarket(m: MarketAccount): SerializedMarketAccount {
  return {
    authority: pk(m.authority),
    marketId: bn(m.marketId),
    collateralMint: pk(m.collateralMint),
    yesMint: pk(m.yesMint),
    noMint: pk(m.noMint),
    vault: pk(m.vault),
    startTs: bn(m.startTs),
    endTs: bn(m.endTs),
    lZero: bn(m.lZero),
    reserveYes: bn(m.reserveYes),
    reserveNo: bn(m.reserveNo),
    lastAccrualTs: bn(m.lastAccrualTs),
    cumYesPerShare: bn(m.cumYesPerShare),
    cumNoPerShare: bn(m.cumNoPerShare),
    totalYesDistributed: bn(m.totalYesDistributed),
    totalNoDistributed: bn(m.totalNoDistributed),
    totalLpShares: bn(m.totalLpShares),
    resolved: !!m.resolved,
    winningSide: m.winningSide ?? 0,
    bump: m.bump ?? 0,
    name: Array.from(m.name ?? []),
    initialPriceBps: m.initialPriceBps ?? 0,
    group: pk(m.group),
    unclaimedExcessYes: bn(m.unclaimedExcessYes),
    unclaimedExcessNo: bn(m.unclaimedExcessNo),
  };
}

export function deserializeMarket(s: SerializedMarketAccount): MarketAccount {
  return {
    authority: new PublicKey(s.authority),
    marketId: new BN(s.marketId),
    collateralMint: new PublicKey(s.collateralMint),
    yesMint: new PublicKey(s.yesMint),
    noMint: new PublicKey(s.noMint),
    vault: new PublicKey(s.vault),
    startTs: new BN(s.startTs),
    endTs: new BN(s.endTs),
    lZero: new BN(s.lZero),
    reserveYes: new BN(s.reserveYes),
    reserveNo: new BN(s.reserveNo),
    lastAccrualTs: new BN(s.lastAccrualTs),
    cumYesPerShare: new BN(s.cumYesPerShare),
    cumNoPerShare: new BN(s.cumNoPerShare),
    totalYesDistributed: new BN(s.totalYesDistributed),
    totalNoDistributed: new BN(s.totalNoDistributed),
    totalLpShares: new BN(s.totalLpShares),
    resolved: !!s.resolved,
    winningSide: s.winningSide ?? 0,
    bump: s.bump ?? 0,
    name: s.name ?? [],
    initialPriceBps: s.initialPriceBps ?? 0,
    group: new PublicKey(s.group),
    unclaimedExcessYes: new BN(s.unclaimedExcessYes),
    unclaimedExcessNo: new BN(s.unclaimedExcessNo),
  } as MarketAccount;
}

/** One market as served by GET /api/markets. */
export interface MarketApiRow {
  pda: string;
  name: string;
  yesPrice: number;
  noPrice: number;
  endTs: number;
  yesMint: string;
  noMint: string;
  seeded: boolean;
  account: SerializedMarketAccount;
}

export interface MarketsApiResponse {
  generatedAt: number;
  stale?: boolean;
  /** True when this is a placeholder served while the first upstream fetch runs in the background. */
  loading?: boolean;
  markets: MarketApiRow[];
}
