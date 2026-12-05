# OneMargin — prediction positions as perp margin

**Solana Perps and Prediction Markets hackathon · devnet-first · $0**

## Problem
Capital is fragmented across Solana trading venues. USDC locked in a pm-AMM YES/NO position cannot margin a Phoenix perp, and perp margin cannot fund a prediction trade. Traders must sell one position to open the other.

## How it works
1. **Trade** — buy YES/NO on pm-AMM markets (burner wallet, one tap, no wallet install).
2. **Vault** — deposit YES/NO outcome tokens (SPL tokens) into the OneMargin vault. The vault values them at the live AMM price (1 winning token = 1 USDC) minus a **30% haircut** and issues margin credit.
3. **Perp preview (multi-position)** — open multiple Phoenix perp preview positions against that credit *without selling the prediction position*. Live SOL mark from Phoenix `GET /v1/candles/SOL?timeframe=1m` (`markClose`). Each position: long/short, 1–20x leverage, margin in $ or % of available credit; notional, entry vs live mark, uPnL ($ and % of margin), and liquidation-price estimates (0.5% maintenance assumption). Margin is shared: available credit = vault credit − Σ open margins, and opening beyond it is blocked. Positions persist per burner wallet in `localStorage` (max 10); closing realizes PnL into a running total. All positions are unsigned previews.
4. **Combined health + keeper** — health factor = (margin credit + realized PnL + Σ uPnL) / maintenance margin, where maintenance = Σ(notional × 0.5%) + Σ(margin × 10%) across all open positions. If health drops, the keeper sells prediction collateral via pm-AMM first, then closes positions worst-first. The keeper simulation applies shocks to every open position.
5. **Time-to-expiry haircut** — prediction collateral can gap to $0 at resolution, so the haircut grows as settlement nears: expiry add-on ramps 0% (>24h to expiry) → +30% (final hour) → +50% (at expiry), effective haircut capped at 90% (`src/lib/risk.ts`). Example: base 30% with 30 min left → 70% effective → $50 collateral = $15 credit (vs $35 with >24h left). Credit decays before the gap, forcing the perp smaller or keeper-closed pre-resolution. The Health section simulates this "Scenario B" (resolution loss + losing perp) with the expiry haircut ON vs OFF — simulation only; an on-chain keeper program is roadmap.

Demo line: **$50 YES on SOL $200 → $35 margin credit → $350 SOL long at 10x, prediction position intact.**

## Devnet constants
| | |
|---|---|
| Program ID | `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y` |
| Collateral (mUSDC, 6dp) | `3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ` |
| RPC | `https://api.devnet.solana.com` |
| Faucet | `POST https://pm-amm-devnet.vercel.app/api/faucet {"wallet":"<pubkey>"}` → 1,000 mUSDC |
| Phoenix REST | `https://perp-api.phoenix.trade` (candles + funding overview) |

## Run
```bash
npm install
npm run dev   # http://localhost:3000
```
Judges: open the deployed URL — a burner wallet is created and funded automatically. No wallet install, no devnet setup.

## Live demo
- **Vercel (primary):** https://onemargin.vercel.app — production deploy from `main`, `/api/phoenix` live mark + `/api/sponsor` devnet SOL fee top-up for burner wallets.
- **GitHub Pages (backup):** https://dreyyyy1.github.io/onemargin/ — static export on the `gh-pages` branch (Phoenix mark via direct CORS fetch).
- **Demo video:** recorded 2026-12-05 (95s, 720p, narrated + captioned) — upload link TBD (added to the hackathon submission).

## Seeded markets (devnet, builder-seeded 2026-12-05)
- **Traction:** "Will SOL be above $54 on Dec 8?" — PDA `78UFirNHG4yQhoQx9jgeEMAN2LrNet8JWzqmq3ifR2ep`, ends 2026-12-08T21:00:00Z (22:00 WAT), 50 mUSDC seed. Pinned first in the app (`src/lib/config.ts`).
- **Demo (1h):** "Will SOL be above $56 in 1 hour?" — PDA `At4Hx4skP9JHsHYEKvUy97ZxhFCJYpEnDkWS4CoNA3yd`, seeded 2026-12-05 at Phoenix mark $56.05, ends 2026-12-05T20:32:44Z. Demo video recorded against it (recording trade: buy $5 YES, tx `2KDCZn4YukunzMvoNe9Lda4UzriR8EsZQDyDBKvFQeXTosSZ4jNHhcQSdn5gLpq7T13qC9rHWcDwzyghq9UUbF6B`).
- **Proof (2026-12-05, PASS):** buy $10 YES → 18.48331 YES vaulted → $10.36 gross → $7.25 margin credit at live Phoenix mark $53.84. Full tx list in the goal workspace `hidden_files/proof-2026-12-05.md`.

## Live traction (public, on-chain)
The site's **Live traction** section (and `GET /api/stats` on Vercel) reads the seeded markets' devnet history directly from Solana RPC: total pm-AMM swap trades, distinct traders, external traders (builder/sponsor/vault/test wallets labeled and excluded), approximate mUSDC volume, and the most recent trades with Solscan links. Volume = |trader mUSDC balance delta| per tx (YES↔NO swaps move no USDC and are excluded from the sum). Nothing is self-reported — judges can verify every number on Solscan. On the static GitHub Pages backup the same stats are read from RPC in the browser (capped at 50 signatures/market).

## Demo steps
1. Pick the pinned traction market (or a fresh 1h demo market).
2. Buy $5 YES. Watch YES price move.
3. Positions panel (tabs under the hero): **Prediction positions** lists your YES/NO holdings per market; **Perp positions** lists open previews; **Credit vault** values your YES tokens live → margin credit appears.
4. Perp section: open a 10x long preview, then a second position (e.g. 5x short) — watch shared margin, per-position uPnL vs the live mark, and combined health update. Close one to realize PnL.
5. Health section: simulate −10% SOL + resolution loss across all open positions → keeper sequence with expiry haircut ON vs OFF (bad debt without it, survives with it).

## Honest limits
- **Phoenix mainnet will not accept vault credit without a Phoenix integration.** The perp leg is an *unsigned preview*, not a filled mainnet position.
- The demo vault values tokens in the user's burner wallet; the production design is a dedicated SPL vault account with a keeper program. The proof script (`hidden_files/proof.cjs` in the goal workspace) verifies YES tokens are standard SPL tokens transferable to a vault wallet.
- Liquidation prices are preview estimates (0.5% maintenance assumption), not Phoenix's exact margin engine.
- Devnet only. No mainnet funds, no mainnet keys. Burner keys live in `localStorage` — never use this pattern with real funds.

## Difference vs closest rival
SolEdge (delta-hedge desk) *hedges* a perp with a prediction position. OneMargin *collateralizes* the perp with the prediction position — a new input (outcome tokens as margin) at a new moment (opening a perp without unwinding a prediction trade). Competitor check 2026-12-05: 0 GitHub repos for "cross margin prediction market perp collateral solana" / "unified margin pm-amm perp" (GitHub + web + X indexed posts; private submissions unseen).

## Stack
Next.js + `@pm-amm/sdk` (helpers `quoteSwap`/`minOutput`/`marketState` for exact quotes) + `@solana/spl-token` + Phoenix REST. Polling ≥15s, batched market reads per pm-AMM hackathon kit guidance.
