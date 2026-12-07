use anchor_lang::prelude::*;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{transfer, Mint, Token, TokenAccount, Transfer};

declare_id!("Dx9CMximt4CCZP3y6t2xutbcYeX3sNufQhWZvxwsGJg1");

/// pm-AMM program (same program id on devnet and mainnet).
pub const PM_AMM_PROGRAM: Pubkey = pubkey!("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
/// Pyth Receiver program (pull oracle) — owner of the sponsored push accounts.
pub const PYTH_RECEIVER: Pubkey = pubkey!("rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ");
/// Devnet mock USDC mint (6 decimals).
pub const MUSDC_MINT: Pubkey = pubkey!("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");

/// Fixed protocol haircut: 30% of the locked collateral value is never lent.
pub const BASE_HAIRCUT_BPS: u64 = 3_000;
/// Effective haircut (base + expiry add-on) never exceeds 90%.
pub const MAX_HAIRCUT_BPS: u64 = 9_000;
/// Largest max-win any one position may reserve from the pool ($5, 6dp).
/// The pool is small on devnet; a pushed price on a thin market cannot
/// drain it through one position.
pub const MAX_WIN_USDC: u64 = 5_000_000;
/// Highest leverage an open may request.
pub const MAX_LEVERAGE: u16 = 20;
/// Max age of the Pyth push-account price for open/close (seconds).
pub const MAX_PYTH_AGE_CLOSE: i64 = 120;
/// Max age for the deadline settle path — the sponsored pusher can stall,
/// and a position past its deadline must still be settleable.
pub const MAX_PYTH_AGE_SETTLE: i64 = 3_600;
/// pm-AMM Market account discriminator (sha256("account:Market")[..8]),
/// verified against the live traction market account.
pub const MARKET_DISCRIMINATOR: [u8; 8] = [0xdb, 0xbe, 0xd5, 0x37, 0x00, 0xe3, 0xc6, 0x9a];
/// Pyth push-account discriminator (verified against the live SOL/USD account).
pub const PYTH_DISCRIMINATOR: [u8; 8] = [0x22, 0xf1, 0x23, 0x63, 0x9d, 0x7e, 0xf4, 0xcd];
/// SOL/USD price feed id.
pub const PYTH_FEED_ID: [u8; 32] = [
    0xef, 0x0d, 0x8b, 0x6f, 0xda, 0x2c, 0xeb, 0xa4, 0x1d, 0xa1, 0x5d, 0x40, 0x95, 0xd1, 0xda, 0x39,
    0x2a, 0x0d, 0x2f, 0x8e, 0xd0, 0xc6, 0xc7, 0xbc, 0x0f, 0x4c, 0xfa, 0xc8, 0xc2, 0x80, 0xb5, 0x6d,
];

/// OneMargin lock program, v2.
///
/// Locks pm-AMM outcome tokens (YES/NO, standard SPL tokens) in a per-user,
/// per-market, per-mint PDA vault, and — since v2 — opens real on-chain
/// positions against them:
///
/// - `lock` moves tokens from the user's ATA into a PDA-owned vault ATA and
///   records the locked amount in a LockRecord PDA. The LockRecord layout
///   is EXACTLY 122 bytes and has not changed since v1: locks opened under
///   v1 stay readable and releasable under v2.
/// - `open_position` writes a Position account: side, leverage, entry SOL
///   price read from Pyth's sponsored push account, max loss and max win
///   in dollars — both FIXED at open. The program marks the lock in use.
///   There is NO instruction that lets the token owner mark the lock in
///   use or clear it; only open/close/settle touch that flag.
/// - The house posts USDC first: `max_win` is reserved from the pool at
///   open. If the pool cannot cover it, open fails. Reserved USDC cannot
///   be withdrawn while a position is open.
/// - `close_position`, callable by ANYONE at a fresh Pyth price, settles
///   the position at the WRITTEN amounts: a win pays at most `max_win`
///   from the pool and unlocks the tokens; a price through the loss line
///   pays the written loss and sends ALL locked tokens to the pool; a
///   worse price changes neither number. After the market deadline anyone
///   can settle. Nobody hands the program their own price: the SOL price
///   comes from the on-chain Pyth push account, and the collateral price
///   is computed on-chain from the pm-AMM market account reserves.
/// - `release` pays out only when no position account exists for the lock
///   (and the lock flag is clear). Wiping the browser does nothing; there
///   is no flag for the owner to clear.
///
/// Valuation (computed on-chain in `open_position`): the pm-AMM market
/// account reserves give the live token price via the LMSR-style curve
/// price = Phi((reserve_no - reserve_yes) / l_eff), l_eff =
/// l_zero * sqrt(end_ts - now). The 30% base haircut plus the same
/// expiry ramp the app has always shown (0% beyond 24h, +30% at 1h,
/// +50% at expiry, effective capped at 90%) is applied to the locked
/// token count. Credit is capped by what the pool can pay.
///
/// Phoenix stays an UNSIGNED PREVIEW: this position is OneMargin's own,
/// on devnet, until Phoenix accepts vault credit. No dollars here become
/// a Phoenix position.
#[program]
pub mod onemargin_lock {
    use super::*;

    /// Transfer `amount` of `mint` from the user's ATA into the lock vault
    /// ATA and add it to the LockRecord. Creates the record and vault ATA on
    /// first use. Unchanged from v1.
    pub fn lock(ctx: Context<Lock>, market: Pubkey, amount: u64) -> Result<()> {
        require!(amount > 0, LockError::ZeroAmount);

        let cpi_accounts = Transfer {
            from: ctx.accounts.user_ata.to_account_info(),
            to: ctx.accounts.vault_ata.to_account_info(),
            authority: ctx.accounts.owner.to_account_info(),
        };
        let cpi_ctx =
            CpiContext::new(ctx.accounts.token_program.to_account_info(), cpi_accounts);
        transfer(cpi_ctx, amount)?;

        let record = &mut ctx.accounts.lock_record;
        if record.owner == Pubkey::default() {
            record.owner = ctx.accounts.owner.key();
            record.market = market;
            record.mint = ctx.accounts.mint.key();
            record.locked_amount = 0;
            record.credit_amount = 0;
            record.credit_in_use = false;
            record.bump = ctx.bumps.lock_record;
        }
        record.locked_amount = record
            .locked_amount
            .checked_add(amount)
            .ok_or(LockError::Overflow)?;

        emit!(Locked {
            owner: record.owner,
            market: record.market,
            mint: record.mint,
            amount,
            locked_amount: record.locked_amount,
        });
        Ok(())
    }

    /// Open a position against an existing lock. Writes the Position
    /// account, marks the lock in use, and reserves `max_win_usdc` from
    /// the pool. The entry SOL price is read from the Pyth push account
    /// and the collateral price is computed on-chain from the pm-AMM
    /// market reserves — neither price is caller-supplied.
    pub fn open_position(
        ctx: Context<OpenPosition>,
        market: Pubkey,
        side: u8,
        leverage: u16,
        max_loss_usdc: u64,
        max_win_usdc: u64,
    ) -> Result<()> {
        require!(side <= 1, LockError::InvalidSide);
        require!(
            leverage >= 1 && leverage <= MAX_LEVERAGE,
            LockError::InvalidLeverage
        );
        require!(max_loss_usdc > 0 && max_win_usdc > 0, LockError::ZeroAmount);
        require!(max_win_usdc <= MAX_WIN_USDC, LockError::MaxWinTooLarge);

        let now = Clock::get()?.unix_timestamp;
        let owner_key = ctx.accounts.owner.key();
        let mint_key = ctx.accounts.mint.key();
        let lock_key = ctx.accounts.lock_record.key();

        require!(
            !ctx.accounts.lock_record.credit_in_use,
            LockError::PositionOpen
        );
        require!(
            ctx.accounts.lock_record.locked_amount > 0,
            LockError::InsufficientLocked
        );

        // --- pm-AMM market account (raw, verified in code) ---
        require!(
            ctx.accounts.market_account.key() == market,
            LockError::MintMismatch
        );
        require!(
            ctx.accounts.market_account.owner == &PM_AMM_PROGRAM,
            LockError::InvalidMarketAccount
        );
        let mkt = parse_market(&ctx.accounts.market_account.data.borrow())?;
        require!(
            mkt.yes_mint == mint_key || mkt.no_mint == mint_key,
            LockError::MintMismatch
        );
        require!(!mkt.resolved, LockError::MarketResolved);
        // A position that would still be open when the prediction market
        // ends is rejected: the position's deadline IS the market end.
        require!(now < mkt.end_ts, LockError::MarketExpired);

        // --- Pyth SOL price (sponsored push account, verified in code) ---
        require!(
            ctx.accounts.pyth_push.owner == &PYTH_RECEIVER,
            LockError::InvalidPythAccount
        );
        let (entry_price, entry_expo) = parse_pyth(
            &ctx.accounts.pyth_push.data.borrow(),
            MAX_PYTH_AGE_CLOSE,
            now,
        )?;

        // --- Valuation: live AMM price, haircut + expiry ramp, credit ---
        let is_yes = mkt.yes_mint == mint_key;
        let token_price = amm_price(&mkt, now, is_yes)?;
        require!(
            token_price > 0.0 && token_price < 1.0,
            LockError::InvalidPrice
        );
        let gross_usdc = ctx.accounts.lock_record.locked_amount as f64 * token_price;
        let seconds_left = mkt.end_ts - now;
        let eff_bps = effective_haircut_bps(seconds_left);
        let credit_usdc =
            (gross_usdc * (10_000u64.saturating_sub(eff_bps)) as f64 / 10_000.0) as u64;
        require!(credit_usdc > 0, LockError::InvalidPrice);
        require!(
            max_loss_usdc <= credit_usdc,
            LockError::MaxLossExceedsCredit
        );

        // --- Pool reservation: the house posts USDC first ---
        require!(
            ctx.accounts.pool.mint == MUSDC_MINT
                && ctx.accounts.pool_mint.key() == MUSDC_MINT,
            LockError::MintMismatch
        );
        let pool_available = ctx
            .accounts
            .pool_ata
            .amount
            .checked_sub(ctx.accounts.pool.reserved_usdc)
            .ok_or(LockError::PoolInsufficient)?;
        require!(max_win_usdc <= pool_available, LockError::PoolInsufficient);

        let notional_usdc = credit_usdc
            .checked_mul(leverage as u64)
            .ok_or(LockError::Overflow)?;

        ctx.accounts.pool.reserved_usdc = ctx
            .accounts
            .pool
            .reserved_usdc
            .checked_add(max_win_usdc)
            .ok_or(LockError::Overflow)?;

        let record = &mut ctx.accounts.lock_record;
        record.credit_in_use = true;
        record.credit_amount = credit_usdc;

        let position = &mut ctx.accounts.position;
        position.owner = owner_key;
        position.lock_record = lock_key;
        position.market = market;
        position.mint = mint_key;
        position.side = side;
        position.leverage = leverage;
        position.entry_price = entry_price;
        position.entry_expo = entry_expo;
        position.max_loss_usdc = max_loss_usdc;
        position.max_win_usdc = max_win_usdc;
        position.notional_usdc = notional_usdc;
        position.collateral_value_usdc = gross_usdc as u64;
        position.credit_usdc = credit_usdc;
        position.reserved_usdc = max_win_usdc;
        position.deadline = mkt.end_ts;
        position.opened_at = now;
        position.bump = ctx.bumps.position;

        emit!(PositionOpened {
            owner: owner_key,
            market,
            mint: mint_key,
            side,
            leverage,
            entry_price,
            max_loss_usdc,
            max_win_usdc,
            notional_usdc,
            credit_usdc,
            collateral_value_usdc: gross_usdc as u64,
        });
        Ok(())
    }

    /// Close (or liquidate, or settle past the deadline) a position.
    /// Callable by ANYONE at a fresh Pyth price. Payouts are the WRITTEN
    /// amounts, capped: a win pays at most `max_win_usdc` from the pool
    /// and unlocks the tokens; a price through the loss line sends ALL
    /// locked tokens to the pool; a partial loss sends tokens worth the
    /// loss at the live AMM price. A worse price changes neither number.
    pub fn close_position(ctx: Context<ClosePosition>, market: Pubkey) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let position = &ctx.accounts.position;
        let owner_key = position.owner;
        let mint_key = position.mint;
        let lock_key = position.lock_record;
        let entry_price = position.entry_price;
        let notional = position.notional_usdc as i128;
        let max_win = position.max_win_usdc as i128;
        let max_loss = position.max_loss_usdc as i128;
        let reserved = position.reserved_usdc;
        let past_deadline = now > position.deadline;

        require!(
            ctx.accounts.market_account.key() == market,
            LockError::MintMismatch
        );
        require!(
            ctx.accounts.pyth_push.owner == &PYTH_RECEIVER,
            LockError::InvalidPythAccount
        );
        let max_age = if past_deadline {
            MAX_PYTH_AGE_SETTLE
        } else {
            MAX_PYTH_AGE_CLOSE
        };
        let (price_now, _) = parse_pyth(
            &ctx.accounts.pyth_push.data.borrow(),
            max_age,
            now,
        )?;

        // PnL in micro-USDC: notional * (price - entry) / entry.
        // Long gains when the price rises; short gains when it falls.
        let mut pnl: i128 =
            notional * (price_now as i128 - entry_price as i128) / entry_price as i128;
        if position.side == 1 {
            pnl = -pnl;
        }

        let mut payout_usdc: u64 = 0;
        let mut tokens_to_pool: u64 = 0;
        if pnl >= 0 {
            payout_usdc = core::cmp::min(pnl, max_win) as u64;
        } else if past_deadline || -pnl >= max_loss {
            // Through the loss line (or past the deadline): the written
            // loss is paid by sending ALL locked tokens to the pool.
            tokens_to_pool = ctx.accounts.lock_record.locked_amount;
        } else {
            // Partial loss: tokens worth the loss at the live AMM price.
            require!(
                ctx.accounts.market_account.owner == &PM_AMM_PROGRAM,
                LockError::InvalidMarketAccount
            );
            let mkt = parse_market(&ctx.accounts.market_account.data.borrow())?;
            require!(!mkt.resolved, LockError::MarketResolved);
            let is_yes = mkt.yes_mint == mint_key;
            require!(
                is_yes || mkt.no_mint == mint_key,
                LockError::MintMismatch
            );
            let token_price = amm_price(&mkt, now, is_yes)?;
            require!(token_price > 0.0, LockError::InvalidPrice);
            let tokens = ((-pnl) as f64 / token_price) as u64;
            tokens_to_pool =
                core::cmp::min(tokens, ctx.accounts.lock_record.locked_amount);
        }

        // Pay the win from the pool (PDA-signed).
        if payout_usdc > 0 {
            require!(
                ctx.accounts.pool_ata.amount >= payout_usdc,
                LockError::InsufficientPoolBalance
            );
            let pool_bump = ctx.accounts.pool.bump;
            let pool_seeds: &[&[&[u8]]] = &[&[b"pool", &[pool_bump]]];
            let cpi_accounts = Transfer {
                from: ctx.accounts.pool_ata.to_account_info(),
                to: ctx.accounts.owner_payout_ata.to_account_info(),
                authority: ctx.accounts.pool.to_account_info(),
            };
            let cpi_ctx = CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                cpi_accounts,
                pool_seeds,
            );
            transfer(cpi_ctx, payout_usdc)?;
        }

        // Send lost collateral to the pool (PDA-signed by the lock record).
        if tokens_to_pool > 0 {
            let record_bump = ctx.accounts.lock_record.bump;
            let lock_seeds: &[&[&[u8]]] = &[&[
                b"lock",
                owner_key.as_ref(),
                market.as_ref(),
                mint_key.as_ref(),
                &[record_bump],
            ]];
            let cpi_accounts = Transfer {
                from: ctx.accounts.vault_ata.to_account_info(),
                to: ctx.accounts.pool_outcome_ata.to_account_info(),
                authority: ctx.accounts.lock_record.to_account_info(),
            };
            let cpi_ctx = CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                cpi_accounts,
                lock_seeds,
            );
            transfer(cpi_ctx, tokens_to_pool)?;
        }

        // Unreserve the max win, clear the lock flag, shrink the record
        // by whatever collateral left for the pool.
        let pool = &mut ctx.accounts.pool;
        pool.reserved_usdc = pool
            .reserved_usdc
            .checked_sub(reserved)
            .ok_or(LockError::Overflow)?;
        let record = &mut ctx.accounts.lock_record;
        record.locked_amount = record
            .locked_amount
            .checked_sub(tokens_to_pool)
            .ok_or(LockError::InsufficientLocked)?;
        record.credit_in_use = false;
        record.credit_amount = 0;

        emit!(PositionClosed {
            owner: owner_key,
            market,
            mint: mint_key,
            payout_usdc,
            tokens_to_pool,
            pnl_usdc: pnl as i64,
        });
        // The Position account itself is closed by the `close = owner`
        // constraint (rent refunded to the position owner).
        let _ = lock_key;
        Ok(())
    }

    /// Release exactly `amount` of the lock's mint back to the owner.
    /// Refuses while a position is open for this lock (a live Position
    /// account exists, or the program-managed flag is set), if `amount`
    /// exceeds the locked amount, or if the signer/market/mint do not
    /// match the LockRecord. Closes the record (rent refunded to owner)
    /// when fully released. Unchanged from v1 apart from the position
    /// check: a lock with no position account releases exactly as before,
    /// so locks opened under v1 stay withdrawable under v2.
    pub fn release(ctx: Context<Release>, market: Pubkey, amount: u64) -> Result<()> {
        require!(amount > 0, LockError::ZeroAmount);
        require!(
            !ctx.accounts.lock_record.credit_in_use,
            LockError::CreditInUse
        );
        // The position account must not exist: nobody can put data at the
        // position PDA except this program, so an empty account means no
        // position is (or ever was) open for this lock. Checking data
        // emptiness (not lamports) so a dust transfer to the PDA cannot
        // grief the owner into a stuck lock.
        let (expected_position, _) = Pubkey::find_program_address(
            &[b"position", ctx.accounts.lock_record.key().as_ref()],
            &crate::ID,
        );
        require!(
            ctx.accounts.position.key() == expected_position,
            LockError::MintMismatch
        );
        require!(
            ctx.accounts.position.data_is_empty(),
            LockError::CreditInUse
        );
        require!(
            amount <= ctx.accounts.lock_record.locked_amount,
            LockError::InsufficientLocked
        );

        let owner_key = ctx.accounts.owner.key();
        let mint_key = ctx.accounts.mint.key();
        let bump = ctx.accounts.lock_record.bump;
        let signer_seeds: &[&[&[u8]]] = &[&[
            b"lock",
            owner_key.as_ref(),
            market.as_ref(),
            mint_key.as_ref(),
            &[bump],
        ]];

        let cpi_accounts = Transfer {
            from: ctx.accounts.vault_ata.to_account_info(),
            to: ctx.accounts.user_ata.to_account_info(),
            authority: ctx.accounts.lock_record.to_account_info(),
        };
        let cpi_ctx = CpiContext::new_with_signer(
            ctx.accounts.token_program.to_account_info(),
            cpi_accounts,
            signer_seeds,
        );
        transfer(cpi_ctx, amount)?;

        let record = &mut ctx.accounts.lock_record;
        record.locked_amount = record
            .locked_amount
            .checked_sub(amount)
            .ok_or(LockError::InsufficientLocked)?;

        emit!(Released {
            owner: record.owner,
            market: record.market,
            mint: record.mint,
            amount,
            locked_amount: record.locked_amount,
        });

        if record.locked_amount == 0 {
            // Refund the record's rent to the owner and delete the account.
            ctx.accounts
                .lock_record
                .close(ctx.accounts.owner.to_account_info())?;
        }
        Ok(())
    }

    /// Create the house pool (state PDA + mUSDC ATA). The initializer
    /// becomes the pool admin. Called once.
    pub fn init_pool(ctx: Context<InitPool>) -> Result<()> {
        require!(
            ctx.accounts.mint.key() == MUSDC_MINT,
            LockError::MintMismatch
        );
        let pool = &mut ctx.accounts.pool;
        pool.admin = ctx.accounts.initializer.key();
        pool.mint = ctx.accounts.mint.key();
        pool.reserved_usdc = 0;
        pool.bump = ctx.bumps.pool;
        emit!(PoolInitialized {
            admin: pool.admin,
            mint: pool.mint,
        });
        Ok(())
    }

    /// Fund the pool with mUSDC from any wallet. No state change other
    /// than the token balance; reservations are accounting only.
    pub fn fund_pool(ctx: Context<FundPool>, amount: u64) -> Result<()> {
        require!(amount > 0, LockError::ZeroAmount);
        let cpi_accounts = Transfer {
            from: ctx.accounts.funder_ata.to_account_info(),
            to: ctx.accounts.pool_ata.to_account_info(),
            authority: ctx.accounts.funder.to_account_info(),
        };
        let cpi_ctx =
            CpiContext::new(ctx.accounts.token_program.to_account_info(), cpi_accounts);
        transfer(cpi_ctx, amount)?;
        emit!(PoolFunded {
            funder: ctx.accounts.funder.key(),
            amount,
        });
        Ok(())
    }

    /// Withdraw UNRESERVED mUSDC from the pool. Admin-only; reserved
    /// funds (backing open positions) can never be withdrawn.
    pub fn withdraw_pool(ctx: Context<WithdrawPool>, amount: u64) -> Result<()> {
        require!(amount > 0, LockError::ZeroAmount);
        let available = ctx
            .accounts
            .pool_ata
            .amount
            .checked_sub(ctx.accounts.pool.reserved_usdc)
            .ok_or(LockError::PoolInsufficient)?;
        require!(amount <= available, LockError::PoolInsufficient);

        let pool_bump = ctx.accounts.pool.bump;
        let pool_seeds: &[&[&[u8]]] = &[&[b"pool", &[pool_bump]]];
        let cpi_accounts = Transfer {
            from: ctx.accounts.pool_ata.to_account_info(),
            to: ctx.accounts.admin_ata.to_account_info(),
            authority: ctx.accounts.pool.to_account_info(),
        };
        let cpi_ctx = CpiContext::new_with_signer(
            ctx.accounts.token_program.to_account_info(),
            cpi_accounts,
            pool_seeds,
        );
        transfer(cpi_ctx, amount)?;
        emit!(PoolWithdrawn {
            admin: ctx.accounts.admin.key(),
            amount,
        });
        Ok(())
    }
}

