/**
 * OneMargin risk model: time-to-expiry haircut + keeper simulation.
 *
 * Why: prediction collateral can gap to $0 at resolution (losing side).
 * A flat haircut does not defend a perp margined on a market that settles
 * in 5 minutes. The expiry add-on shrinks margin credit as settlement
 * approaches, so the perp is forced smaller (or closed by the keeper)
 * BEFORE the collateral can gap.
 *
 * Formula (documented in the UI):
 *   expiryAddOn(s) = 0                         for s > 24h
 *                  = 0.30 * (24h - s)/(23h)    for 1h < s <= 24h  (0 -> +30%)
 *                  = 0.30 + 0.20*(1h - s)/1h   for 0 <= s <= 1h   (+30% -> +50%)
 *                  = 0.50                      for s <= 0 (expired)
 *   effectiveHaircut = min(90%, baseHaircut + expiryAddOn)
 *   marginCredit     = collateralGrossUsd * (1 - effectiveHaircut)
 *
 * Example: base 30%, 30 min to expiry -> addOn +40% -> effective 70%
 * -> $50 collateral = $15 credit (vs $35 with >24h to expiry).
 */
export const EXPIRY_CAP = 0.9; // effective haircut never exceeds 90%
/**
 * Fixed protocol haircut. NOT user-settable: credit = gross × (1 − effective),
 * effective = BASE_HAIRCUT + expiryAddOn (deterministic ramp, capped at 90%).
 * On mainnet this lives in the vault program as a governed parameter.
 */
export const BASE_HAIRCUT = 0.3;
const DAY = 86400;
const HOUR = 3600;

export function expiryAddOn(secondsToExpiry: number): number {
  const s = secondsToExpiry;
  if (s <= 0) return 0.5;
  if (s > DAY) return 0;
  if (s > HOUR) return 0.3 * ((DAY - s) / (DAY - HOUR));
  return 0.3 + 0.2 * ((HOUR - s) / HOUR);
}

export function effectiveHaircut(baseHaircut: number, secondsToExpiry: number): number {
  return Math.min(EXPIRY_CAP, baseHaircut + expiryAddOn(secondsToExpiry));
}

/** Margin credit for a gross collateral value at a given time-to-expiry. */
export function creditAt(grossUsd: number, baseHaircut: number, secondsToExpiry: number): number {
  return grossUsd * (1 - effectiveHaircut(baseHaircut, secondsToExpiry));
}

/** UI bucket for a market's expiry risk. */
export type ExpiryBucket = "safe" | "watch" | "danger";
export function expiryBucket(secondsToExpiry: number): ExpiryBucket {
  if (secondsToExpiry > DAY) return "safe";
  if (secondsToExpiry > HOUR) return "watch";
  return "danger";
}

/* ---------------- Keeper simulation (Scenario B) ---------------- */

export interface KeeperSimInput {
  grossUsd: number; // prediction collateral market value at open
  baseHaircut: number; // 0..1
  secondsToExpiry: number; // at open
  leverage: number;
  side: "long" | "short";
  shockPct: number; // SOL move applied to the perp, e.g. -10
  resolutionLoss: boolean; // collateral gaps to $0 at settlement
  expiryHaircutOn: boolean; // compare protection ON vs OFF
}

export interface KeeperSimResult {
  effectiveHaircut: number;
  creditUsd: number;
  notionalUsd: number;
  uPnlUsd: number;
  healthAfterShock: number;
  steps: string[];
  finalEquityUsd: number; // trader wealth after keeper actions
  badDebtUsd: number; // >0 means the venue eats the shortfall
  survives: boolean;
}

import { combinedHealth, maintenanceFor, positionPnl, totalMargin, totalNotional, totalUPnl, worstFirst } from "./positions";
import type { PreviewPosition } from "./positions";

const MAINTENANCE_RATE = 0.005; // 0.5% (preview assumption, same as onemargin.ts)
const SELL_FEE = 0.02; // pm-AMM swap fee when keeper sells collateral
const f2 = (n: number) => `$${n.toFixed(2)}`;

