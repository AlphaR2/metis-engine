//! The in-play stage: a pm-AMM market (Paradigm's dynamic pm-AMM, sparkfun-labs' program) opened at
//! kickoff for every Metis market, priced at the pool's closing odds, and resolved after full time
//! from the same two-reporter oracle settlement. `tools/inplay-keeper` opens and resolves them; this
//! module reads them and builds the user's trades and claims.
//!
//! The link is deterministic: the pm-AMM market id is the first six bytes of the Metis market's
//! address (big-endian), so its PDA follows from the Metis market alone - no registry. Anyone could
//! create a pm-AMM market at that PDA first, so a linked market is trusted only if its `authority`
//! is the configured keeper and its collateral is the pool's own quote mint.
//!
//! Account layout and instruction encoding follow the program's published IDL
//! (`@pm-amm/sdk` 0.2.0, `src/idl/pm_amm.json`). Prices and quotes use the same float maths as the
//! SDK's `math` module: P = Phi((y - x) / L_eff), L_eff = L0 * sqrt(T - t), t in seconds, reserves
//! and L0 in I80F48 micro-units. Quotes are for display and slippage floors only; the program
//! computes the real fill and enforces `min_output`.

use std::collections::HashMap;

use metis_core::amm::state::Market;
use rust_decimal::Decimal;
use solana_pubkey::Pubkey;

use crate::{
    errors::AdapterError,
    models::{
        execution::{BuyIntent, ClaimIntent, CostLine, IntentKind, OrderPreview, SellIntent, TransactionCost, UnsignedTransaction, claim_ref},
        position::{Position, PositionState},
    },
    utils::{
        solana_tx::{AccountMeta, COMPUTE_BUDGET_PROGRAM, Instruction, TOKEN_PROGRAM},
        time::now_unix,
    },
};

use super::{
    orders::{ASSUMED_BLOCKHASH_SECS, create_ata_idempotent, parse_key},
    service::{MetisAdapter, action_ref, parse_position_ref},
    view::{ID_YES, associated_token_account, payout_atoms, secondary_open, side_name, to_atoms, usdc},
};

/// pm-AMM's program, the same id on devnet and mainnet.
pub const PMAMM_PROGRAM_ID: Pubkey = Pubkey::from_str_const("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
/// Receives half of pm-AMM's 2% swap fee; its token account must exist for a swap.
pub const PMAMM_PROTOCOL_DAO: Pubkey = Pubkey::from_str_const("4qXyczAr5DuBVaHUwmZT5Xt6hgQ6RwqBYcFGtrv8QEph");
/// pm-AMM's swap fee on the USDC leg.
pub const PMAMM_SWAP_FEE_BPS: u64 = 200;

const MARKET_DISCRIMINATOR: [u8; 8] = [219, 190, 213, 55, 0, 227, 198, 154];
const SWAP: [u8; 8] = [248, 198, 158, 145, 225, 117, 135, 200];
const CLAIM_WINNINGS: [u8; 8] = [161, 215, 24, 59, 14, 236, 242, 221];
/// Fields end at byte 429 (8-byte discriminator included); the account is allocated larger.
const MARKET_MIN_LEN: usize = 429;

/// `SwapDirection` variants, in IDL order.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Direction {
    UsdcToYes = 0,
    UsdcToNo = 1,
}

/// The pm-AMM market id linked to a Metis market.
pub fn inplay_market_id(metis_market: &Pubkey) -> u64 {
    metis_market.as_ref()[..6].iter().fold(0u64, |n, b| n * 256 + u64::from(*b))
}

fn pda(seeds: &[&[u8]]) -> Pubkey {
    Pubkey::find_program_address(seeds, &PMAMM_PROGRAM_ID).0
}

/// The pm-AMM market account linked to a Metis market.
pub fn inplay_market_address(metis_market: &Pubkey) -> Pubkey {
    pda(&[b"market", &inplay_market_id(metis_market).to_le_bytes()])
}

pub fn yes_mint(market: &Pubkey) -> Pubkey {
    pda(&[b"yes_mint", market.as_ref()])
}

pub fn no_mint(market: &Pubkey) -> Pubkey {
    pda(&[b"no_mint", market.as_ref()])
}

#[cfg_attr(not(test), allow(dead_code))]
pub fn market_vault(market: &Pubkey) -> Pubkey {
    pda(&[b"vault", market.as_ref()])
}