/// LockRecord — BYTE-IDENTICAL to v1 (122 bytes total: 8 discriminator +
/// 32 owner + 32 market + 32 mint + 8 locked + 8 credit + 1 in-use + 1
/// bump). Do NOT reorder, add, or remove fields: locks opened under v1
/// must keep deserializing under v2.
#[account]
#[derive(InitSpace)]
pub struct LockRecord {
    pub owner: Pubkey,
    pub market: Pubkey,
    pub mint: Pubkey,
    pub locked_amount: u64,
    pub credit_amount: u64,
    pub credit_in_use: bool,
    pub bump: u8,
}

/// A position opened against one lock. One open position per lock; the
/// account is created by `open_position` and closed by `close_position`.
/// Seeds: ["position", lock_record].
#[account]
#[derive(InitSpace)]
pub struct Position {
    pub owner: Pubkey,
    pub lock_record: Pubkey,
    pub market: Pubkey,
    pub mint: Pubkey,
    pub side: u8, // 0 = long, 1 = short
    pub leverage: u16,
    pub entry_price: i64, // Pyth raw price (expo -8)
    pub entry_expo: i32,
    pub max_loss_usdc: u64, // micro-USDC, fixed at open
    pub max_win_usdc: u64,  // micro-USDC, fixed at open
    pub notional_usdc: u64, // credit * leverage, micro-USDC
    pub collateral_value_usdc: u64, // locked value at open, micro-USDC
    pub credit_usdc: u64,   // after haircut, micro-USDC
    pub reserved_usdc: u64, // == max_win_usdc, reserved from the pool
    pub deadline: i64,      // market endTs: settle by anyone after this
    pub opened_at: i64,
    pub bump: u8,
}

