# OneMargin — demo video script (v5: 160.3 seconds, spliced 2026-12-07 from approved v4)

> **Deployed loss rule is v2.1 (live 2026-12-07, upgrade tx `HeBKvJSg1rxnpxGpeQX4Gb7aCFxjGNrU76r13hmEQ5fLBZdPLSgD2ukS7WQnzTfTE3bAgYv9uSW5pKFmhpy3BQx`, slot 530601399):** a loss takes the number of locked tokens that matched that dollar loss at the price saved at open, capped at the max loss. The v6 and v9 narrations below state the earlier rule (past the loss line, locked tokens go to the pool); they describe what those videos say, not the current program. v10 re-records the close beat with the v2.1 rule.

**v5 = v4 + one new segment spliced in after shot 4 (credit):** an 18.6s haircut-definition segment (00:54–01:13) over a held Credit vault frame — "A haircut is a safety discount: fifty dollars of collateral becomes thirty-five dollars of credit, seventy percent of its value. The fifteen dollars is the house's buffer if the prediction price falls. Near expiry the haircut grows to ninety percent, so credit shrinks before the position can gap to zero." Same voice/speed (100) as v4, captions burned, all later segments shifted +18.6s. **v5 needs the user's exact-video approval before upload.** v4 backed up at `hidden_files/onemargin-demo-v4.mp4`; v5 assets in `~/recorder-work/out/v5/` (captions-v5.srt, n-haircut.mp3/wav, still-vault.jpg).

Record only against a **fresh 1h demo market** (re-seed right before recording; 1h markets expire fast).
Latest seeded demo: "Will SOL be above $62 in 1 hour?" PDA `4MTvVgweYL7HNxcCPXrVGt6e2bpCHw6fPHexqQpZ4qwM`, ends 2026-12-06T21:01:18Z (22:01 WAT) — if expired, re-seed (see README / goal workspace `hidden_files/seed-demo.cjs`) and update `src/lib/config.ts` before recording.
Lock program: `Dx9CMximt4CCZP3y6t2xutbcYeX3sNufQhWZvxwsGJg1` (Anchor, devnet) — v4 shows the program lock flow (shot 4 below). v4 recording txs (devnet): buy `2tNP4QaNye3w9sFTcFpbARvP9DJQNNbzo8PQY4rmpuY1gyhwtqTBXdYxCBLxfkHf3Xd3NWTrGoBZSuhYSRgFUE6N`, lock `2ijKYxmLpqJq3iuywMqikwQpGPnczdumH23775cKGG9PSq296bete7867Tp4NdqtPk8GVLzWozd4ETQhaKx1ETJd`, release `9x7CEpRaRdx2huY4Hv9Eoig6VncPk19pf5Xu8Vo3WyaCSjD5eJLE1q5Hkw2WNnPEjQBUiVutVJbUrKXrs7dfS84`.

## v6 note — program v2 flow (re-record, separate step, user uploads)

The v5 video shows the v1 flow (lock → preview positions, with the app setting a
credit flag). The program has since been upgraded to v2 (deploy tx
`5A2Cnpvxntr7noBiEwQG7f1FLCNDB96AKNxjb98TD6apzaD3a53eA86cDSTKJ74nKdMUboJ2Q8hwmskbdG6fCnyL`,
2026-12-07), and the v6 re-record should show the new flow instead:

1. Buy YES/NO, lock into the program vault (same as v5 shot 4).
2. Open a perp position: the program writes a Position account on-chain,
   reads the entry SOL price from Pyth, fixes max win ($5) and max loss at
   open, and reserves the max win from the house pool first. Show the
   position row (side, leverage, entry, max win, max loss) and the pool
   balance/reserved line in the Credit vault tab.
3. Close: a win pays the written amount from the pool, a loss sends locked
   tokens to the pool. Show the close transaction and the payout (or the
   tokens moving to the pool).
4. Withdraw is refused while the position is open, then works after close.
   Say in one sentence that the perp is a preview, because the position is
   not on Phoenix yet. Do not name any other project.

v6 is a separate step after the v2 ship is verified live; the user re-uploads
it themselves. v5 stays the submitted video until v6 is approved.
Traction market (runs to deadline): "Will SOL be above $54 on Dec 8?" PDA `78UFirNHG4yQhoQx9jgeEMAN2LrNet8JWzqmq3ifR2ep`, ends 2026-12-08T21:00:09Z.
Prize market: "Will OneMargin win a prize in this hackathon?" PDA `CabfgwzKvsUAjZwu3XdxKVdoz7pKkov88SYEEJv68nEr`, ends 2026-12-15T21:00:00Z.
Repo: https://github.com/dreyyyy1/onemargin · Live demo: https://onemargin.vercel.app (Vercel, primary) · Backup: https://dreyyyy1.github.io/onemargin/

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