/// The fields of a pm-AMM `Market` this service uses.
#[derive(Debug, Clone, PartialEq)]
pub struct InplayMarket {
    pub authority: Pubkey,
    pub collateral_mint: Pubkey,
    pub yes_mint: Pubkey,
    pub no_mint: Pubkey,
    pub vault: Pubkey,
    pub start_ts: i64,
    pub end_ts: i64,
    /// L0 and the reserves, converted from I80F48 micro-units.
    pub l_zero: f64,
    pub reserve_yes: f64,
    pub reserve_no: f64,
    /// When the program last shrank the reserves to the clock (`accrue`). The stored reserves are
    /// as of this moment; every swap first shrinks them to `now`, so a quote must do the same.
    pub last_accrual_ts: i64,
    pub resolved: bool,
    /// 0 = YES, 1 = NO; meaningful once `resolved`.
    pub winning_side: u8,
    pub initial_price_bps: u16,
}

fn pubkey_at(data: &[u8], at: usize) -> Pubkey {
    Pubkey::new_from_array(data[at..at + 32].try_into().expect("32 bytes"))
}

fn i64_at(data: &[u8], at: usize) -> i64 {
    i64::from_le_bytes(data[at..at + 8].try_into().expect("8 bytes"))
}

/// I80F48 stored as a little-endian u128 -> f64.
fn fixed_at(data: &[u8], at: usize) -> f64 {
    let raw = u128::from_le_bytes(data[at..at + 16].try_into().expect("16 bytes"));
    (raw >> 48) as f64 + (raw & ((1u128 << 48) - 1)) as f64 / (1u64 << 48) as f64
}

/// Decodes a pm-AMM `Market` account, or `None` if the bytes aren't one.
pub fn decode_inplay_market(data: &[u8]) -> Option<InplayMarket> {
    if data.len() < MARKET_MIN_LEN || data[..8] != MARKET_DISCRIMINATOR {
        return None;
    }
    Some(InplayMarket {
        authority: pubkey_at(data, 8),
        collateral_mint: pubkey_at(data, 48),
        yes_mint: pubkey_at(data, 80),
        no_mint: pubkey_at(data, 112),
        vault: pubkey_at(data, 144),
        start_ts: i64_at(data, 176),
        end_ts: i64_at(data, 184),
        l_zero: fixed_at(data, 192),
        reserve_yes: fixed_at(data, 208),
        reserve_no: fixed_at(data, 224),
        last_accrual_ts: i64_at(data, 240),
        resolved: data[312] != 0,
        // pm-AMM stores the winner as 1 = YES, 2 = NO (0 before resolution); ours is 0 = YES, 1 = NO.
        winning_side: match data[313] { 1 => 0, 2 => 1, _ => u8::MAX },
        initial_price_bps: u16::from_le_bytes([data[379], data[380]]),
    })
}

// ----- pricing (ported from @pm-amm/sdk/math) -----

fn phi(z: f64) -> f64 {
    (-z * z / 2.0).exp() / (2.0 * std::f64::consts::PI).sqrt()
}

/// Standard normal CDF, Abramowitz-Stegun 7.1.26 - the SDK's own approximation, kept identical.
fn capital_phi(z: f64) -> f64 {
    if z < -8.0 {
        return 0.0;
    }
    if z > 8.0 {
        return 1.0;
    }
    let (a1, a2, a3, a4, a5, p) = (0.254829592, -0.284496736, 1.421413741, -1.453152027, 1.061405429, 0.3275911);
    let sign = if z < 0.0 { -1.0 } else { 1.0 };
    let x = z.abs() / std::f64::consts::SQRT_2;
    let t = 1.0 / (1.0 + p * x);
    let erf = 1.0 - ((((a5 * t + a4) * t + a3) * t + a2) * t + a1) * t * (-x * x).exp();
    0.5 * (1.0 + sign * erf)
}

/// Reserve on one side, given the other side's target, on the invariant for liquidity `l_eff`.
fn solve_other(target: f64, l_eff: f64) -> f64 {
    let (mut lo, mut hi) = (-6.0f64, 6.0f64);
    for _ in 0..60 {
        let mid = (lo + hi) / 2.0;
        if l_eff * (mid * capital_phi(mid) + phi(mid)) < target {
            lo = mid;
        } else {
            hi = mid;
        }
    }
    let u = (lo + hi) / 2.0;
    l_eff * (u * capital_phi(u) + phi(u) - u)
}

impl InplayMarket {
    /// Liquidity right now: it decays as the square root of the time left.
    pub fn l_eff(&self, now: i64) -> f64 {
        self.l_zero * ((self.end_ts - now).max(0) as f64).sqrt()
    }

    /// Trading is open until `end_ts`, and never after resolution.
    pub fn trading(&self, now: i64) -> bool {
        !self.resolved && now < self.end_ts && self.l_eff(now) > 0.0
    }