/// House pool state. Seeds: ["pool"]. The pool ATA (authority = this PDA)
/// holds the mUSDC; `reserved_usdc` is the sum of max wins of open
/// positions and can never be withdrawn.
#[account]
#[derive(InitSpace)]
pub struct Pool {
    pub admin: Pubkey,
    pub mint: Pubkey,
    pub reserved_usdc: u64,
    pub bump: u8,
}

#[derive(Accounts)]
#[instruction(market: Pubkey, amount: u64)]
pub struct Lock<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    pub mint: Account<'info, Mint>,
    #[account(
        init_if_needed,
        payer = owner,
        space = 8 + LockRecord::INIT_SPACE,
        seeds = [b"lock", owner.key().as_ref(), market.as_ref(), mint.key().as_ref()],
        bump
    )]
    pub lock_record: Account<'info, LockRecord>,
    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = owner
    )]
    pub user_ata: Account<'info, TokenAccount>,
    #[account(
        init_if_needed,
        payer = owner,
        associated_token::mint = mint,
        associated_token::authority = lock_record
    )]
    pub vault_ata: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(market: Pubkey, side: u8, leverage: u16, max_loss_usdc: u64, max_win_usdc: u64)]
pub struct OpenPosition<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    pub mint: Account<'info, Mint>,
    #[account(
        mut,
        seeds = [b"lock", owner.key().as_ref(), market.as_ref(), mint.key().as_ref()],
        bump = lock_record.bump,
        has_one = owner @ LockError::Unauthorized,
        constraint = lock_record.market == market @ LockError::MintMismatch,
        constraint = lock_record.mint == mint.key() @ LockError::MintMismatch
    )]
    pub lock_record: Account<'info, LockRecord>,
    #[account(
        init,
        payer = owner,
        space = 8 + Position::INIT_SPACE,
        seeds = [b"position", lock_record.key().as_ref()],
        bump
    )]
    pub position: Account<'info, Position>,
    /// CHECK: pm-AMM market account — owner, discriminator, mints,
    /// resolved flag and endTs are verified in the handler.
    pub market_account: UncheckedAccount<'info>,
    /// CHECK: Pyth sponsored SOL/USD push account — owner, discriminator,
    /// feed id, verification level, exponent, confidence and publish
    /// time are verified in the handler.
    pub pyth_push: UncheckedAccount<'info>,
    #[account(
        mut,
        seeds = [b"pool"],
        bump = pool.bump
    )]
    pub pool: Account<'info, Pool>,
    #[account(
        mut,
        associated_token::mint = pool_mint,
        associated_token::authority = pool
    )]
    pub pool_ata: Account<'info, TokenAccount>,
    pub pool_mint: Account<'info, Mint>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(market: Pubkey)]
