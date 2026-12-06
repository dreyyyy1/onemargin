# OneMargin lock program (`onemargin_lock`)

Anchor program that custodies pm-AMM outcome tokens (YES/NO, standard SPL
tokens) while margin credit derived from them is in use. This is the source
of the program the live app calls — read the refusal rules in
[`onemargin_lock/src/lib.rs`](onemargin_lock/src/lib.rs).

- **Program ID (devnet):** `Dx9CMximt4CCZP3y6t2xutbcYeX3sNufQhWZvxwsGJg1`
- **Deploy tx:** `3kynaY3HLghwmaDb7JjAD7TTFxrNvVy3k8U2GBYj3RpcRqhvX42Zmia6kkRjFxmXYqcmhcMmAcXWsSUF4CFbx4Dm`
  ([Solscan](https://solscan.io/tx/3kynaY3HLghwmaDb7JjAD7TTFxrNvVy3k8U2GBYj3RpcRqhvX42Zmia6kkRjFxmXYqcmhcMmAcXWsSUF4CFbx4Dm?cluster=devnet))
- **IDL:** [`onemargin_lock/idl/onemargin_lock.json`](onemargin_lock/idl/onemargin_lock.json)
- **E2E test:** [`onemargin_lock/tests/test-program.cjs`](onemargin_lock/tests/test-program.cjs)
  (fresh keypair → buy YES → lock → refusal matrix → exact release; 16/16 checks pass on devnet)

## What it enforces

Custody: locked tokens sit in an associated token account whose authority is
a per-user, per-market, per-mint `LockRecord` PDA
(seeds `["lock", owner, market, mint]`). Only the program PDA can move them,
and only back to the lock owner's ATA. There is no server key anywhere in
this flow.

### Instructions

| Instruction | Args | Effect |
|---|---|---|
| `lock` | `market: Pubkey, amount: u64` | Transfers `amount` of the mint account from the owner's ATA into the PDA vault ATA; adds to `LockRecord.locked_amount`. Creates the record + vault ATA on first use (owner pays rent). |
| `set_credit_in_use` | `market: Pubkey, in_use: bool, credit_amount: u64` | Owner-only. Records that margin credit from this lock currently backs open positions. The app sets it when the first preview position opens and clears it when the last closes. |
| `release` | `market: Pubkey, amount: u64` | PDA-signed transfer of exactly `amount` back to the owner. Closes the `LockRecord` (rent refunded) at zero. |

### Refusal rules (`release` and friends)

The program refuses — on-chain, regardless of what any client or server asks:

- **`CreditInUse`** — `release` while `LockRecord.credit_in_use` is set.
- **`InsufficientLocked`** — `release` amount greater than `locked_amount`
  (over-release; also covers arithmetic underflow).
- **`Unauthorized`** — signer is not the lock owner (`has_one = owner`
  constraint; the PDA seeds also bind the record to the signer).
- **`MintMismatch`** — the `market` argument or `mint` account does not match
  the `LockRecord` (constraint checks on both instructions that take them).
- **`ZeroAmount`** — `lock`/`release` with `amount == 0`.
- **`Overflow`** — checked arithmetic on `locked_amount`.

Because the vault ATA's authority is the `LockRecord` PDA, a third party
cannot drain another user's locked tokens, and the owner cannot sell locked
tokens (their wallet balance is zero while locked).

## Honest limits

- **`credit_in_use` is user-attested.** Preview perp positions are off-chain
  (Phoenix does not yet accept vault credit), so the program cannot observe
  them. The app sets/clears the flag when positions open/close, and the
  program guarantees no release while it is set — but the flag is set by the
  same wallet that owns the tokens. This closes only when credit backs real
  on-chain positions the owner cannot switch off.
- **Unaudited devnet code** with a **single upgrade authority** (the builder
  wallet). Audit + multisig/timelocked upgrades are mainnet prerequisites.
- Valuation (live AMM price × fixed 30% haircut + expiry add-on) stays
  client-side; this program enforces custody and release rules only.

## Build / deploy

```bash
# from programs/ (Anchor workspace)
cargo-build-sbf --manifest-path onemargin_lock/Cargo.toml
# deploy (plain `anchor deploy` needs QUIC/TPU reachability; --use-rpc worked from restricted networks)
solana program deploy --use-rpc --with-compute-unit-price 5000 \
  --program-id <program-keypair> target/deploy/onemargin_lock.so
```

Toolchain used for the deployed build: rustc 1.100.1, solana-cli 4.4.2,
anchor-cli 0.32.3 (platform-tools v1.57 via `cargo-build-sbf`).