    /// The YES price in (0, 1).
    pub fn price_yes(&self, now: i64) -> f64 {
        let l = self.l_eff(now);
        if l <= 0.0 {
            return f64::from(self.initial_price_bps) / 10_000.0;
        }
        capital_phi((self.reserve_no - self.reserve_yes) / l)
    }

    /// The reserves as the program will see them at `now`. As time passes the program shrinks
    /// both reserves in proportion to L_eff (releasing the difference to the LPs), and it does so
    /// at the start of every swap, so a quote from the stored reserves would promise too much and
    /// the swap would fail its slippage check. A clock behind the chain's is treated as no time
    /// passed; one ahead shrinks a little more, which only makes the quote cautious.
    fn reserves_at(&self, now: i64) -> (f64, f64) {
        let (then, l_now) = (self.l_eff(self.last_accrual_ts.max(self.start_ts)), self.l_eff(now));
        if then <= 0.0 || l_now >= then {
            return (self.reserve_yes, self.reserve_no);
        }
        let k = l_now / then;
        (self.reserve_yes * k, self.reserve_no * k)
    }

    /// Outcome tokens (micro-units, each paying 1 USDC if it wins) for `amount_in` micro-USDC,
    /// after pm-AMM's 2% fee. `None` when closed or the amount buys nothing.
    pub fn quote_buy(&self, direction: Direction, amount_in: u64, now: i64) -> Option<u64> {
        let l = self.l_eff(now);
        if !self.trading(now) || amount_in == 0 || l <= 0.0 {
            return None;
        }
        let (reserve_yes, reserve_no) = self.reserves_at(now);
        let net = amount_in as f64 * (10_000 - PMAMM_SWAP_FEE_BPS) as f64 / 10_000.0;
        let out = match direction {
            Direction::UsdcToYes => {
                let y_new = reserve_no + net;
                net + (reserve_yes - solve_other(y_new, l))
            }
            Direction::UsdcToNo => {
                let x_new = reserve_yes + net;
                net + (reserve_no - solve_other(x_new, l))
            }
        };
        (out.is_finite() && out >= 1.0).then(|| out.floor() as u64)
    }

    /// The smallest spend (micro-USDC) that buys at least `tokens` outcome tokens, for a hedge that
    /// locks a payout in. `None` if the market can't supply that many.
    pub fn cost_to_buy(&self, direction: Direction, tokens: u64, now: i64) -> Option<u64> {
        if tokens == 0 {
            return Some(0);
        }
        let (mut lo, mut hi) = (0u64, tokens.saturating_mul(4).max(1));
        if self.quote_buy(direction, hi, now)? < tokens {
            return None;
        }
        while hi - lo > 1 {
            let mid = lo + (hi - lo) / 2;
            if self.quote_buy(direction, mid, now).unwrap_or(0) >= tokens {
                hi = mid;
            } else {
                lo = mid;
            }
        }
        Some(hi)
    }
}

// ----- instructions -----

fn meta(pubkey: &Pubkey, signer: bool, writable: bool) -> AccountMeta {
    AccountMeta { pubkey: pubkey.to_bytes(), is_signer: signer, is_writable: writable }
}

/// The token accounts a swap or claim touches, which must exist first:
/// (owner, ata, mint) for the trader's YES, NO and collateral, the DAO's and the authority's collateral.
pub fn swap_token_accounts(wallet: &Pubkey, market: &InplayMarket) -> Vec<(Pubkey, Pubkey, Pubkey)> {
    let c = market.collateral_mint;
    let mut out = vec![
        (*wallet, associated_token_account(wallet, &market.yes_mint), market.yes_mint),
        (*wallet, associated_token_account(wallet, &market.no_mint), market.no_mint),
        (*wallet, associated_token_account(wallet, &c), c),
        (PMAMM_PROTOCOL_DAO, associated_token_account(&PMAMM_PROTOCOL_DAO, &c), c),
    ];
    if market.authority != *wallet {
        out.push((market.authority, associated_token_account(&market.authority, &c), c));
    }
    out
}

/// `swap(direction, amount_in, min_output)`: buy YES or NO with collateral.
pub fn swap_instruction(wallet: &Pubkey, address: &Pubkey, market: &InplayMarket, direction: Direction, amount_in: u64, min_output: u64) -> Instruction {
    let c = market.collateral_mint;
    let mut data = SWAP.to_vec();
    data.push(direction as u8);
    data.extend_from_slice(&amount_in.to_le_bytes());
    data.extend_from_slice(&min_output.to_le_bytes());
    Instruction {
        program_id: PMAMM_PROGRAM_ID.to_bytes(),
        accounts: vec![
            meta(wallet, true, true),
            meta(address, false, true),
            meta(&c, false, false),
            meta(&market.yes_mint, false, true),
            meta(&market.no_mint, false, true),
            meta(&market.vault, false, true),
            meta(&associated_token_account(wallet, &c), false, true),
            meta(&associated_token_account(wallet, &market.yes_mint), false, true),
            meta(&associated_token_account(wallet, &market.no_mint), false, true),
            meta(&associated_token_account(&PMAMM_PROTOCOL_DAO, &c), false, true),
            meta(&associated_token_account(&market.authority, &c), false, true),
            meta(&Pubkey::from_str_const(TOKEN_PROGRAM), false, false),
        ],
        data,
    }
}

