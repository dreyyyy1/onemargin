# OneMargin — prediction positions as perp margin

**Solana Perps and Prediction Markets hackathon · devnet-first · $0**

## Problem
Capital is fragmented across Solana trading venues. USDC locked in a pm-AMM YES/NO position cannot margin a Phoenix perp, and perp margin cannot fund a prediction trade. Traders must sell one position to open the other.

**Why I built this:** the problem is real and the solution is useful on both sides. Traders get capital efficiency, a prediction position that can margin a perp instead of sitting idle, and the house earns from the credit it issues, honestly and sustainably. That's why I kept building it: it is an excellent idea for the Solana community, because it turns two separate Solana products, pm-AMM prediction markets and Phoenix perps, into one capital-efficient system where both sides win.

## How it works
1. **Trade** — buy YES/NO on pm-AMM markets (burner wallet, one tap, no wallet install).
2. **Vault lock (Anchor program)** — lock YES/NO outcome tokens (SPL tokens) via the `onemargin_lock` program (`Dx9CMximt4CCZP3y6t2xutbcYeX3sNufQhWZvxwsGJg1`, deployed on devnet). The `lock` instruction moves tokens into a **per-user PDA vault** and records the exact amount in a `LockRecord` PDA (122 bytes, unchanged since v1, so locks made before the upgrade stay withdrawable). While locked, the user holds 0 of those tokens and **cannot sell them**, and **no server key exists** that could move them. Margin credit appears **only after the lock confirms**, computed from the on-chain `LockRecord` at the live AMM price (1 winning token = 1 USDC) minus the **fixed 30% haircut** (protocol parameter, not user-settable) plus the expiry add-on. Opening a perp position writes a **Position account** in the same program: side, leverage, entry SOL price read on-chain from the sponsored Pyth SOL/USD push account, and max loss and max win in dollars, both FIXED at open. The house posts USDC into a **pool PDA** first, and the max win is reserved from it at open, so open fails if the pool cannot cover it. The `release` instruction carries the exact market + mint + amount; the program **refuses release while a position is open** on the lock (`CreditInUse`), above the locked amount (`InsufficientLocked`), or for a non-owner. There is **no instruction that lets the owner mark or clear the in-use flag**: the program sets it on open and clears it only on close or settle.
3. **Perp positions (on-chain, multi-position)** — open multiple perp positions against that credit *without selling the prediction position*. Live SOL mark from Phoenix `GET /v1/candles/SOL?timeframe=1m` (`markClose`). Each position: long/short, 1–20x leverage, margin in $ or % of available credit; notional, entry vs live mark, uPnL ($ and % of margin), and liquidation-price estimates (0.5% maintenance assumption). Margin is shared: available credit = vault credit − Σ open margins, and opening beyond it is blocked. Positions live in on-chain Position accounts (max 10); closing realizes PnL into a running total. A win pays the written dollar amount from the pool. A loss takes the number of locked tokens that matched that dollar loss at the price saved at open, and never takes more than the max loss. After the prediction market ends, anyone can settle. This position is in the OneMargin program, because Phoenix has not accepted the credit, so it is not a Phoenix fill.
4. **Combined health + keeper** — health factor = (margin credit + realized PnL + Σ uPnL) / maintenance margin, where maintenance = Σ(notional × 0.5%) + Σ(margin × 10%) across all open positions. If health drops, the keeper sells prediction collateral via pm-AMM first, then closes positions worst-first. The keeper simulation applies shocks to every open position.
5. **Time-to-expiry haircut** — prediction collateral can gap to $0 at resolution, so the haircut grows as settlement nears: expiry add-on ramps 0% (>24h to expiry) → +30% (final hour) → +50% (at expiry), effective haircut capped at 90% (`src/lib/risk.ts`). Example: base 30% with 30 min left → 70% effective → $50 collateral = $15 credit (vs $35 with >24h left). Credit decays before the gap, forcing the perp smaller or keeper-closed pre-resolution. The Health section simulates this "Scenario B" (resolution loss + losing perp) with the expiry haircut ON vs OFF — simulation only; an on-chain keeper program is roadmap.

Demo line: **$50 YES on SOL $200 → $35 margin credit → $350 SOL long at 10x, prediction position intact.**

