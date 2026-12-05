# OneMargin — demo video script (90–120 seconds)

Record only against a **fresh 1h demo market** (re-seed right before recording; 1h markets expire fast).
Current seeded demo at time of writing: "Will SOL be above $54 in 1 hour?" PDA `6mp3ZFTpQuZtU5635kR5bxCYZA6YDDcUn5Uxzmdob984`, ends 2026-12-05T14:32:42Z — if expired, re-seed (see README / goal workspace `hidden_files/seed-demo.cjs`) and update `src/lib/config.ts` before recording.
Traction market (runs to deadline): "Will SOL be above $54 on Dec 8?" PDA `78UFirNHG4yQhoQx9jgeEMAN2LrNet8JWzqmq3ifR2ep`, ends 2026-12-08T21:00:09Z.
Repo: https://github.com/dreyyyy1/onemargin · Live demo: https://dreyyyy1.github.io/onemargin/ (GitHub Pages, after Pages enable) · Vercel temporary (expires ~51 min from 2026-12-05 deploy): https://express-nebula-knxqszj.tmp.now

## Shot list / voiceover

1. **(0:00) Problem — app home on screen**
   "Your USDC in a prediction position can't margin a perp. OneMargin fixes that."
   Show: OneMargin header, Markets section with pinned traction market.

2. **(0:15) Burner wallet — no install**
   "No wallet install. A burner wallet is created and funded automatically with devnet mUSDC — one tap for judges."
   Show: burner status ready, mUSDC balance. (Devnet only, $0.)

3. **(0:30) Buy YES — pm-AMM trade**
   "Buy five dollars of YES on the seeded market. The YES price moves on the pm-AMM curve."
   Show: Buy $5 YES on demo market, YES price before/after, YES balance appears.

4. **(0:50) Vault — margin credit appears**
   "The vault values those YES tokens at the live AMM price, minus a thirty percent haircut. Margin credit appears — without selling the prediction position."
   Show: Vault section valuation (tokens × price → gross → credit). Reference verified proof math: $50 → 118.21 YES at 20% → $16.55 credit; use the actual demo amount traded on screen.

5. **(1:10) Perp preview — honest limit said out loud**
   "Open a Phoenix perp preview against that credit at the live Phoenix SOL mark. Honest limit: this is an unsigned preview — Phoenix mainnet needs an integration to accept vault credit, the same pattern STRIKE uses."
   Show: Perp section, 10x notional + liquidation estimates, Phoenix mark value.

6. **(1:30) Health — keeper crash sim**
   "One combined health factor. Simulate minus ten percent SOL: the keeper sells prediction collateral first, then reduces the perp."
   Show: Health section −10% simulation, keeper action text.

7. **(1:45) Close**
   "Prediction positions as perp margin — live on devnet, try it."
   Show: demo URL + repo link on screen. End card with both links.

## Recording checklist
- [ ] Fresh 1h demo market seeded <30 min before recording; config PDA matches
- [ ] App build passes; Phoenix mark renders (not error state)
- [ ] Burner funded; $5 YES buy works end-to-end once before recording
- [ ] Say the unsigned-preview limit in shot 5 (do not skip)
- [ ] No mainnet keys/funds anywhere on screen; devnet only
- [ ] Export 720p+; upload; add video link to hackathon submission before Tue 2026-12-08 22:00 WAT