/// `claim_winnings(amount)`: redeems the wallet's whole winning balance. The amount is ignored
/// on-chain; 1 is what the SDK sends.
pub fn claim_instruction(wallet: &Pubkey, address: &Pubkey, market: &InplayMarket) -> Instruction {
    let c = market.collateral_mint;
    let mut data = CLAIM_WINNINGS.to_vec();
    data.extend_from_slice(&1u64.to_le_bytes());
    Instruction {
        program_id: PMAMM_PROGRAM_ID.to_bytes(),
        accounts: vec![
            meta(wallet, true, true),
            meta(address, false, false),
            meta(&c, false, false),
            meta(&market.yes_mint, false, true),
            meta(&market.no_mint, false, true),
            meta(&market.vault, false, true),
            meta(&associated_token_account(wallet, &market.yes_mint), false, true),
            meta(&associated_token_account(wallet, &market.no_mint), false, true),
            meta(&associated_token_account(wallet, &c), false, true),
            meta(&Pubkey::from_str_const(TOKEN_PROGRAM), false, false),
        ],
        data,
    }
}

// ----- the adapter side: reading, routing, building -----

/// pm-AMM swaps are heavy (normal CDF on-chain); this is the budget its own SDK asks for.
const SWAP_COMPUTE_UNITS: u32 = 1_400_000;
/// Default floor on a buy when the caller gives none: the quote less this much.
const DEFAULT_SLIPPAGE_BPS: u64 = 200;
/// Extra spend on a hedge so a small price move before it lands still buys the full lock.
const HEDGE_BUFFER_BPS: u64 = 100;

fn compute_limit(units: u32) -> Instruction {
    let mut data = vec![2u8];
    data.extend_from_slice(&units.to_le_bytes());
    Instruction { program_id: Pubkey::from_str_const(COMPUTE_BUDGET_PROGRAM).to_bytes(), accounts: vec![], data }
}

fn direction_for(side: usize) -> Direction {
    if side == ID_YES { Direction::UsdcToYes } else { Direction::UsdcToNo }
}

/// What the market page shows about the in-play stage.
pub fn inplay_json(address: &Pubkey, m: &InplayMarket, now: i64) -> serde_json::Value {
    let yes = m.price_yes(now);
    serde_json::json!({
        "venue": "pm-amm",
        "program": PMAMM_PROGRAM_ID.to_string(),
        "market": address.to_string(),
        "authority": m.authority.to_string(),
        "yes_price": format!("{yes:.4}"),
        "no_price": format!("{:.4}", 1.0 - yes),
        "end_ts": m.end_ts,
        "trading": m.trading(now),
        "resolved": m.resolved,
        "winning_side": m.resolved.then(|| side_name(m.winning_side as usize)),
    })
}

/// The hedge that cashes out a pool position: buy enough of the other side in-play that the
/// position pays the same whichever side wins.
pub struct Hedge {
    pub direction: Direction,
    /// What the pool position pays if it wins, which the hedge's tokens match.
    pub lock_atoms: u64,
    /// What the hedge costs now, buffer included.
    pub spend_atoms: u64,
}

impl Hedge {
    /// What the holder is left with at full time, after paying for the hedge.
    pub fn net_atoms(&self) -> i128 {
        self.lock_atoms as i128 - self.spend_atoms as i128
    }
}

pub fn plan_hedge(pool: &Market, side: usize, shares: u64, m: &InplayMarket, now: i64) -> Option<Hedge> {
    let lock_atoms = payout_atoms(pool, side, shares)?;
    let direction = direction_for(1 - side);
    let cost = m.cost_to_buy(direction, lock_atoms, now)?;
    let spend_atoms = cost + cost * HEDGE_BUFFER_BPS / 10_000;
    Some(Hedge { direction, lock_atoms, spend_atoms })
}