pub struct ClosePosition<'info> {
    #[account(mut)]
    pub caller: Signer<'info>,
    /// CHECK: position owner — receives the rent refund and any USDC
    /// payout. Checked against `position.owner` in the handler via the
    /// account constraints below.
    #[account(mut)]
    pub owner: UncheckedAccount<'info>,
    pub mint: Account<'info, Mint>,
    #[account(
        mut,
        seeds = [b"lock", owner.key().as_ref(), market.as_ref(), mint.key().as_ref()],
        bump = lock_record.bump,
        constraint = lock_record.market == market @ LockError::MintMismatch,
        constraint = lock_record.mint == mint.key() @ LockError::MintMismatch,
        constraint = lock_record.owner == owner.key() @ LockError::Unauthorized
    )]
    pub lock_record: Account<'info, LockRecord>,
    #[account(
        mut,
        seeds = [b"position", lock_record.key().as_ref()],
        bump = position.bump,
        has_one = lock_record @ LockError::MintMismatch,
        constraint = position.market == market @ LockError::MintMismatch,
        constraint = position.mint == mint.key() @ LockError::MintMismatch,
        constraint = position.owner == owner.key() @ LockError::Unauthorized,
        close = owner
    )]
    pub position: Account<'info, Position>,
    /// CHECK: pm-AMM market account — verified in the handler (live path
    /// only; the settle path needs no AMM price).
    pub market_account: UncheckedAccount<'info>,
    /// CHECK: Pyth sponsored SOL/USD push account — verified in the handler.
    pub pyth_push: UncheckedAccount<'info>,
    #[account(
        mut,
        seeds = [b"pool"],
        bump = pool.bump
    )]
    pub pool: Account<'info, Pool>,
    #[account(
        mut,
        associated_token::mint = pool_mint,
        associated_token::authority = pool
    )]
    pub pool_ata: Account<'info, TokenAccount>,
    pub pool_mint: Account<'info, Mint>,
    #[account(
        init_if_needed,
        payer = caller,
        associated_token::mint = pool_mint,
        associated_token::authority = owner
    )]
    pub owner_payout_ata: Account<'info, TokenAccount>,
    #[account(
        init_if_needed,
        payer = caller,
        associated_token::mint = mint,
        associated_token::authority = pool
    )]
    pub pool_outcome_ata: Account<'info, TokenAccount>,
    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = lock_record
    )]
    pub vault_ata: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(market: Pubkey, amount: u64)]