## Devnet constants
| | |
|---|---|
| pm-AMM Program ID | `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y` |
| OneMargin lock program ID | `Dx9CMximt4CCZP3y6t2xutbcYeX3sNufQhWZvxwsGJg1` (Anchor, devnet; `lock` / `open_position` / `close_position` / `release` / `init_pool` / `fund_pool` / `withdraw_pool`). Program source: [`programs/onemargin_lock`](programs/onemargin_lock) (refusal rules in `src/lib.rs`; see [`programs/README.md`](programs/README.md)) |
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
- **Demo (1h, rolling):** latest "Will SOL be above $62 in 1 hour?" — PDA `Hp4CRgEicoy5797UahkSBQ5EGrAND4FywzcFWi3RXgzW`, ends 2026-12-06T19:44:53Z (20:44 WAT). 1h markets expire by design — re-seed a fresh one right before posting/recording and update `src/lib/config.ts`. (Demo video was recorded against "Will SOL be above $56 in 1 hour?" PDA `At4Hx4skP9JHsHYEKvUy97ZxhFCJYpEnDkWS4CoNA3yd`; recording trade: buy $5 YES, tx `2KDCZn4YukunzMvoNe9Lda4UzriR8EsZQDyDBKvFQeXTosSZ4jNHhcQSdn5gLpq7T13qC9rHWcDwzyghq9UUbF6B`.)
- **Proof (2026-12-05, PASS):** buy $10 YES → 18.48331 YES vaulted → $10.36 gross → $7.25 margin credit at live Phoenix mark $53.84. Full tx list in the goal workspace `hidden_files/proof-2026-12-05.md`.

## Live traction (public, on-chain)
The site's **Live traction** section (and `GET /api/stats` on Vercel) reads the seeded markets' devnet history directly from Solana RPC: total pm-AMM swap trades, distinct traders, external traders (builder/sponsor/vault/test wallets labeled and excluded), approximate mUSDC volume, and the most recent trades with Solscan links. Volume = |trader mUSDC balance delta| per tx (YES↔NO swaps move no USDC and are excluded from the sum). Nothing is self-reported — judges can verify every number on Solscan. On the static GitHub Pages backup the same stats are read from RPC in the browser (capped at 50 signatures/market).

## Demo steps
1. Pick the pinned traction market (or a fresh 1h demo market).
2. Buy $5 YES. Watch YES price move.
3. Positions panel (tabs under the hero): **Prediction positions** lists your YES/NO holdings per market; **Perp positions** lists open on-chain positions; **Credit vault** — tap **Lock collateral**: the lock program moves your YES/NO into your per-user PDA vault on-chain (Solscan link shown), Sell buttons for that market disable, and margin credit appears only after confirmation, read from the on-chain LockRecord. Opening a position writes a Position account on-chain and marks the lock in use, so the program itself refuses Withdraw until the position is closed or settled.
4. Perp section: open a 10x long on-chain position, then a second position on another lock (e.g. 5x short) — watch shared margin, per-position uPnL vs the live mark, and combined health update. Close one to realize PnL (win paid from the house pool, loss takes only the locked tokens matching that dollar loss at the price saved at open, never more than the max loss).
5. Health section: simulate −10% SOL + resolution loss across all open positions → keeper sequence with expiry haircut ON vs OFF (bad debt without it, survives with it).

## Honest limits
- **Phoenix mainnet will not accept vault credit without a Phoenix integration.** The perp leg is an *on-chain position in the OneMargin lock program* (entry from Pyth, written max win/loss, house pool pays wins), not a filled Phoenix position.
- The vault lock is enforced by the **`onemargin_lock` Anchor program** on devnet (`Dx9CMximt4CCZP3y6t2xutbcYeX3sNufQhWZvxwsGJg1`): per-user PDA vaults, exact mint + amount binding via PDA seeds, release refused while a position is open on the lock, no server key. **The flag hole is closed:** there is no instruction that lets the owner mark or clear the in-use flag, the program sets it on open and clears it only on close/settle, and a position that would still be open when the prediction market ends is rejected at open. **Remaining limits:** the program reads the SOL price from Pyth's sponsored devnet push account, so close/settle depend on that pusher staying fresh (max age 120s for close, generous on the settle path); the house pool is small (funded from the builder wallet, max win $5 per position, open fails if the pool cannot cover it); the program is unaudited devnet code with a single upgrade authority (builder wallet) — audit + multisig/timelocked upgrades are mainnet prerequisites (roadmap #2). Legacy note: the pre-program custodial vault (`EjnDEJnw…`) and `/api/vault-release` remain in the repo for the Dec 5 proof tokens (18.48331 YES) but are no longer used by the UI.
- Liquidation prices are preview estimates (0.5% maintenance assumption), not Phoenix's exact margin engine.
- Devnet only. No mainnet funds, no mainnet keys. Burner keys live in `localStorage` — never use this pattern with real funds.

