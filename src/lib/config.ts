/**
 * Seeded OneMargin markets (devnet). PDAs are public addresses, not secrets.
 * Override via NEXT_PUBLIC_DEMO_MARKET_PDA / NEXT_PUBLIC_TRACTION_MARKET_PDA.
 * Defaults are filled in after seeding (see hidden_files proof/traction results
 * in the goal workspace); empty string = not seeded yet.
 */
export const DEMO_MARKET_PDA =
  process.env.NEXT_PUBLIC_DEMO_MARKET_PDA ?? "9dhrT7bD6BsoWmRiYtmPWg7AknEZa3anzkvjsEpSA6Z2";
export const TRACTION_MARKET_PDA =
  process.env.NEXT_PUBLIC_TRACTION_MARKET_PDA ?? "78UFirNHG4yQhoQx9jgeEMAN2LrNet8JWzqmq3ifR2ep";
export const PRIZE_MARKET_PDA =
  process.env.NEXT_PUBLIC_PRIZE_MARKET_PDA ?? "CabfgwzKvsUAjZwu3XdxKVdoz7pKkov88SYEEJv68nEr";
export const SEEDED_MARKET_PDAS: string[] = [TRACTION_MARKET_PDA, DEMO_MARKET_PDA, PRIZE_MARKET_PDA].filter(Boolean);
export const DEMO_MARKET_NAME = process.env.NEXT_PUBLIC_DEMO_MARKET_NAME ?? "Will SOL be above $60 in 1 hour?";
export const TRACTION_MARKET_NAME =
  process.env.NEXT_PUBLIC_TRACTION_MARKET_NAME ?? "Will SOL be above $54 on Dec 8?";
export const PRIZE_MARKET_NAME =
  process.env.NEXT_PUBLIC_PRIZE_MARKET_NAME ?? "Will OneMargin win a prize in this hackathon?";
