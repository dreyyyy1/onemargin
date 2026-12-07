/**
 * Multi-position on-chain position math.
 *
 * All positions live in on-chain Position accounts in the OneMargin program
 * (no Phoenix fills — Phoenix has not accepted the credit), margined against
 * the vault credit from pm-AMM outcome-token collateral. Formulas match
 * onemargin.ts / risk.ts:
 *   notional      = marginUsd * leverage
 *   uPnL          = notional * (mark - entry) / entry * dir   (dir: long +1, short -1)
 *   liqLong       = entry * (1 - 1/leverage + 0.5%)   (0.5% maintenance assumption)
 *   liqShort      = entry * (1 + 1/leverage - 0.5%)
 *
 * Combined health (same definition as simulateHealth in onemargin.ts,
 * generalized to N positions):
 *   equity      = margin credit + realized PnL + sum(uPnL)
 *   maintenance = sum(notional * 0.5%) + sum(margin * 10%)
 *   health      = equity / maintenance
 * (Single-position simulateHealth uses maintenance = notional*0.5% +
 * credit*10%, where credit == margin used; here each position contributes
 * its own margin*10% term.)
 */
import { MAINTENANCE_RATE } from "./onemargin";

export const MAX_POSITIONS = 10;

export interface PreviewPosition {
  id: string;
  side: "long" | "short";
  leverage: number;
  marginUsd: number;
  notionalUsd: number;
  entryMark: number;
  openedAt: number; // epoch ms
  /** On-chain (program v2) fields — set when the position comes from the
   * program's Position account instead of local preview state. */
  onChain?: boolean;
  market?: string; // prediction market PDA backing this position
  mint?: string; // outcome-token mint locked behind it
  maxWinUsd?: number; // written max win, paid from the house pool on a win
  maxLossUsd?: number; // written max loss, paid in locked tokens on a loss
  creditUsd?: number; // full credit of the backing lock (committed while open)
  deadline?: number; // epoch seconds (prediction market end; settle after)
}

export const dirOf = (p: PreviewPosition) => (p.side === "long" ? 1 : -1);

/** Unrealized PnL in USD at a given mark. */
export function positionPnl(p: PreviewPosition, mark: number): number {
  if (p.entryMark <= 0) return 0;
  return p.notionalUsd * ((mark - p.entryMark) / p.entryMark) * dirOf(p);
}

/** Unrealized PnL as % of the position's margin. */
export function positionPnlPct(p: PreviewPosition, mark: number): number {
  return p.marginUsd > 0 ? (positionPnl(p, mark) / p.marginUsd) * 100 : 0;
}

/** Estimated liquidation price (0.5% maintenance assumption, as perpPreview). */
export function positionLiq(p: PreviewPosition): number {
  return p.side === "long"
    ? p.entryMark * (1 - 1 / p.leverage + MAINTENANCE_RATE)
    : p.entryMark * (1 + 1 / p.leverage - MAINTENANCE_RATE);
}

export function totalMargin(positions: PreviewPosition[]): number {
  return positions.reduce((s, p) => s + p.marginUsd, 0);
}

export function totalNotional(positions: PreviewPosition[]): number {
  return positions.reduce((s, p) => s + p.notionalUsd, 0);
}

export function totalUPnl(positions: PreviewPosition[], mark: number): number {
  return positions.reduce((s, p) => s + positionPnl(p, mark), 0);
}

/** Maintenance margin for a set of positions (see header for definition). */
export function maintenanceFor(positions: PreviewPosition[]): number {
  return positions.reduce((s, p) => s + p.notionalUsd * MAINTENANCE_RATE + p.marginUsd * 0.1, 0);
}

export interface CombinedHealth {
  equityUsd: number;
  maintenanceUsd: number;
  healthFactor: number; // Infinity when no positions open
  uPnlUsd: number;
  keeperAction: string;
}

/**
 * Combined health across all open on-chain positions.
 * markAfterShock lets callers evaluate health at a shocked mark.
 */
export function combinedHealth(
  positions: PreviewPosition[],
  creditUsd: number,
  realizedPnlUsd: number,
  markAfterShock: number,
): CombinedHealth {
  const uPnlUsd = totalUPnl(positions, markAfterShock);
  const equityUsd = creditUsd + realizedPnlUsd + uPnlUsd;
  const maintenanceUsd = maintenanceFor(positions);
  const healthFactor = maintenanceUsd > 0 ? equityUsd / maintenanceUsd : Infinity;
  const keeperAction =
    positions.length === 0
      ? "No perp exposure — collateral only"
      : healthFactor < 1
        ? "KEEPER: sell prediction collateral via pm-AMM first, then close worst positions"
        : healthFactor < 1.5
          ? "WARNING: health < 1.5 — keeper arms collateral sale"
          : "Healthy — no keeper action";
  return { equityUsd, maintenanceUsd, healthFactor, uPnlUsd, keeperAction };
}

/** Positions sorted worst-first (lowest uPnL at mark) — keeper close order. */
export function worstFirst(positions: PreviewPosition[], mark: number): PreviewPosition[] {
  return [...positions].sort((a, b) => positionPnl(a, mark) - positionPnl(b, mark));
}