## How OneMargin makes money

**Today (devnet): no real revenue.** The demo runs on mock USDC, so nothing is collected. One stream is already structural, though: pm-AMM takes a 2% swap fee and gives 50% to the market creator — on every market OneMargin seeds, the creator earns 1% of the USDC leg of every trade. On mainnet that is real money from day one, with no extra code.

**Mainnet revenue streams** (all figures are examples, not promises — none of these are live today):

1. **Margin origination fee** — when credit is issued against locked tokens, take a small cut, e.g. 0.5–1% of the credit. $50 position → $35 credit → ~$0.35 to the house. The user still gets leverage against a prediction position they could not get anywhere else today.
2. **Borrow interest** — credit is effectively a loan against the prediction position, so it carries an interest rate while open (standard margin lending). Part of that interest funds the insurance pool.
3. **Liquidation fee** — when the keeper must sell collateral to protect a position, the house takes a fee on the liquidated amount, as on every perp venue.
4. **Phoenix revenue share** — if Phoenix accepts vault credit (roadmap item 1 — requires a Phoenix agreement, not in place), perp volume routed through OneMargin earns a referral/builder share of Phoenix trading fees. At scale this is the largest stream: OneMargin brings leveraged flow Phoenix cannot collateralize itself.

**How the house's risk is covered.** The 30% haircut means the house lends $35 against $50 of collateral; the expiry haircut ramp shrinks credit toward zero before resolution; the keeper sells the prediction collateral *first*, so losses land on the trader's equity before they can touch the house; and the insurance fund (fed by borrow interest + liquidation fees, roadmap item 11) is the backstop, not the first line of defense.

In short: users get capital efficiency — a prediction position that also margins a perp — and the house earns creator fees + lending spread + liquidation fees + routed perp volume.

## Mainnet roadmap — limitations and fixes

This build is devnet-only. Below is every known limitation of the current demo and exactly how it would be fixed on mainnet. Status column is honest: "Demo today" is what the code in this repo does now; "Mainnet" is the planned mechanism, not a claim that it exists.

| # | Limitation (demo today) | Mainnet fix (how it would be done) |
|---|---|---|
| 1 | **Perp leg is not a Phoenix fill.** Phoenix mainnet does not accept OneMargin vault credit, so positions are on-chain in the lock program (entry from Pyth, written max win/loss, house pool pays wins) rather than filled Phoenix positions. | **Phoenix integration (requires a Phoenix agreement — not in place).** Vault credit would be whitelisted as an accepted margin-collateral type in Phoenix's margin engine, so a vault-issued credit balance can back real Phoenix perp positions. Until that agreement exists, the perp leg stays an on-chain program position, not a Phoenix fill; there is no workaround that does not involve Phoenix. |
| 2 | **Vault custody is an unaudited devnet program.** The demo locks tokens via the `onemargin_lock` Anchor program: per-user PDA vaults, on-chain per-user accounting, exact mint + amount release binding, release refused while a position is open on the lock, no server key (locked tokens cannot be sold; haircut fixed at 30% in code). Positions are on-chain Position accounts with written max win/loss and a house pool that reserves the max win first; the Pyth price comes from the sponsored devnet push account, and the program upgrade authority is a single builder wallet. | **Third-party security audit** of the vault program before any real funds, **multisig + HSM-backed upgrade authority**, **timelocked program upgrades**, and the haircut as a **governed program parameter**. On mainnet the Pyth feed would be the production push/pull feed with redundancy, and the pool would be capitalized to the position book. |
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
