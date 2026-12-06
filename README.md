# OneMargin — prediction positions as perp margin

**Solana Perps and Prediction Markets hackathon · devnet-first · $0**

## Problem
Capital is fragmented across Solana trading venues. USDC locked in a pm-AMM YES/NO position cannot margin a Phoenix perp, and perp margin cannot fund a prediction trade. Traders must sell one position to open the other.

## How it works
1. **Trade** — buy YES/NO on pm-AMM markets (burner wallet, one tap, no wallet install).
2. **Vault lock** — lock YES/NO outcome tokens (SPL tokens) into the OneMargin vault account with a real on-chain transfer. While locked, the user holds 0 of those tokens and **cannot sell them**. Margin credit appears **only after the transfer confirms**, valued at the live AMM price (1 winning token = 1 USDC) minus the **fixed 30% haircut** (protocol parameter, not user-settable) plus the expiry add-on. Withdrawal is a signed release, blocked while perp positions are open.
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
- **Demo video:** v3, 120.6s, 720p, narrated + burned captions (85s v2 demo + ~36s mainnet-switch outro naming all six fixes, no competitor names) — upload link TBD (added to the hackathon submission).

## Seeded markets (devnet, builder-seeded)
- **Traction:** "Will SOL be above $54 on Dec 8?" — PDA `78UFirNHG4yQhoQx9jgeEMAN2LrNet8JWzqmq3ifR2ep`, ends 2026-12-08T21:00:00Z (22:00 WAT), 50 mUSDC seed. Pinned first in the app (`src/lib/config.ts`).
- **Prize:** "Will OneMargin win a prize in this hackathon?" — PDA `CabfgwzKvsUAjZwu3XdxKVdoz7pKkov88SYEEJv68nEr`, ends 2026-12-15T21:00:00Z (judging end). Seeded 2026-12-06; third-party prize markets are filtered from the app list.
- **Demo (1h, rolling):** latest "Will SOL be above $60 in 1 hour?" — PDA `9dhrT7bD6BsoWmRiYtmPWg7AknEZa3anzkvjsEpSA6Z2`, ended 2026-12-06T11:55:43Z. 1h markets expire by design — re-seed a fresh one right before posting/recording and update `src/lib/config.ts`. (Demo video was recorded against "Will SOL be above $56 in 1 hour?" PDA `At4Hx4skP9JHsHYEKvUy97ZxhFCJYpEnDkWS4CoNA3yd`; recording trade: buy $5 YES, tx `2KDCZn4YukunzMvoNe9Lda4UzriR8EsZQDyDBKvFQeXTosSZ4jNHhcQSdn5gLpq7T13qC9rHWcDwzyghq9UUbF6B`.)
- **Proof (2026-12-05, PASS):** buy $10 YES → 18.48331 YES vaulted → $10.36 gross → $7.25 margin credit at live Phoenix mark $53.84. Full tx list in the goal workspace `hidden_files/proof-2026-12-05.md`.

## Live traction (public, on-chain)
The site's **Live traction** section (and `GET /api/stats` on Vercel) reads the seeded markets' devnet history directly from Solana RPC: total pm-AMM swap trades, distinct traders, external traders (builder/sponsor/vault/test wallets labeled and excluded), approximate mUSDC volume, and the most recent trades with Solscan links. Volume = |trader mUSDC balance delta| per tx (YES↔NO swaps move no USDC and are excluded from the sum). Nothing is self-reported — judges can verify every number on Solscan. On the static GitHub Pages backup the same stats are read from RPC in the browser (capped at 50 signatures/market).

## Demo steps
1. Pick the pinned traction market (or a fresh 1h demo market).
2. Buy $5 YES. Watch YES price move.
3. Positions panel (tabs under the hero): **Prediction positions** lists your YES/NO holdings per market; **Perp positions** lists open previews; **Credit vault** — tap **Lock collateral**: your YES/NO move to the vault account on-chain (Solscan link shown), Sell buttons for that market disable, and margin credit appears only after confirmation.
4. Perp section: open a 10x long preview, then a second position (e.g. 5x short) — watch shared margin, per-position uPnL vs the live mark, and combined health update. Close one to realize PnL.
5. Health section: simulate −10% SOL + resolution loss across all open positions → keeper sequence with expiry haircut ON vs OFF (bad debt without it, survives with it).

