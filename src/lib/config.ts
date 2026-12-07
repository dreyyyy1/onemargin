/**
 * Seeded OneMargin markets (devnet). PDAs are public addresses, not secrets.
 * Override via NEXT_PUBLIC_DEMO_MARKET_PDA / NEXT_PUBLIC_TRACTION_MARKET_PDA.
 * Defaults are filled in after seeding (see hidden_files proof/traction results
 * in the goal workspace); empty string = not seeded yet.
 */
export const DEMO_MARKET_PDA =
  process.env.NEXT_PUBLIC_DEMO_MARKET_PDA ?? "Acp7LXcq8bPSxfMp8YQ1sdHNGrztcN963Sw2Yvy1cDaa";
export const TRACTION_MARKET_PDA =
  process.env.NEXT_PUBLIC_TRACTION_MARKET_PDA ?? "78UFirNHG4yQhoQx9jgeEMAN2LrNet8JWzqmq3ifR2ep";
export const PRIZE_MARKET_PDA =
  process.env.NEXT_PUBLIC_PRIZE_MARKET_PDA ?? "CabfgwzKvsUAjZwu3XdxKVdoz7pKkov88SYEEJv68nEr";
export const MONTHLY_55_MARKET_PDA =
  process.env.NEXT_PUBLIC_MONTHLY_55_MARKET_PDA ?? "EPqMfwfRB5RfcaWVGpXNmBtQBiqbMxuuEw8ELQPvCfBU";
export const MONTHLY_70_MARKET_PDA =
  process.env.NEXT_PUBLIC_MONTHLY_70_MARKET_PDA ?? "DUTS8fxSbkALo6pYHuTyfzkkFJvEtg1zRdQGTN9f316K";
export const SEEDED_MARKET_PDAS: string[] = [TRACTION_MARKET_PDA, DEMO_MARKET_PDA, MONTHLY_55_MARKET_PDA, MONTHLY_70_MARKET_PDA, PRIZE_MARKET_PDA].filter(Boolean);
export const DEMO_MARKET_NAME = process.env.NEXT_PUBLIC_DEMO_MARKET_NAME ?? "Will SOL be above $62 on Jan 7?";
export const TRACTION_MARKET_NAME =
  process.env.NEXT_PUBLIC_TRACTION_MARKET_NAME ?? "Will SOL be above $54 on Dec 8?";
export const PRIZE_MARKET_NAME =
  process.env.NEXT_PUBLIC_PRIZE_MARKET_NAME ?? "Will OneMargin win a prize in this hackathon?";
export const MONTHLY_55_MARKET_NAME =
  process.env.NEXT_PUBLIC_MONTHLY_55_MARKET_NAME ?? "Will SOL be above $55 on Jan 7?";
export const MONTHLY_70_MARKET_NAME =
  process.env.NEXT_PUBLIC_MONTHLY_70_MARKET_NAME ?? "Will SOL be above $70 on Jan 7?";