4. **(0:50) Vault lock — margin credit appears**
   "Locking calls the OneMargin lock program: those YES tokens move into your per-user PDA vault on-chain — they cannot be sold while locked, and no server key can move them. The vault values them at the live AMM price, minus a fixed thirty percent haircut, and margin credit appears only after the lock confirms — without selling the prediction position."
   Show: tap **Lock collateral** → lock tx Solscan link (program `Dx9CMximt…`) → Sell buttons disable → Vault section valuation (locked tokens × price → gross → credit). Reference verified proof math: $50 → 118.21 YES at 20% → $16.55 credit; use the actual demo amount traded on screen.
   Withdraw (if shown): opening a preview position flags credit as in use on-chain, so the **program itself refuses release** until all positions close; release carries the exact mint + amount from the on-chain LockRecord. Honest scope: the credit-in-use flag is set by the app because preview positions are off-chain — the program guarantees no release while the flag is set, but cannot observe off-chain positions directly (README honest limits).

   **v5 insertion (00:54–01:13, after shot 4, before shot 5):** haircut definition over the held Credit vault frame (see header). All shots below shift +18.6s in v5.

5. **(1:10) Perp preview — honest limit said out loud**
   "Open a Phoenix perp preview against that credit at the live Phoenix SOL mark. Honest limit: the perp is a preview — an unsigned preview, since Phoenix mainnet needs an integration to accept vault credit. And you can unlock your own tokens, because the position is not on Phoenix yet."
   Show: Perp section, 10x notional + liquidation estimates, Phoenix mark value. Then Credit vault tab: Withdraw blocked while the preview is open (credit flagged in use on-chain), close the preview, Withdraw (program release) succeeds.

6. **(1:30) Health — keeper crash sim**
   "One combined health factor across all open positions. Simulate minus ten percent SOL: the keeper sells prediction collateral first, then closes positions worst-first."
   Show: Health section −10% simulation, keeper action text.

7. **(1:45) Close**
   "Prediction positions as perp margin — live on devnet, try it."
   Show: demo URL + repo link on screen. End card with both links.

8. **Mainnet-switch outro (v3, ~73–108.6s, before the end card)**
   "Switching to mainnet: the vault becomes an audited on-chain program with multisig custody. A permissionless keeper network replaces the simulation. Collateral pricing moves to TWAP, with depth-aware haircuts and per-market caps. Resolution goes oracle-based, funding enters the health factor, and real wallets replace burners. The expiry haircut and combined health factor stay exactly as you saw them. OneMargin — prediction positions as perp margin."
   Same voice/speed as v2, burned captions, no other projects named. Full limitation→fix table: README "Mainnet roadmap — limitations and fixes".

## Recording checklist
- [x] Fresh 1h demo market seeded <30 min before recording; config PDA matches ("Will SOL be above $56 in 1 hour?" PDA `At4Hx4skP9JHsHYEKvUy97ZxhFCJYpEnDkWS4CoNA3yd`, seeded 2026-12-05, ends 2026-12-05T20:32:44Z)
- [x] App build passes; Phoenix mark renders (not error state)
- [x] Burner funded; $5 YES buy works end-to-end once before recording (recording trade tx `2KDCZn4YukunzMvoNe9Lda4UzriR8EsZQDyDBKvFQeXTosSZ4jNHhcQSdn5gLpq7T13qC9rHWcDwzyghq9UUbF6B`)
- [x] Say the unsigned-preview limit in shot 5 (do not skip) — in narration + burned captions
- [x] No mainnet keys/funds anywhere on screen; devnet only
- [x] Export 720p+ (v4: 141.7s, 1280×720, narrated + captioned with mainnet outro, goal `files/onemargin-demo.mp4`; v3 120.6s backed up as `hidden_files/onemargin-demo-v3.mp4`, v2 85s as `hidden_files/onemargin-demo-v2.mp4`); [ ] upload; add video link to hackathon submission before Tue 2026-12-08 22:00 WAT

## v6 — RECORDED 2026-12-07, program v2 flow (175.2s, 1280×720, 7.3MB)

Delivered as goal `files/onemargin-demo.mp4` for the user's exact-video approval. DO NOT upload (user uploads themselves, as with v5). v5 backed up byte-identical at `hidden_files/onemargin-demo-v5.mp4` (md5 847fd7fc8468d79637842ccd153c68fa). Recording assets in `~/recorder-work/out/v6/` (raw webm, captions-v6.srt, build-v6.sh, n5-open/n6-refuse/n7-close.mp3).