pub struct Release<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    pub mint: Account<'info, Mint>,
    #[account(
        mut,
        seeds = [b"lock", owner.key().as_ref(), market.as_ref(), mint.key().as_ref()],
        bump = lock_record.bump,
        has_one = owner @ LockError::Unauthorized,
        constraint = lock_record.market == market @ LockError::MintMismatch,
        constraint = lock_record.mint == mint.key() @ LockError::MintMismatch
    )]
    pub lock_record: Account<'info, LockRecord>,
    /// CHECK: position PDA for this lock. Must be passed (the PDA address
    /// is derived in the handler) and must hold no data: a live position
    /// account blocks the release. Data-emptiness (not lamports) is the
    /// check, so a dust transfer to the PDA cannot grief the owner.
    pub position: UncheckedAccount<'info>,
    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = owner
    )]
    pub user_ata: Account<'info, TokenAccount>,
    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = lock_record
    )]
    pub vault_ata: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct InitPool<'info> {
    #[account(mut)]
    pub initializer: Signer<'info>,
    #[account(
        init,
        payer = initializer,
        space = 8 + Pool::INIT_SPACE,
        seeds = [b"pool"],
        bump
    )]
    pub pool: Account<'info, Pool>,
    #[account(
        init_if_needed,
        payer = initializer,
        associated_token::mint = mint,
        associated_token::authority = pool
    )]
    pub pool_ata: Account<'info, TokenAccount>,
    pub mint: Account<'info, Mint>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(amount: u64)]
