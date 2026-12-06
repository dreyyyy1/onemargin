use anchor_lang::prelude::*;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{transfer, Mint, Token, TokenAccount, Transfer};

declare_id!("Dx9CMximt4CCZP3y6t2xutbcYeX3sNufQhWZvxwsGJg1");

/// OneMargin lock program.
///
/// Locks pm-AMM outcome tokens (YES/NO, standard SPL tokens) in a per-user,
/// per-market, per-mint PDA vault so they cannot be sold while margin credit
/// derived from them is in use.
///
/// - `lock` moves tokens from the user's ATA into a PDA-owned vault ATA and
///   records the locked amount in a LockRecord PDA.
/// - `set_credit_in_use` records (user-attested, since preview positions are
///   off-chain) that credit from this lock currently backs open positions.
/// - `release` carries the exact market + mint (via PDA seeds) and amount;
///   the program refuses if credit is in use, if the amount exceeds the
///   locked amount, or if the signer is not the lock owner. No server key
///   exists anywhere in this flow: only the program PDA can move vault funds,
///   and only back to the lock owner.
///
/// Valuation (live AMM price x fixed 30% haircut + expiry add-on) stays
/// client-side, exactly as in the current app. This program only enforces
/// custody and the release rules.
#[program]
pub mod onemargin_lock {
    use super::*;

    /// Transfer `amount` of `mint` from the user's ATA into the lock vault
    /// ATA and add it to the LockRecord. Creates the record and vault ATA on
    /// first use.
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

    /// Mark whether margin credit from this lock is currently in use (backing
    /// open preview positions). Preview positions live off-chain, so this is
    /// user-attested on-chain state — but while it is set, the program itself
    /// refuses any release.
    pub fn set_credit_in_use(
        ctx: Context<SetCreditInUse>,
        market: Pubkey,
        in_use: bool,
        credit_amount: u64,
    ) -> Result<()> {
        let record = &mut ctx.accounts.lock_record;
        record.credit_in_use = in_use;
        record.credit_amount = if in_use { credit_amount } else { 0 };
        emit!(CreditInUseSet {
            owner: record.owner,
            market,
            mint: record.mint,
            in_use,
            credit_amount: record.credit_amount,
        });
        Ok(())
    }

    /// Release exactly `amount` of the lock's mint back to the owner.
    /// Refuses while credit is in use, if `amount` exceeds the locked
    /// amount, or if the signer/market/mint do not match the LockRecord.
    /// Closes the record (rent refunded to owner) when fully released.
    pub fn release(ctx: Context<Release>, market: Pubkey, amount: u64) -> Result<()> {
        require!(amount > 0, LockError::ZeroAmount);
        require!(
            !ctx.accounts.lock_record.credit_in_use,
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
}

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
#[instruction(market: Pubkey)]
pub struct SetCreditInUse<'info> {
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

#[event]
pub struct Locked {
    pub owner: Pubkey,
    pub market: Pubkey,
    pub mint: Pubkey,
    pub amount: u64,
    pub locked_amount: u64,
}

#[event]
pub struct CreditInUseSet {
    pub owner: Pubkey,
    pub market: Pubkey,
    pub mint: Pubkey,
    pub in_use: bool,
    pub credit_amount: u64,
}

#[event]
pub struct Released {
    pub owner: Pubkey,
    pub market: Pubkey,
    pub mint: Pubkey,
    pub amount: u64,
    pub locked_amount: u64,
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
}