impl MetisAdapter {
    /// The in-play market linked to a Metis market, if there is one and it is trustworthy: created
    /// by the configured keeper and settled in the pool's own quote mint.
    pub(super) async fn inplay_of(&self, metis: &Pubkey, pool: &Market) -> Result<Option<(Pubkey, InplayMarket)>, AdapterError> {
        let Some(authority) = self.settings.inplay_authority else { return Ok(None) };
        let address = inplay_market_address(metis);
        let Some(data) = self.rpc.account(&address).await? else { return Ok(None) };
        Ok(decode_inplay_market(&data)
            .filter(|m| m.authority == authority && m.collateral_mint.to_bytes() == pool.quote_mint.to_bytes())
            .map(|m| (address, m)))
    }

    fn swap_transaction_parts(&self, wallet: &Pubkey, address: &Pubkey, m: &InplayMarket, direction: Direction, amount_in: u64, min_output: u64) -> Vec<Instruction> {
        let mut ixs = vec![compute_limit(SWAP_COMPUTE_UNITS)];
        for (owner, ata, mint) in swap_token_accounts(wallet, m) {
            ixs.push(create_ata_idempotent(wallet, &ata, &owner, &mint));
        }
        ixs.push(swap_instruction(wallet, address, m, direction, amount_in, min_output));
        ixs
    }

    /// Buys YES or NO in-play: one pm-AMM swap, paid in the pool's own stablecoin.
    pub(super) async fn build_buy_inplay(
        &self,
        intent: &BuyIntent,
        side: usize,
        wallet: &Pubkey,
        deposit: u64,
        metis: &Pubkey,
        address: &Pubkey,
        m: &InplayMarket,
    ) -> Result<UnsignedTransaction, AdapterError> {
        let now = now_unix();
        let direction = direction_for(side);
        let out = m
            .quote_buy(direction, deposit, now)
            .ok_or_else(|| AdapterError::InvalidRequest("the in-play market is closed, or that amount buys nothing".to_string()))?;
        // Each in-play token pays exactly $1 if it wins, so the caller's floor (in payout terms) is
        // already in tokens.
        let (min_output, max_slippage_bps) = match intent.min_shares_out.and_then(to_atoms) {
            Some(floor) if floor > 0 => {
                let floor = floor.min(out);
                (floor, Some(((out - floor) as i64 * 10_000) / out as i64))
            }
            _ => (out - out * DEFAULT_SLIPPAGE_BPS / 10_000, Some(DEFAULT_SLIPPAGE_BPS as i64)),
        };
        let ixs = self.swap_transaction_parts(wallet, address, m, direction, deposit, min_output);
        let (transaction, last_valid_block_height) = self.finish(wallet, ixs).await?;
        let fee = deposit * PMAMM_SWAP_FEE_BPS / 10_000;
        let payout = usdc(out);
        Ok(UnsignedTransaction {
            venue_id: "metis".to_string(),
            kind: IntentKind::BuyShares,
            transaction,
            venue_ref: action_ref("inplay", metis, &intent.wallet),
            expires_at: now + ASSUMED_BLOCKHASH_SECS,
            required_signers: vec![intent.wallet.clone()],
            last_valid_block_height: Some(last_valid_block_height),
            cost: TransactionCost {
                total_usdc: intent.amount_usdc,
                lines: vec![
                    CostLine {
                        label: "Bought in-play (pm-AMM)".to_string(),
                        amount_usdc: usdc(deposit - fee),
                        note: Some("live market, always priced; settled by the same oracle as the pool".to_string()),
                    },
                    CostLine { label: "pm-AMM fee".to_string(), amount_usdc: usdc(fee), note: Some("2%, paid to pm-AMM and the market's keeper".to_string()) },
                ],
            },
            preview: Some(OrderPreview {
                contracts: Some(payout.to_string()),
                avg_price_usdc: Some((usdc(deposit) / payout).round_dp(6)),
                payout_if_win_usdc: Some(payout),
                slippage_bps: None,
                max_slippage_bps,
            }),
        })
    }