pub struct FundPool<'info> {
    #[account(mut)]
    pub funder: Signer<'info>,
    #[account(
        mut,
        seeds = [b"pool"],
        bump = pool.bump
    )]
    pub pool: Account<'info, Pool>,
    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = pool
    )]
    pub pool_ata: Account<'info, TokenAccount>,
    pub mint: Account<'info, Mint>,
    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = funder
    )]
    pub funder_ata: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
#[instruction(amount: u64)]
pub struct WithdrawPool<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(
        mut,
        seeds = [b"pool"],
        bump = pool.bump,
        has_one = admin @ LockError::Unauthorized
    )]
    pub pool: Account<'info, Pool>,
    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = pool
    )]
    pub pool_ata: Account<'info, TokenAccount>,
    pub mint: Account<'info, Mint>,
    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = admin
    )]
    pub admin_ata: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

/// Raw view of a pm-AMM Market account, parsed from bytes. Field offsets
/// verified against the live traction market account on devnet (discriminator
/// dbbed53700e3c69a, endTs 1796763609, yesMint DHfoYjhkg...).
struct MarketView {
    end_ts: i64,
    l_zero: u128,
    reserve_yes: u128,
    reserve_no: u128,
    last_accrual_ts: i64,
    resolved: bool,
    yes_mint: Pubkey,
    no_mint: Pubkey,
}