/**
 * Deterministic keeper sequence. Assumptions (also shown in UI):
 * - Shock moves the perp only; collateral AMM value unchanged until resolution.
 * - Keeper sells collateral at market value minus the 2% pm-AMM fee.
 * - With the expiry haircut ON, credit decays as expiry nears, so the keeper
 *   sells collateral and closes the perp BEFORE settlement (at expiry-5min).
 * - With it OFF, a resolution loss gaps collateral to $0 before the keeper
 *   can sell — the gap is what creates bad debt.
 */
export function runKeeperSim(i: KeeperSimInput): KeeperSimResult {
  const effH = i.expiryHaircutOn ? effectiveHaircut(i.baseHaircut, i.secondsToExpiry) : i.baseHaircut;
  const credit = i.grossUsd * (1 - effH);
  const notional = credit * i.leverage;
  const dir = i.side === "long" ? 1 : -1;
  const uPnl = notional * (i.shockPct / 100) * dir;
  const maintenance = notional * MAINTENANCE_RATE + credit * 0.1;
  const health = maintenance > 0 ? (credit + uPnl) / maintenance : 0;
  const steps: string[] = [
    `Open: ${f2(i.grossUsd)} collateral, haircut ${Math.round(effH * 100)}% → credit ${f2(credit)} → ${i.leverage}x ${i.side} = ${f2(notional)} notional.`,
    `Shock ${i.shockPct}%: uPnL ${f2(uPnl)}, health factor ${health.toFixed(2)}.`,
  ];
  let cash = 0;
  let collateral = i.grossUsd;
  let perpOpen = true;

  // Expiry haircut ON: as settlement approaches, decaying credit forces the
  // keeper to de-risk before the gap can happen.
  if (i.expiryHaircutOn && i.resolutionLoss) {
    cash = collateral * (1 - SELL_FEE);
    steps.push(`Keeper (expiry haircut): credit decayed toward settlement — sold collateral pre-resolution for ${f2(cash)} (after 2% fee), closed perp realizing ${f2(uPnl)}.`);
    collateral = 0; perpOpen = false;
  } else if (i.resolutionLoss) {
    collateral = 0;
    steps.push(`Resolution loss: collateral gaps to $0 instantly — keeper cannot sell worthless tokens. Perp still open with uPnL ${f2(uPnl)}.`);
  } else if (health < 1.5) {
    cash = collateral * (1 - SELL_FEE);
    steps.push(`Keeper: health < 1.5 — sold prediction collateral first, recovered ${f2(cash)} (after 2% fee).`);
    collateral = 0;
    if (health < 1.1) { steps.push(`Keeper: health still < 1.1 — closed perp, realized ${f2(uPnl)}.`); perpOpen = false; }
  } else {
    steps.push(`Keeper: health ≥ 1.5 — no action needed.`);
  }

  const finalEquity = cash + collateral + uPnl;
  const badDebt = finalEquity < 0 ? -finalEquity : 0;
  steps.push(perpOpen && badDebt === 0
    ? `Perp remains open, backed by ${f2(cash + collateral)} equity.`
    : badDebt > 0
      ? `Bad debt ${f2(badDebt)} — shortfall socialized to the venue insurance fund.`
      : `Account closed cleanly. Final equity ${f2(finalEquity)}.`);
  return {
    effectiveHaircut: effH, creditUsd: credit, notionalUsd: notional, uPnlUsd: uPnl,
    healthAfterShock: health, steps, finalEquityUsd: finalEquity, badDebtUsd: badDebt,
    survives: badDebt === 0,
  };
}

/* ------------- Keeper simulation over ALL open positions ------------- */

export interface KeeperSimMultiInput {
  positions: PreviewPosition[]; // actual open on-chain positions
  grossUsd: number; // prediction collateral market value
  baseHaircut: number; // 0..1
  secondsToExpiry: number;
  mark: number; // live Phoenix mark before shock
  shockPct: number; // SOL move applied to every position, e.g. -10
  resolutionLoss: boolean; // collateral gaps to $0 at settlement
  expiryHaircutOn: boolean; // compare protection ON vs OFF
  realizedPnlUsd: number; // already-realized PnL from closed positions
}

export interface KeeperSimMultiResult {
  effectiveHaircut: number;
  creditUsd: number;
  totalMarginUsd: number;
  totalNotionalUsd: number;
  uPnlUsd: number; // total uPnL after shock (all positions)
  healthAfterShock: number;
  steps: string[];
  finalEquityUsd: number;
  badDebtUsd: number;
  survives: boolean;
  closedCount: number; // positions the keeper closed in the sequence
}