## Honest limits
- **Phoenix mainnet will not accept vault credit without a Phoenix integration.** The perp leg is an *unsigned preview*, not a filled mainnet position.
- The vault lock is a real SPL transfer to a **custodial devnet vault account** (single keypair, server-signed release after a signed attestation that positions are closed). Locked tokens cannot be sold. Release is **chain-verified**: the signed message binds wallet + market + exact mints + exact raw amounts + nonce, the server only releases a market's own YES/NO mints, and it re-derives locked amounts from the lock transactions on-chain (paying at most verified-locked minus already-released) — it never trusts amounts from the request alone. Positions are off-chain previews, so "no release while credit is in use" is enforced by the UI + signed attestation, not yet by a program. The production design is a **per-user PDA vault in an Anchor program** where the release instruction carries the exact mint + amount, the program refuses anything else and refuses release while credit is in use, and no server key exists — no custom program is deployed in this demo.
- Liquidation prices are preview estimates (0.5% maintenance assumption), not Phoenix's exact margin engine.
- Devnet only. No mainnet funds, no mainnet keys. Burner keys live in `localStorage` — never use this pattern with real funds.

## Mainnet roadmap — limitations and fixes

This build is devnet-only. Below is every known limitation of the current demo and exactly how it would be fixed on mainnet. Status column is honest: "Demo today" is what the code in this repo does now; "Mainnet" is the planned mechanism, not a claim that it exists.