fn parse_market(data: &[u8]) -> Result<MarketView> {
    require!(data.len() >= 443, LockError::InvalidMarketAccount);
    require!(
        data[0..8] == MARKET_DISCRIMINATOR[..],
        LockError::InvalidMarketAccount
    );
    let yes_mint = Pubkey::new_from_array(
        data[80..112]
            .try_into()
            .map_err(|_| LockError::InvalidMarketAccount)?,
    );
    let no_mint = Pubkey::new_from_array(
        data[112..144]
            .try_into()
            .map_err(|_| LockError::InvalidMarketAccount)?,
    );
    let end_ts = i64::from_le_bytes(
        data[184..192]
            .try_into()
            .map_err(|_| LockError::InvalidMarketAccount)?,
    );
    let l_zero = u128::from_le_bytes(
        data[192..208]
            .try_into()
            .map_err(|_| LockError::InvalidMarketAccount)?,
    );
    let reserve_yes = u128::from_le_bytes(
        data[208..224]
            .try_into()
            .map_err(|_| LockError::InvalidMarketAccount)?,
    );
    let reserve_no = u128::from_le_bytes(
        data[224..240]
            .try_into()
            .map_err(|_| LockError::InvalidMarketAccount)?,
    );
    let last_accrual_ts = i64::from_le_bytes(
        data[240..248]
            .try_into()
            .map_err(|_| LockError::InvalidMarketAccount)?,
    );
    let resolved = data[312] != 0;
    Ok(MarketView {
        end_ts,
        l_zero,
        reserve_yes,
        reserve_no,
        last_accrual_ts,
        resolved,
        yes_mint,
        no_mint,
    })
}

/// Live token price from the market reserves, same curve as the pm-AMM SDK:
/// price_yes = Phi((reserve_no - reserve_yes) / l_eff), where
/// l_eff = l_zero * sqrt(end_ts - now) and reserves are scaled by
/// l_eff / l_last. l_zero and reserves are I80F48 fixed point (divide
/// by 2^48). Verified against the SDK's marketState on the live traction
/// market (price 0.985 vs SDK 0.980 at different read times).
fn amm_price(mkt: &MarketView, now: i64, is_yes: bool) -> Result<f64> {
    const SCALE: f64 = 281_474_976_710_656.0; // 2^48
    let l_zero = mkt.l_zero as f64 / SCALE;
    require!(l_zero > 0.0, LockError::InvalidPrice);
    let l_eff = l_zero * ((mkt.end_ts - now).max(1) as f64).sqrt();
    let l_last = l_zero * ((mkt.end_ts - mkt.last_accrual_ts).max(1) as f64).sqrt();
    let scale = if l_last > 0.0 { l_eff / l_last } else { 0.0 };
    let x = mkt.reserve_yes as f64 / SCALE * scale;
    let y = mkt.reserve_no as f64 / SCALE * scale;
    require!(l_eff > 0.0, LockError::InvalidPrice);
    let z = ((y - x) / l_eff).clamp(-8.0, 8.0);
    let p_yes = capital_phi(z);
    Ok(if is_yes { p_yes } else { 1.0 - p_yes })
}

/// Standard normal CDF, Abramowitz–Stegun erf polynomial — the same
/// approximation the pm-AMM SDK's `capitalPhi` uses (abs error ~1.5e-7).
fn capital_phi(z: f64) -> f64 {
    let a1 = 0.254829592f64;
    let a2 = -0.284496736f64;
    let a3 = 1.421413741f64;
    let a4 = -1.453152027f64;
    let a5 = 1.061405429f64;
    let p = 0.3275911f64;
    let sign = if z < 0.0 { -1.0 } else { 1.0 };
    let x = z.abs() / std::f64::consts::SQRT_2;
    let t = 1.0 / (1.0 + p * x);
    let erf = 1.0 - ((((a5 * t + a4) * t + a3) * t + a2) * t + a1) * t * (-x * x).exp();
    0.5 * (1.0 + sign * erf)
}

