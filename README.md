# OneMargin — prediction positions as perp margin

**Solana Perps and Prediction Markets hackathon · devnet-first · $0**

## Problem
Capital is fragmented across Solana trading venues. USDC locked in a pm-AMM YES/NO position cannot margin a Phoenix perp, and perp margin cannot fund a prediction trade. Traders must sell one position to open the other.

## How it works
1. **Trade** — buy YES/NO on pm-AMM markets (burner wallet, one tap, no wallet install).
2. **Vault** — deposit YES/NO outcome tokens (SPL tokens) into the OneMargin vault. The vault values them at the live AMM price (1 winning token = 1 USDC) minus a **30% haircut** and issues margin credit.
3. **Perp preview** — open a Phoenix perp against that credit *without selling the prediction position*. Live SOL mark from Phoenix `GET /v1/candles/SOL?timeframe=1m` (`markClose`), with notional at 5x/10x/20x and liquidation-price estimates.
4. **Combined health + keeper** — health factor = (margin credit + perp uPnL) / maintenance margin. If health drops, the keeper sells prediction collateral via pm-AMM first, then reduces the perp.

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
- **GitHub Pages (durable):** https://dreyyyy1.github.io/onemargin/ — static export via `.github/workflows/deploy-pages.yml` (Phoenix mark via direct CORS fetch; `access-control-allow-origin: *` verified 2026-12-05). Requires Pages enabled with "GitHub Actions" source in repo settings.
- **Vercel (server build, /api/phoenix proxy):** temporary deployment https://express-nebula-knxqszj.tmp.now verified 2026-12-05 (homepage + `/api/phoenix` mark $54.47) — temporary deployments expire (~51 min); claim via the Vercel claim link to keep live, or redeploy with `vercel deploy --prod` after login.

## Seeded markets (devnet, builder-seeded 2026-12-05)
- **Traction:** "Will SOL be above $54 on Dec 8?" — PDA `78UFirNHG4yQhoQx9jgeEMAN2LrNet8JWzqmq3ifR2ep`, ends 2026-12-08T21:00:00Z (22:00 WAT), 50 mUSDC seed. Pinned first in the app (`src/lib/config.ts`).
- **Demo (1h):** "Will SOL be above $54 in 1 hour?" — PDA `6mp3ZFTpQuZtU5635kR5bxCYZA6YDDcUn5Uxzmdob984`, seeded 2026-12-05 at Phoenix mark $54.17, expires 2026-12-05T14:32:42Z. Previous demo PDA `8wwRBx1MxnVf5YneX3TGJ8gk9Ha8z2e7iXNbzGjDJ1ye` expired 2026-12-05T14:15:58Z. Re-seed a fresh 1h market right before recording the demo video (see `DEMO.md`).
- **Proof (2026-12-05, PASS):** buy $10 YES → 18.48331 YES vaulted → $10.36 gross → $7.25 margin credit at live Phoenix mark $53.84. Full tx list in the goal workspace `hidden_files/proof-2026-12-05.md`.

## Demo steps
1. Pick the pinned traction market (or a fresh 1h demo market).
2. Buy $5 YES. Watch YES price move.
3. Vault section values your YES tokens live → margin credit appears.
4. Perp section: choose 10x → notional + liquidation prices at live Phoenix mark.
5. Health section: simulate −10% SOL → keeper sells prediction collateral first.

## Honest limits
- **Phoenix mainnet will not accept vault credit without a Phoenix integration.** The perp leg is an *unsigned preview* (same pattern STRIKE uses for Phoenix Flight previews), not a filled mainnet position.
- The demo vault values tokens in the user's burner wallet; the production design is a dedicated SPL vault account with a keeper program. The proof script (`hidden_files/proof.cjs` in the goal workspace) verifies YES tokens are standard SPL tokens transferable to a vault wallet.
- Liquidation prices are preview estimates (0.5% maintenance assumption), not Phoenix's exact margin engine.
- Devnet only. No mainnet funds, no mainnet keys. Burner keys live in `localStorage` — never use this pattern with real funds.

## Difference vs closest rival
SolEdge (delta-hedge desk) *hedges* a perp with a prediction position. OneMargin *collateralizes* the perp with the prediction position — a new input (outcome tokens as margin) at a new moment (opening a perp without unwinding a prediction trade). Competitor check 2026-12-05: 0 GitHub repos for "cross margin prediction market perp collateral solana" / "unified margin pm-amm perp" (GitHub + web + X indexed posts; private submissions unseen).

## Stack
Next.js + `@pm-amm/sdk` (helpers `quoteSwap`/`minOutput`/`marketState` for exact quotes) + `@solana/spl-token` + Phoenix REST. Polling ≥15s, batched market reads per pm-AMM hackathon kit guidance.