    /// Cashes out a pool position in-play: buys the other side so the position pays the same
    /// whichever side wins. Needs USDC for the hedge; returns the locked amount at full time.
    pub(super) async fn build_hedge(&self, intent: &SellIntent) -> Result<Option<UnsignedTransaction>, AdapterError> {
        let wallet = parse_key("wallet", &intent.wallet)?;
        let Some((metis, side)) = parse_position_ref(&intent.venue_ref) else { return Ok(None) };
        let (_, pool, _) = self.load_market(&metis.to_string()).await?;
        let now = now_unix();
        if !secondary_open(&pool, now) {
            return Ok(None);
        }
        let Some((address, m)) = self.inplay_of(&metis, &pool).await?.filter(|(_, m)| m.trading(now)) else { return Ok(None) };
        let held = self.holding(&wallet, &metis, side).await?;
        let Some(hedge) = plan_hedge(&pool, side, held, &m, now).filter(|h| h.net_atoms() > 0) else { return Ok(None) };
        let ixs = self.swap_transaction_parts(&wallet, &address, &m, hedge.direction, hedge.spend_atoms, hedge.lock_atoms);
        let (transaction, last_valid_block_height) = self.finish(&wallet, ixs).await?;
        let other = side_name(1 - side).to_uppercase();
        let locked = usdc(hedge.lock_atoms);
        Ok(Some(UnsignedTransaction {
            venue_id: "metis".to_string(),
            kind: IntentKind::SellShares,
            transaction,
            venue_ref: action_ref("hedge", &metis, &intent.wallet),
            expires_at: now + ASSUMED_BLOCKHASH_SECS,
            required_signers: vec![intent.wallet.clone()],
            last_valid_block_height: Some(last_valid_block_height),
            cost: TransactionCost {
                total_usdc: usdc(hedge.spend_atoms),
                lines: vec![CostLine {
                    label: format!("Cash out in-play: buy {locked} {other} on pm-AMM"),
                    amount_usdc: usdc(hedge.spend_atoms),
                    note: Some(format!(
                        "locks ${locked} at full time whichever side wins: net +${} after this cost",
                        usdc(u64::try_from(hedge.net_atoms()).unwrap_or(0))
                    )),
                }],
            },
            preview: Some(OrderPreview {
                contracts: Some(locked.to_string()),
                avg_price_usdc: Some((usdc(hedge.spend_atoms) / locked).round_dp(6)),
                payout_if_win_usdc: Some(locked),
                slippage_bps: None,
                max_slippage_bps: Some(HEDGE_BUFFER_BPS as i64),
            }),
        }))
    }

    /// Redeems winning in-play tokens once the keeper has resolved the market.
    pub(super) async fn build_inplay_claim(&self, intent: &ClaimIntent, address: &Pubkey, m: &InplayMarket) -> Result<UnsignedTransaction, AdapterError> {
        let wallet = parse_key("wallet", &intent.wallet)?;
        if Some(m.authority) != self.settings.inplay_authority {
            return Err(AdapterError::InvalidRequest("that in-play market was not opened by Metis".to_string()));
        }
        if !m.resolved {
            return Err(AdapterError::InvalidRequest("the in-play market resolves after the oracle settles the match".to_string()));
        }
        let c = m.collateral_mint;
        let ixs = vec![
            create_ata_idempotent(&wallet, &associated_token_account(&wallet, &c), &wallet, &c),
            claim_instruction(&wallet, address, m),
        ];
        let (transaction, last_valid_block_height) = self.finish(&wallet, ixs).await?;
        Ok(UnsignedTransaction {
            venue_id: "metis".to_string(),
            kind: IntentKind::ClaimWinnings,
            transaction,
            venue_ref: action_ref("claim", address, &intent.wallet),
            expires_at: now_unix() + ASSUMED_BLOCKHASH_SECS,
            required_signers: vec![intent.wallet.clone()],
            last_valid_block_height: Some(last_valid_block_height),
            cost: TransactionCost { total_usdc: Decimal::ZERO, lines: Vec::new() },
            preview: None,
        })
    }