| # | Limitation (demo today) | Mainnet fix (how it would be done) |
|---|---|---|
| 1 | **Perp leg is an unsigned preview.** Phoenix mainnet does not accept OneMargin vault credit, so positions are simulated against the live Phoenix mark. | **Phoenix integration (requires a Phoenix agreement — not in place).** Vault credit would be whitelisted as an accepted margin-collateral type in Phoenix's margin engine, so a vault-issued credit balance can back real Phoenix perp positions. Until that agreement exists, the perp leg stays a preview; there is no workaround that does not involve Phoenix. |
| 2 | **Vault custody is a single custodial key.** The demo locks tokens with a real SPL transfer to one custodial vault account (locked tokens cannot be sold; haircut fixed at 30% in code). Release is server-signed but chain-verified: the signed message binds exact mint + amount, only the market's own outcome mints are releasable, and the server pays at most the amounts it re-derives from the lock transactions on-chain (net of prior releases). "No release while credit is in use" is enforced by the UI + signed attestation because positions are off-chain previews. | **On-chain vault program (Anchor)** with **per-user PDA vaults** and on-chain per-user accounting, **multisig + HSM-backed admin keys**, **timelocked program upgrades**, and a **third-party security audit** before any real funds. No single hot key can move user collateral, and the haircut becomes a governed program parameter. |
| 3 | **Keeper is a browser simulation.** The Health section simulates the liquidation sequence; nothing executes on-chain. | **Permissionless keeper network.** Anyone can run the open-source keeper bot; it is paid a liquidation fee from the liquidated account. Rules stay exactly as simulated in `src/lib/risk.ts`: at health < 1.5 the keeper sells prediction collateral via pm-AMM first; at health < 1.1 it closes perp positions worst-first. Keeper actions are ordinary signed transactions against the vault program + Phoenix, so no privileged operator is required. |
| 4 | **Collateral valued at AMM spot price — manipulable on thin markets.** A pumped YES price would inflate margin credit. | **TWAP pricing** (time-weighted average of the AMM price over a window, not spot), **depth-aware haircuts** (haircut scales up as pool depth falls / slippage rises), **per-market credit caps** (total credit against a market capped at a fixed % of that pool's liquidity), and a **minimum-liquidity threshold** — markets below it are not eligible as collateral at all. |
| 5 | **Binary gap at resolution.** Prediction tokens settle to $1 or $0; collateral can gap to zero while a perp is open. | Already mitigated in the demo by the **time-to-expiry haircut** (base 30% + add-on ramping to a 90% effective cap, `src/lib/risk.ts`). On mainnet, additionally: a **forced auto-close / auto-top-up window before resolution** — in the final minutes credit goes to **0**, so any perp still open must be closed by the keeper or topped up with USDC before settlement. |
| 6 | **Wrong-way / correlation risk.** A SOL prediction position and a SOL perp long can lose together. | **Correlation-aware haircuts:** same-asset prediction + perp combinations get an extra haircut on top of base + expiry; **per-asset portfolio caps** limit total credit backed by one underlying. |
| 7 | **Liquidation math is approximate.** 0.5% maintenance-margin assumption; funding payments are not modeled. | Use **Phoenix's actual maintenance margin and live funding rate** in the health factor, recomputed every funding interval, so liquidation prices and health match Phoenix's own engine instead of an estimate. |
| 8 | **Market resolution is manual** (market creator resolves). | **Oracle resolution (Pyth)** for price markets — settlement reads the oracle price at expiry, no creator discretion. For event markets: **bonded creator + dispute window** — creator posts a bond, resolution can be challenged within a window, bond is slashed on a successful dispute. |
| 9 | **Burner wallets with keys in `localStorage`; sponsor wallet pays devnet fees.** Fine for a $0 devnet demo, unsafe for real funds. | **Real wallet signing** (Solflare / Phantom / embedded wallets). Users hold their own keys and fund their own transaction fees. The sponsor-SOL top-up model is dropped entirely on mainnet. |
| 10 | **Public RPC rate limits** (public devnet RPC throttles bursts; stats polling can be delayed). | **Dedicated RPC** (e.g. Helius / OrbitFlare paid tiers) plus **websocket subscriptions** for health-factor and price monitoring instead of polling, so keeper and UI see state changes immediately. |
| 11 | **Residual bad debt** if liquidation cannot close a perp before equity goes negative (e.g. gap + fast perp move together). | **Insurance fund** seeded from a fixed % of protocol fees to absorb residual shortfalls, with **auto-deleveraging (ADL)** — Phoenix-native — as the last resort. Haircuts + caps (items 4–6) are sized so the fund is a backstop, not the first line of defense. |
| 12 | **Regulation.** Leveraged perps + prediction markets are regulated differently per jurisdiction. | **Per-jurisdiction legal review** before launch in any market, with **geo-controls where required**. This is a business/legal workstream, not something code fixes. |
| 13 | **Liquidity ceiling.** Credit is only as deep as pm-AMM pools; position sizes are capped by shallow markets today. | **Commitment vaults** to crowd-seed deeper markets (target met → market launches, committers become LPs; not met → refunded 1:1). Per-market credit caps (item 4) scale automatically as depth grows. |

### Mainnet launch sequence
1. **Devnet** (current) — prove valuation, haircuts, health factor, keeper rules.
2. **Audit** — vault program + keeper reviewed before real funds.
3. **Phoenix integration** — vault credit accepted as margin collateral (requires Phoenix agreement; see item 1).
4. **Capped pilot** — small per-market caps, low leverage limits, few eligible markets, insurance fund seeded.
5. **Raise caps gradually** as depth, keeper coverage, and incident history justify it.

### What does NOT change on mainnet
- The **time-to-expiry haircut** (credit decays to zero before resolution).
- The **combined health factor** across prediction collateral + all perp positions.
- The **keeper rule: sell prediction collateral first**, then close perps worst-first.

## Difference vs closest rival
SolEdge (delta-hedge desk) *hedges* a perp with a prediction position. OneMargin *collateralizes* the perp with the prediction position — a new input (outcome tokens as margin) at a new moment (opening a perp without unwinding a prediction trade). Competitor check 2026-12-05: 0 GitHub repos for "cross margin prediction market perp collateral solana" / "unified margin pm-amm perp" (GitHub + web + X indexed posts; private submissions unseen).

## Stack
Next.js + `@pm-amm/sdk` (helpers `quoteSwap`/`minOutput`/`marketState` for exact quotes) + `@solana/spl-token` + Phoenix REST. Polling ≥15s, batched market reads per pm-AMM hackathon kit guidance.