/**
 * Same keeper rules as runKeeperSim, applied to every open position:
 * shock hits all positions; keeper sells prediction collateral first at
 * health < 1.5, then closes positions worst-first while health < 1.1.
 * Positions are held fixed between ON/OFF (they were opened against the
 * effective-haircut credit); ON lets the keeper sell collateral before
 * resolution, OFF lets a resolution loss gap collateral to $0 first.
 * Equity definition matches combinedHealth (credit + realized + uPnL);
 * final equity counts realized uPnL of keeper-closed positions plus
 * uPnL of any still open, against cash + remaining collateral value.
 */
export function runKeeperSimMulti(i: KeeperSimMultiInput): KeeperSimMultiResult {
  const effH = i.expiryHaircutOn ? effectiveHaircut(i.baseHaircut, i.secondsToExpiry) : i.baseHaircut;
  const credit = i.grossUsd * (1 - effH);
  const markAfter = i.mark * (1 + i.shockPct / 100);
  const uPnl = totalUPnl(i.positions, markAfter);
  const health = combinedHealth(i.positions, credit, i.realizedPnlUsd, markAfter).healthFactor;
  const steps: string[] = [
    `Open: ${i.positions.length} position(s), margin ${f2(totalMargin(i.positions))} of credit ${f2(credit)} (haircut ${Math.round(effH * 100)}%), notional ${f2(totalNotional(i.positions))}.`,
    `Shock ${i.shockPct}% on all positions: total uPnL ${f2(uPnl)}, health factor ${health === Infinity ? "∞" : health.toFixed(2)}.`,
  ];
  let cash = 0;
  let collateral = i.grossUsd;
  let open = [...i.positions];
  let realized = i.realizedPnlUsd;
  const closeWorst = (untilHealth: number) => {
    for (const p of worstFirst(open, markAfter)) {
      const eq = cash + collateral * (1 - effH) + realized + totalUPnl(open, markAfter);
      const m = maintenanceFor(open);
      if (m === 0 || eq / m >= untilHealth) break;
      realized += positionPnl(p, markAfter);
      open = open.filter((x) => x.id !== p.id);
      steps.push(`Keeper: closed ${p.side} ${p.leverage}x (${f2(p.notionalUsd)} notional, uPnL ${f2(positionPnl(p, markAfter))}) — worst-first.`);
    }
  };

  if (i.expiryHaircutOn && i.resolutionLoss) {
    cash = collateral * (1 - SELL_FEE);
    steps.push(`Keeper (expiry haircut): credit decayed toward settlement — sold collateral pre-resolution for ${f2(cash)} (after 2% fee).`);
    collateral = 0;
    closeWorst(Infinity); // close everything: no collateral left to margin against
  } else if (i.resolutionLoss) {
    collateral = 0;
    steps.push(`Resolution loss: collateral gaps to $0 instantly — keeper cannot sell worthless tokens. ${open.length} position(s) still open.`);
    closeWorst(1.1);
  } else if (health < 1.5) {
    cash = collateral * (1 - SELL_FEE);
    steps.push(`Keeper: health < 1.5 — sold prediction collateral first, recovered ${f2(cash)} (after 2% fee).`);
    collateral = 0;
    closeWorst(1.1);
  } else {
    steps.push(`Keeper: health ≥ 1.5 — no action needed.`);
  }

  const finalEquity = cash + collateral + realized + totalUPnl(open, markAfter);
  const badDebt = finalEquity < 0 ? -finalEquity : 0;
  const closedCount = i.positions.length - open.length;
  steps.push(badDebt > 0
    ? `Bad debt ${f2(badDebt)} — shortfall socialized to the venue insurance fund.`
    : open.length > 0
      ? `${open.length} position(s) remain open, backed by ${f2(finalEquity)} equity.`
      : `All positions closed cleanly. Final equity ${f2(finalEquity)}.`);
  return {
    effectiveHaircut: effH, creditUsd: credit,
    totalMarginUsd: totalMargin(i.positions), totalNotionalUsd: totalNotional(i.positions),
    uPnlUsd: uPnl, healthAfterShock: health, steps,
    finalEquityUsd: finalEquity, badDebtUsd: badDebt, survives: badDebt === 0, closedCount,
  };
}