Flow (fresh burner `H58TUs2K9mdu8RAnmUizbxM8YyvYr96fWxJvCuYTaebs`, pre-funded 20 mUSDC + 0.03 SOL off-camera from the v4 test burner because the pm-AMM faucet was capped and the builder drip dry until ~19:20 WAT; labeled internal in `src/lib/stats.ts`): buy $5 YES on monthly "Will SOL be above $62 on Jan 7?" (PDA `Acp7LXcq8bPSxfMp8YQ1sdHNGrztcN963Sw2Yvy1cDaa`) → lock in the program vault → OPEN an on-chain position (Long $75.31, 10x, margin $7.53, entry $60.46, max win $5.00, max loss $6.89, credit $6.89) → withdraw REFUSED on-chain → CLOSE at live Pyth price (realized PnL $-0.14, small loss) → withdraw (program release) → health crash sim → end card. Narration says out loud (v6, superseded by v10): the two limits (small loss priced off the market, past the loss line locked tokens go to the pool), the builder wallet remains the upgrade authority, and "This position is in the OneMargin program, because Phoenix has not accepted the credit." Haircut segment and mainnet outro carried over from v5/v3.

Recording txs (devnet, all confirmed; buy toast never appeared because the egress proxy timed out, so the flow retried and bought twice, $10 total, 24.8159 YES locked):
- buy #1 `3BZcbZiiRG96uf5hTqJPQKsGb7cn3X6K3UpbC213avdgsLWG8vfCyLeLMXcsJSwsFA9EsYf6kZya23noajyKVRmp`
- buy #2 (retry) `67nucdyBSGPeZRrm8KRj2tHBoKCgnVRPCCGo4Y3YYbhf9iUdK9ins1BSFjM3rhDAiLG8yBkfqc36fz3iBhEWZdXx`
- lock `ivYRR1P91UMc3pEC8fWXpWdjTwyqzcwTLZ6Ac1cCW6FLPe5hZwDhqCZYzQNWThkNbKkgx1V7uwh9Lz1qLy5FG4N`
- open `2vZY7xQkTPYeRWUusNfz2pdxoC2rPzGW7zbzhnZh3nb6Ww3NBEC2sEmwjkW5xtiXxTTRBYhk5kMTbcDNYzUGeLzT`
- refused release (FAILED tx, program error "Credit from this lock is in use; close positions before releasing.") `2sohHshG2vdFmtncXEyNL2ZG3ZVeeheJwKfd5cjEBbnQqyib9vdbixtmt7wjZFXNfhTpyJT83CTYbja9tva5xXaW`
- close `56QD6uu3TWSpNbGs6Aw432ou7WHzBsqnRU1jn53ueBuJ7F5JL3EzkBNKnyNLyrRM3XJpDfgoApYnVkCBXvk8T1sF`
- release `3wAQP5gGMNukFPnMiwLnMBztsiXgQcB7Rg3biJapiYFVWGgajTWn4Qvs2PXGAqfi1scbRzGm3FRt9vT82GnGTGGm`

Verification: ffprobe 175.18s / 7,663,902 bytes, 1280×720 h264 + aac (mean volume -26.4 dB); frames checked at every beat (hero with corrected Phoenix sentence, markets table, lock "Locked 24.8159 YES — credit active", position row with written terms, refusal overlay with failed-tx Solscan link, close realized $-0.14, health sim, end card); captions grep: Phoenix sentence 1×, upgrade authority 1×, "locked tokens go to the pool" 1×, 0 competitor names.
- [ ] user exact-video approval; [ ] user uploads v6; add video link to hackathon submission before Tue 2026-12-08 22:00 WAT

## v10 (2026-12-07, re-edit of v9 for the v2.1 loss rule)
- Only the close beat changed (98.67-115.97s): narration re-recorded (same voice, speed 100, ~7% atempo to fit the 17.28s window) and captions updated. New close narration: "Close the position at the live Pyth price. A loss takes tokens worth that dollar loss at the open price, capped at the max loss. A win pays the written amount from the pool and the tokens unlock. The builder wallet stays the upgrade authority, so the program can still be fixed."
- Everything else identical to v9 (same segments, boxes, pointer, audio delays, total 171.77s). Verified: ffprobe 171.77s / 8,448,135 bytes, 1280x720 h264 + aac; close-beat audio onsets match the new clip (within 0.03s); frames checked at 100/105/110/114s (close in progress, closed -$0.14, withdraw, released); captions grep: 0 old-rule phrases, 0 competitor names.
- md5 003bf0e2297f4cd986d095bd2fa1622e. Assets in ~/recorder-work/out/v10/ (gen-v10.py, captions-v10.ass, filter-v10.txt, build-v10.sh, n7-close-v10.mp3).
- [x] user exact-video approval (2026-12-07 ~23:20 WAT); [ ] user uploads v10; then swap the v9 YouTube link for the v10 link in the submission pack before Tue 2026-12-08 22:00 WAT. files/onemargin-demo.mp4 is now v10 (v9 backed up at hidden_files/onemargin-demo-v9.mp4, md5 6fd9a5d6964ac99d01ed3a32bb1948fe).
