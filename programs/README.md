# OneMargin lock program (`onemargin_lock`)

Anchor program that custodies pm-AMM outcome tokens (YES/NO, standard SPL
tokens) while margin credit derived from them is in use, and that holds
on-chain perp positions against that credit. This is the source of the
program the live app calls — read the refusal rules in
[`onemargin_lock/src/lib.rs`](onemargin_lock/src/lib.rs).

- **Program ID (devnet):** `Dx9CMximt4CCZP3y6t2xutbcYeX3sNufQhWZvxwsGJg1`
- **Deploy tx (v1):** `3kynaY3HLghwmaDb7JjAD7TTFxrNvVy3k8U2GBYj3RpcRqhvX42Zmia6kkRjFxmXYqcmhcMmAcXWsSUF4CFbx4Dm`
  ([Solscan](https://solscan.io/tx/3kynaY3HLghwmaDb7JjAD7TTFxrNvVy3k8U2GBYj3RpcRqhvX42Zmia6kkRjFxmXYqcmhcMmAcXWsSUF4CFbx4Dm?cluster=devnet))
- **Deploy tx (v2 upgrade):** `5A2Cnpvxntr7noBiEwQG7f1FLCNDB96AKNxjb98TD6apzaD3a53eA86cDSTKJ74nKdMUboJ2Q8hwmskbdG6fCnyL`
  ([Solscan](https://solscan.io/tx/5A2Cnpvxntr7noBiEwQG7f1FLCNDB96AKNxjb98TD6apzaD3a53eA86cDSTKJ74nKdMUboJ2Q8hwmskbdG6fCnyL?cluster=devnet))
- **Deploy tx (v2.1 upgrade):** `HeBKvJSg1rxnpxGpeQX4Gb7aCFxjGNrU76r13hmEQ5fLBZdPLSgD2ukS7WQnzTfTE3bAgYv9uSW5pKFmhpy3BQx` (slot 530601399, data length 367,288 bytes, authority still the builder wallet)
  ([Solscan](https://solscan.io/tx/HeBKvJSg1rxnpxGpeQX4Gb7aCFxjGNrU76r13hmEQ5fLBZdPLSgD2ukS7WQnzTfTE3bAgYv9uSW5pKFmhpy3BQx?cluster=devnet))
- **IDL:** [`onemargin_lock/idl/onemargin_lock.json`](onemargin_lock/idl/onemargin_lock.json)
- **E2E test (v2):** `test-program-v2.cjs` in the program workspace
  (fresh burner → buy YES → lock → pool init/fund → open → refusal matrix
  → close win/loss → deadline settle by a third party → old-lock
  compatibility; full matrix in `hidden_files/program-v2-test.json`)

## What it enforces

Custody: locked tokens sit in an associated token account whose authority is
a per-user, per-market, per-mint `LockRecord` PDA
(seeds `["lock", owner, market, mint]`). Only the program PDA can move them,
and only back to the lock owner's ATA. There is no server key anywhere in
this flow.

**`LockRecord` is byte-identical to v1 (122 bytes, same seeds, same fields).**
Locks made before the v2 upgrade stay withdrawable: `release` is allowed
when no Position account exists for that lock. The position lives in a NEW
account (`Position`, seeds `["position", lock_record]`), so the upgrade
cannot strand existing locks.

### Instructions

| Instruction | Args | Effect |
|---|---|---|
| `lock` | `market: Pubkey, amount: u64` | Transfers `amount` of the mint account from the owner's ATA into the PDA vault ATA; adds to `LockRecord.locked_amount`. Creates the record + vault ATA on first use (owner pays rent). Refuses a top-up while a position is open on the lock (`CreditInUse`). |
| `open_position` | `market: Pubkey, side: u8, leverage: u16, max_loss: u64, max_win: u64` | Writes a `Position` account (side, leverage, entry SOL price, max loss and max win in micro-USDC, all FIXED at open), marks the lock in use, and reserves `max_win` from the house pool. Entry price is read on-chain from the Pyth push account; collateral value is read on-chain from the pm-AMM market account (reserves), so the app supplies no price. |
| `close_position` | `market: Pubkey` | Anyone may call, at a fresh Pyth price. Win: pays the WRITTEN max-win amount from the pool to the owner, then unlocks. Loss: takes the number of locked tokens that matched that dollar loss at the price saved at open, and never takes more than the max loss. The dollar loss comes from Pyth and stops at max_loss_usdc. Past the prediction-market deadline, anyone can settle at the position's written terms at the fresh price. Closes the Position account (rent refunded). |
| `release` | `market: Pubkey, amount: u64` | PDA-signed transfer of exactly `amount` back to the owner. Refuses while a Position account exists for the lock (or while `credit_in_use` is set). Closes the `LockRecord` (rent refunded) at zero. |
| `init_pool` | — | Creates the `Pool` PDA (seeds `["pool"]`) and its mUSDC token account. Admin = initializer (builder). |
| `fund_pool` | `amount: u64` | Transfers mUSDC from the caller into the pool token account. Anyone may fund; only the pool balance matters for opens. |
| `withdraw_pool` | `amount: u64` | Admin-only. Transfers mUSDC from the pool to the admin, only from the UNRESERVED balance (pool balance minus open positions' reserved max wins). |

### Refusal rules

The program refuses — on-chain, regardless of what any client or server asks:

- **`CreditInUse`** — `release` while a position is open on the lock
  (Position account exists, or `credit_in_use` set).
- **`PositionOpen`** — `open_position` while the lock already has a position.
  (In practice the `init` on the existing Position account fails first with
  the system program's `AccountAlreadyInUse`; the outcome is the same: the
  second open is refused.)
- **`PoolInsufficient`** — `open_position` when the pool cannot cover
  `max_win`, or `withdraw_pool` above the unreserved balance.
- **`MaxWinTooLarge`** — `max_win` above $5 per position.
- **`MaxLossExceedsCredit`** — `max_loss` above the lock's credit.
- **`InvalidSide` / `InvalidLeverage`** — side not 0/1, leverage outside 1–20.
- **`MarketResolved` / `MarketExpired`** — market resolved, or a position
  that would still be open when the market ends.
- **`InvalidPythAccount` / `PythPriceStale` / `PythPriceInvalid`** — Pyth
  account owner, discriminator, feed id, verification level, or publish
  age check failed (max age 120s for close, 3600s for settle).
- **`InsufficientLocked`** — `release` amount greater than `locked_amount`
  (over-release; also covers arithmetic underflow).
- **`Unauthorized`** — signer is not the lock owner (`has_one = owner`
  constraint; the PDA seeds also bind the record to the signer), or a
  non-admin `withdraw_pool`.
- **`MintMismatch`** — the `market` argument or `mint` account does not match
  the `LockRecord` (constraint checks on both instructions that take them).
- **`ZeroAmount`** — `lock`/`release` with `amount == 0`.
- **`Overflow`** — checked arithmetic on `locked_amount`.

Because the vault ATA's authority is the `LockRecord` PDA, a third party
cannot drain another user's locked tokens, and the owner cannot sell locked
tokens (their wallet balance is zero while locked).

## Valuation choice + trust assumption

The program needs the locked tokens' dollar value to apply the 30% haircut
and bound max loss. It reads the value **on-chain from the pm-AMM market
account** in `open_position`: it parses the market's reserves
(`l_zero`, `reserve_yes`, `reserve_no`, `end_ts`, `last_accrual_ts`) and
recomputes the AMM price with the same formula as the SDK
(price = Φ((reserve_no − reserve_yes) / l_eff), l_eff = l_zero·√(end_ts −
now)). The open-time collateral price is therefore **not caller-supplied**;
the only caller-supplied numbers are `max_loss` and `max_win`, and both are
bounded by the program (max loss ≤ credit at the on-chain price, max win ≤
$5 and ≤ pool available). Trust assumption: the pm-AMM market account is
honest about its own reserves (it is the market the tokens came from), and
the AMM spot price can be thin-market-manipulated — mitigated on the roadmap
by TWAP pricing, depth-aware haircuts, and per-market credit caps (see the
app README roadmap items 4–6).

## Pyth (direct read, no VAA)

Hermes requires a paid API key since 2026-08-26, so VAA posting is not
available. The program reads the **sponsored SOL/USD push account**
`7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE` directly and enforces:
account owner = Pyth Receiver `rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ`,
discriminator `22f123639d7ef4cd`, feed id
`ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d`,
verification level 1 (Full), price > 0, and publish time within max age
(120s for close/liquidate, 3600s for settle). Nobody hands the program
their own price. Freshness depends on Pyth's sponsored pusher (devnet
updates ~1/min; the USDC/USD devnet account was once 53 min stale at the
same moment the SOL/USD account was 14s fresh), so the settle path uses a
generous max age.

## Honest limits

- **The flag hole is closed.** There is no `set_credit_in_use` instruction
  in v2 (it was removed entirely). The program marks the lock in use on
  open and clears it only on close/settle; the owner cannot switch it off,
  and wiping the browser does nothing.
- **Unaudited devnet code** with a **single upgrade authority** (the builder
  wallet). Audit + multisig/timelocked upgrades are mainnet prerequisites.
- **Pyth pusher freshness** (see above) and a **small house pool** (funded
  from the builder wallet; max win $5 per position).
- **A loss never empties a LockRecord.** The token count is the dollar loss
  times the locked amount divided by the collateral value saved at open, and
  the dollar loss stops at max_loss_usdc, which is below the collateral value,
  so a close always leaves locked tokens in the record and it stays
  withdrawable after close.
- Collateral valuation is AMM spot price (see above); TWAP + depth-aware
  haircuts are roadmap.

## Build / deploy

```bash
# from programs/ (Anchor workspace)
cargo-build-sbf --manifest-path onemargin_lock/Cargo.toml
# IDL (needs anchor-spl idl-build temporarily — see program workspace notes)
anchor idl build --program-name onemargin_lock > target/idl/onemargin_lock.json
# deploy (plain `anchor deploy` needs QUIC/TPU reachability; --use-rpc worked from restricted networks)
solana program deploy --use-rpc --with-compute-unit-price 5000 \
  --program-id <program-keypair> target/deploy/onemargin_lock.so
```

Toolchain used for the deployed build: rustc 1.100.1, solana-cli 4.4.2,
anchor-cli 0.32.3 (platform-tools v1.57 via `cargo-build-sbf`).