/// Effective haircut in basis points: 30% base + the expiry ramp the app
/// has always shown (0% beyond 24h, +30% at 1h, +50% at expiry), capped
/// at 90%. Integer math, exactly matching `src/lib/risk.ts`.
fn effective_haircut_bps(seconds_left: i64) -> u64 {
    let add_on: u64 = if seconds_left > 86_400 {
        0
    } else if seconds_left > 3_600 {
        3_000 * (86_400 - seconds_left) as u64 / 82_800
    } else {
        3_000 + 2_000 * (3_600 - seconds_left).max(0) as u64 / 3_600
    };
    core::cmp::min(MAX_HAIRCUT_BPS, BASE_HAIRCUT_BPS + add_on)
}

/// Parse and verify the Pyth sponsored push account. Returns (price, expo).
/// Checks: owner is the Pyth Receiver program, discriminator, feed id,
/// verification level 1 (Full), exponent -8, price > 0, confidence <= 1%
/// of price, publish time within `max_age` (and not from the future).
/// No VAA, no Hermes key, no caller-supplied price: the price is canonical
/// on-chain state.
fn parse_pyth(data: &[u8], max_age: i64, now: i64) -> Result<(i64, i32)> {
    require!(data.len() >= 101, LockError::InvalidPythAccount);
    require!(
        data[0..8] == PYTH_DISCRIMINATOR[..],
        LockError::InvalidPythAccount
    );
    require!(data[40] == 1, LockError::InvalidPythAccount);
    require!(
        data[41..73] == PYTH_FEED_ID[..],
        LockError::InvalidPythAccount
    );
    let price = i64::from_le_bytes(
        data[73..81]
            .try_into()
            .map_err(|_| LockError::InvalidPythAccount)?,
    );
    let conf = u64::from_le_bytes(
        data[81..89]
            .try_into()
            .map_err(|_| LockError::InvalidPythAccount)?,
    );
    let expo = i32::from_le_bytes(
        data[89..93]
            .try_into()
            .map_err(|_| LockError::InvalidPythAccount)?,
    );
    let publish = i64::from_le_bytes(
        data[93..101]
            .try_into()
            .map_err(|_| LockError::InvalidPythAccount)?,
    );
    require!(expo == -8, LockError::InvalidPythAccount);
    require!(price > 0, LockError::PythPriceInvalid);
    require!(
        conf.checked_mul(100).map(|c| c <= price as u64).unwrap_or(false),
        LockError::PythPriceInvalid
    );
    require!(publish <= now + 30, LockError::PythPriceStale);
    require!(now - publish <= max_age, LockError::PythPriceStale);
    Ok((price, expo))
}

#[event]
pub struct Locked {
    pub owner: Pubkey,
    pub market: Pubkey,
    pub mint: Pubkey,
    pub amount: u64,
    pub locked_amount: u64,
}

#[event]
pub struct PositionOpened {
    pub owner: Pubkey,
    pub market: Pubkey,
    pub mint: Pubkey,
    pub side: u8,
    pub leverage: u16,
    pub entry_price: i64,
    pub max_loss_usdc: u64,
    pub max_win_usdc: u64,
    pub notional_usdc: u64,
    pub credit_usdc: u64,
    pub collateral_value_usdc: u64,
}

#[event]
pub struct PositionClosed {
    pub owner: Pubkey,
    pub market: Pubkey,
    pub mint: Pubkey,
    pub payout_usdc: u64,
    pub tokens_to_pool: u64,
    pub pnl_usdc: i64,
}

#[event]
pub struct Released {
    pub owner: Pubkey,
    pub market: Pubkey,
    pub mint: Pubkey,
    pub amount: u64,
    pub locked_amount: u64,
}

#[event]
pub struct PoolInitialized {
    pub admin: Pubkey,
    pub mint: Pubkey,
}

#[event]
pub struct PoolFunded {
    pub funder: Pubkey,
    pub amount: u64,
}

#[event]
pub struct PoolWithdrawn {
    pub admin: Pubkey,
    pub amount: u64,
}

#[error_code]
pub enum LockError {
    #[msg("Credit from this lock is in use; close positions before releasing")]
    CreditInUse,
    #[msg("Release amount exceeds the locked amount")]
    InsufficientLocked,
    #[msg("Signer is not the lock owner")]
    Unauthorized,
    #[msg("Market or mint does not match the lock record")]
    MintMismatch,
    #[msg("Amount must be greater than zero")]
    ZeroAmount,
    #[msg("Arithmetic overflow")]
    Overflow,
    #[msg("A position is already open for this lock")]
    PositionOpen,
    #[msg("Pool cannot cover this position's max win")]
    PoolInsufficient,
    #[msg("Max win exceeds the $5 per-position cap")]
    MaxWinTooLarge,
    #[msg("Max loss exceeds the credit from this lock")]
    MaxLossExceedsCredit,
    #[msg("Side must be 0 (long) or 1 (short)")]
    InvalidSide,
    #[msg("Leverage must be between 1x and 20x")]
    InvalidLeverage,
    #[msg("Not a pm-AMM market account")]
    InvalidMarketAccount,
    #[msg("Market is resolved")]
    MarketResolved,
    #[msg("Market has expired")]
    MarketExpired,
    #[msg("Not a valid Pyth push account")]
    InvalidPythAccount,
    #[msg("Pyth price is stale")]
    PythPriceStale,
    #[msg("Pyth price is invalid")]
    PythPriceInvalid,
    #[msg("Computed collateral price is invalid")]
    InvalidPrice,
    #[msg("Pool balance is below the payout")]
    InsufficientPoolBalance,
}