    /// The wallet's in-play tokens, as positions under their Metis market.
    pub(super) async fn inplay_positions(
        &self,
        wallet: &str,
        markets: &[(Pubkey, Market)],
        balances: &HashMap<Pubkey, u64>,
        titles: &HashMap<Pubkey, String>,
    ) -> Result<Vec<Position>, AdapterError> {
        if self.settings.inplay_authority.is_none() {
            return Ok(Vec::new());
        }
        let now = now_unix();
        let mut out = Vec::new();
        for (metis, pool) in markets {
            let address = inplay_market_address(metis);
            let (yes, no) = (yes_mint(&address), no_mint(&address));
            let held = [balances.get(&yes).copied().unwrap_or(0), balances.get(&no).copied().unwrap_or(0)];
            if held == [0, 0] {
                continue;
            }
            let Some((_, m)) = self.inplay_of(metis, pool).await? else { continue };
            for (side, &atoms) in held.iter().enumerate() {
                if atoms == 0 {
                    continue;
                }
                let tokens = usdc(atoms);
                let price = if side == 0 { m.price_yes(now) } else { 1.0 - m.price_yes(now) };
                let state = match (m.resolved, m.winning_side as usize == side) {
                    (false, _) => PositionState::Open,
                    (true, true) => PositionState::Claimable,
                    (true, false) => PositionState::Lost,
                };
                let value = match state {
                    PositionState::Claimable => Some(tokens),
                    PositionState::Lost => Some(Decimal::ZERO),
                    _ => Decimal::from_f64_retain(price).map(|p| (p * tokens).round_dp(2)),
                };
                out.push(Position {
                    venue_id: "metis".to_string(),
                    venue_market_id: metis.to_string(),
                    venue_position_id: Some(format!("inplay:{address}:{}", side_name(side))),
                    side: side_name(side).to_string(),
                    contracts: tokens,
                    avg_price_usdc: None,
                    cost_usdc: None,
                    value_usdc: value,
                    value_is_estimate: state == PositionState::Open,
                    pnl_usdc: None,
                    payout_usdc: Some(tokens),
                    state,
                    phase: Some(if m.resolved { "resolved" } else if m.trading(now) { "in-play" } else { "awaiting result" }.to_string()),
                    open_orders: 0,
                    claim_ref: (state == PositionState::Claimable).then(|| claim_ref(wallet, &address.to_string())),
                    can_sell: false,
                    title: Some(format!("In-play · {}", titles.get(metis).cloned().unwrap_or_else(|| "Metis market".to_string()))),
                    event_id: None,
                    event_title: None,
                    updated_at: None,
                });
            }
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A market as the keeper opens it: 100 USDC at 62%, as observed live on devnet
    /// (`AFrrBH…`: L0 5.728e5, x 5.571e6, y 1.200e7, 1356 s long, price 0.6197 at start).
    fn live_like() -> (InplayMarket, i64) {
        let m = InplayMarket {
            authority: Pubkey::new_unique(),
            collateral_mint: Pubkey::new_unique(),
            yes_mint: Pubkey::new_unique(),
            no_mint: Pubkey::new_unique(),
            vault: Pubkey::new_unique(),
            start_ts: 1_000,
            end_ts: 1_000 + 1_356,
            l_zero: 5.728e5,
            reserve_yes: 5.571e6,
            reserve_no: 1.200e7,
            last_accrual_ts: 1_000,
            resolved: false,
            winning_side: 0,
            initial_price_bps: 6200,
        };
        (m, 1_000)
    }

    #[test]
    fn id_is_six_big_endian_bytes() {
        let mut bytes = [0u8; 32];
        bytes[..7].copy_from_slice(&[1, 2, 3, 4, 5, 6, 7]);
        assert_eq!(inplay_market_id(&Pubkey::new_from_array(bytes)), 0x0102_0304_0506);
        assert!(inplay_market_id(&Pubkey::new_from_array([255; 32])) < 1 << 48);
    }

    #[test]
    fn price_matches_the_live_market() {
        let (m, now) = live_like();
        assert!((m.price_yes(now) - 0.6197).abs() < 0.002, "{}", m.price_yes(now));
    }

    #[test]
    fn buying_yes_costs_about_the_price_and_moves_it_up() {
        let (m, now) = live_like();
        let p = m.price_yes(now);
        let out = m.quote_buy(Direction::UsdcToYes, 1_000_000, now).unwrap();
        // Cross-checked against @pm-amm/sdk/math estimateSwapOutput on the same reserves: 1.520221
        // YES, average 0.6446 - above the 0.62 price, since this market is thin (L_eff ~ $21).
        assert!((out as f64 - 1_520_221.0).abs() < 2.0, "{out}");
        assert!(0.98e6 / out as f64 > p);
        let no = m.quote_buy(Direction::UsdcToNo, 1_000_000, now).unwrap();
        assert!(no > out, "NO is the cheaper side (~38%), so 1 USDC buys more of it: no {no} yes {out}");
    }

    #[test]
    fn cost_to_buy_inverts_the_quote() {
        let (m, now) = live_like();
        let want = 25_000_000;
        let spend = m.cost_to_buy(Direction::UsdcToNo, want, now).unwrap();
        assert!(m.quote_buy(Direction::UsdcToNo, spend, now).unwrap() >= want);
        assert!(m.quote_buy(Direction::UsdcToNo, spend - 1, now).unwrap_or(0) < want);
    }

    #[test]
    fn a_hedge_locks_the_payout_for_less_than_it() {
        let (m, now) = live_like();
        // A YES pool position paying 30 USDC. The SDK's maths gives 19.7939 USDC to buy 30 NO on
        // this thin market: dearer than 38% x 30 because of impact, still less than the 30 locked.
        let lock = 30_000_000u64;
        let cost = m.cost_to_buy(Direction::UsdcToNo, lock, now).unwrap();
        assert!((cost as f64 - 19_793_888.0).abs() < 50.0, "{cost}");
        assert!(cost < lock);
    }

    /// Found in the local rehearsal: a market opened with 100 USDC at 50.3% (start 432, end 852),
    /// last accrued at its start. At 528 the program shrank the reserves by L_eff(528)/L_eff(432)
    /// = 0.8782 (98.0/100.0 -> 86.08/87.83, read back from chain), and a 9.8 USDC YES buy on the
    /// shrunk reserves gives about 18.8 YES. Quoting from the stored reserves gave ~41, which the
    /// program rejected as slippage.
    #[test]
    fn a_quote_shrinks_the_reserves_to_the_clock_like_the_program() {
        const S: f64 = (1u128 << 48) as f64;
        let mut m = live_like().0;
        (m.start_ts, m.end_ts, m.last_accrual_ts) = (432, 852, 432);
        m.l_zero = 3_408_372_273_111_090_258_117.0 / S;
        (m.reserve_yes, m.reserve_no) = (27_587_206_662_806_420_986_381.0 / S, 28_147_497_671_065_601_721_332.0 / S);
        let (x, y) = m.reserves_at(528);
        assert!((x / 1e6 - 86.08).abs() < 0.02 && (y / 1e6 - 87.83).abs() < 0.02, "{x} {y}");
        let out = m.quote_buy(Direction::UsdcToYes, 10_000_000, 528).unwrap() as f64 / 1e6;
        assert!((out - 18.83).abs() < 0.05, "{out}");
        // the same answer as quoting the reserves the program stored after its own accrual at 528
        let mut accrued = m.clone();
        (accrued.reserve_yes, accrued.reserve_no, accrued.last_accrual_ts) =
            (24_230_121_295_211_579_019_819.0 / S, 24_722_230_527_460_212_671_885.0 / S, 528);
        let direct = accrued.quote_buy(Direction::UsdcToYes, 10_000_000, 528).unwrap() as f64 / 1e6;
        assert!((out - direct).abs() < 0.01, "{out} vs {direct}");
        // a clock behind the last accrual changes nothing
        assert_eq!(m.reserves_at(400), (m.reserve_yes, m.reserve_no));
    }

    #[test]
    fn closed_after_end_or_resolution() {
        let (mut m, _) = live_like();
        assert!(m.quote_buy(Direction::UsdcToYes, 1_000_000, m.end_ts).is_none());
        m.resolved = true;
        assert!(!m.trading(m.start_ts));
    }

    #[test]
    fn decodes_the_idl_layout() {
        let mut data = vec![0u8; 443];
        data[..8].copy_from_slice(&MARKET_DISCRIMINATOR);
        let auth = Pubkey::new_unique();
        data[8..40].copy_from_slice(auth.as_ref());
        data[184..192].copy_from_slice(&5_000i64.to_le_bytes());
        data[208..224].copy_from_slice(&(3u128 << 48).to_le_bytes());
        data[312] = 1;
        data[313] = 1;
        data[379..381].copy_from_slice(&6200u16.to_le_bytes());
        let m = decode_inplay_market(&data).unwrap();
        // pm-AMM's 1 = YES (read from a market resolved YES in the rehearsal) is our 0 = YES
        assert_eq!((m.authority, m.end_ts, m.reserve_yes, m.resolved, m.winning_side, m.initial_price_bps), (auth, 5_000, 3.0, true, 0, 6200));
        data[313] = 2;
        assert_eq!(decode_inplay_market(&data).unwrap().winning_side, 1, "2 = NO");
        data[313] = 0;
        assert_eq!(decode_inplay_market(&data).unwrap().winning_side, u8::MAX, "unresolved: no winner");
        data[313] = 1;
        data[0] ^= 1;
        assert!(decode_inplay_market(&data).is_none());
    }

    #[test]
    fn pdas_match_the_sdk() {
        // From `@pm-amm/sdk` 0.2.0: client.marketPda(258), client.marketVault(that).
        let market = pda(&[b"market", &258u64.to_le_bytes()]);
        assert_eq!(market, Pubkey::from_str_const("4GZcurbvug6XvxHU6ELQLLVPecrqRSQnvai4TxgXz8yF"));
        assert_eq!(market_vault(&market), Pubkey::from_str_const("FkNVhxNYeUjCdk9iV1bwRVNEpoFSHnLYyfkD1QMAqYMa"));
    }

    #[test]
    fn swap_encodes_like_the_sdk() {
        let (m, _) = live_like();
        let (w, a) = (Pubkey::new_unique(), Pubkey::new_unique());
        let ix = swap_instruction(&w, &a, &m, Direction::UsdcToNo, 10, 7);
        assert_eq!(ix.accounts.len(), 12);
        assert_eq!(&ix.data[..8], &SWAP);
        assert_eq!(ix.data[8], 1);
        assert_eq!(u64::from_le_bytes(ix.data[9..17].try_into().unwrap()), 10);
        assert_eq!(u64::from_le_bytes(ix.data[17..25].try_into().unwrap()), 7);
        assert!(ix.accounts[0].is_signer && !ix.accounts[1].is_signer);
    }
}
