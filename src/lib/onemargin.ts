/**
 * OneMargin core math: value pm-AMM outcome tokens as perp margin.
 * 1 winning outcome token settles for 1 USDC, so the live AMM price
 * (YES price in [0,1]) is the USDC value per token.
 */
export const HAIRCUT = 0.3; // 30% haircut on prediction collateral
export const MAINTENANCE_RATE = 0.005; // 0.5% maintenance margin (preview assumption)

export interface CollateralValuation {
  tokens: number;
  price: number; // USDC per token (AMM YES price; NO = 1 - YES)
  grossUsd: number;
  creditUsd: number;
}

export function valueCollateral(tokens: number, price: number): CollateralValuation {
  const grossUsd = tokens * price;
  return { tokens, price, grossUsd, creditUsd: grossUsd * (1 - HAIRCUT) };
}

export interface PerpPreview {
  leverage: number;
  notionalUsd: number;
  sizeSol: number;
  liqLong: number;
  liqShort: number;
}

export function perpPreview(creditUsd: number, mark: number, leverage: number): PerpPreview {
  const notionalUsd = creditUsd * leverage;
  return {
    leverage,
    notionalUsd,
    sizeSol: mark > 0 ? notionalUsd / mark : 0,
    liqLong: mark * (1 - 1 / leverage + MAINTENANCE_RATE),
    liqShort: mark * (1 + 1 / leverage - MAINTENANCE_RATE),
  };
}

export interface HealthSim {
  movePct: number;
  markAfter: number;
  uPnlUsd: number;
  healthFactor: number;
  keeperAction: string;
}

/** Combined health = (margin credit + perp uPnL) / maintenance margin. */
export function simulateHealth(
  creditUsd: number,
  mark: number,
  leverage: number,
  movePct: number,
  side: "long" | "short" = "long",
): HealthSim {
  const notional = creditUsd * leverage;
  const dir = side === "long" ? 1 : -1;
  const uPnlUsd = notional * (movePct / 100) * dir;
  const maintenance = notional * MAINTENANCE_RATE + notional / leverage * 0.1;
  const healthFactor = maintenance > 0 ? (creditUsd + uPnlUsd) / maintenance : 0;
  const keeperAction =
    healthFactor < 1
      ? "KEEPER: sell prediction collateral via pm-AMM first, then reduce perp"
      : healthFactor < 1.5
        ? "WARNING: health < 1.5 — keeper arms collateral sale"
        : "Healthy — no keeper action";
  return { movePct, markAfter: mark * (1 + movePct / 100), uPnlUsd, healthFactor, keeperAction };
}

export function fmt(n: number, dp = 2): string {
  return n.toLocaleString("en-US", { minimumFractionDigits: dp, maximumFractionDigits: dp });
}
