//! Resting orders on a market's Manifest books: a holder offers shares at a price of their own
//! (an ask), or a buyer bids for them, and either can be cancelled. Market-price buys and sales
//! (`orders.rs`) take what the book offers now; these sit on it until someone takes them.
//!
//! One transaction each, signed only by the wallet:
//! - place: claim a seat if the wallet has none, deposit what the order locks (the slices for an
//!   ask, the USDC for a bid), then a `batch_update` placing one limit order;
//! - cancel: `batch_update` cancelling every resting order the wallet has on the market's books,
//!   then withdrawing everything its seats hold back to its token accounts.
//!
//! Prices are dollars per slice; both tokens have 6 decimals, so that is also quote atoms per base
//! atom, which is what Manifest's mantissa/exponent price encodes.

use rust_decimal::Decimal;
use solana_pubkey::Pubkey;

use super::{
    secondary::seat_holding,
    service::MetisAdapter,
    view::{ID_YES, associated_token_account, outcome_mint, secondary_open, side_index, side_name, to_atoms, usdc},
};
use crate::{
    errors::AdapterError,
    models::execution::{CancelOrdersIntent, CostLine, IntentKind, LimitOrderIntent, OrderPreview, TransactionCost, UnsignedTransaction},
    utils::{
        solana_tx::{Instruction, TOKEN_PROGRAM},
        time::now_unix,
    },
};

use super::orders::{ASSUMED_BLOCKHASH_SECS, create_ata_idempotent, from_manifest, manifest_pubkey, parse_key};
use super::service::action_ref;

/// Manifest's price as mantissa x 10^exponent, exact for any price with up to 9 significant digits.
/// `None` for zero, negative, or absurd (>= $1000 per share) prices. A pool share's payout is the
/// pot divided by the winning shares, so its fair price can sit above $1; only the extremes are
/// refused.
pub fn manifest_price(price: Decimal) -> Option<(u32, i8)> {
    if price <= Decimal::ZERO || price >= Decimal::from(1_000) {
        return None;
    }
    let mut p = price.normalize();
    // Keep at most 9 significant digits so the mantissa fits a u32.
    while p.mantissa().unsigned_abs() > u32::MAX as u128 {
        p = p.round_dp(p.scale().checked_sub(1)?);
    }
    let mantissa = u32::try_from(p.mantissa()).ok()?;
    let exponent = -i8::try_from(p.scale()).ok()?;
    (mantissa > 0).then_some((mantissa, exponent))
}

/// USDC atoms a bid locks: price x quantity, rounded up so the deposit always covers the order.
pub fn bid_lock_atoms(price: Decimal, base_atoms: u64) -> Option<u64> {
    let total = (price * Decimal::from(base_atoms)).ceil();
    u64::try_from(total).ok().filter(|a| *a > 0)
}

impl MetisAdapter {
    pub(super) async fn build_limit_transaction(&self, intent: &LimitOrderIntent) -> Result<UnsignedTransaction, AdapterError> {
        let side = side_index(&intent.side)
            .ok_or_else(|| AdapterError::InvalidRequest(format!("unknown side '{}' - Metis markets are yes/no", intent.side)))?;
        let wallet = parse_key("wallet", &intent.wallet)?;
        let (mantissa, exponent) = manifest_price(intent.price_usdc)
            .ok_or_else(|| AdapterError::InvalidRequest("price must be a positive dollar amount per share".to_string()))?;
        let base_atoms = to_atoms(intent.quantity)
            .filter(|a| *a > 0)
            .ok_or_else(|| AdapterError::InvalidRequest("quantity must be a positive number of shares with at most 6 decimals".to_string()))?;

        let (market_address, market, _) = self.load_market(&intent.venue_market_id).await?;
        let now = now_unix();
        if !secondary_open(&market, now) {
            return Err(AdapterError::InvalidRequest(
                "the order books open at kickoff and close when the market settles; this market isn't between the two".to_string(),
            ));
        }
        let quote_mint = Pubkey::new_from_array(market.quote_mint.to_bytes());
        let shares = outcome_mint(&self.settings.program_id, &market_address, side);
        let book = self.book_address(&market_address, side);
        let book_data = self
            .rpc
            .account(&book)
            .await?
            .ok_or_else(|| AdapterError::InvalidRequest("this market's order book has not been opened yet".to_string()))?;
        let has_seat = seat_holding(&book_data, &wallet, &shares, &quote_mint).is_some();

        let (deposit_mint, deposit_atoms) = if intent.is_bid {
            (quote_mint, bid_lock_atoms(intent.price_usdc, base_atoms).ok_or_else(|| AdapterError::InvalidRequest("that order is too small".to_string()))?)
        } else {
            let held = self.holding(&wallet, &market_address, side).await?;
            if held < base_atoms {
                return Err(AdapterError::InvalidRequest(format!(
                    "this wallet holds {} {} shares; it can't offer {}",
                    usdc(held),
                    side_name(side),
                    intent.quantity
                )));
            }
            (shares, base_atoms)
        };

        let token = manifest_pubkey(&Pubkey::from_str_const(TOKEN_PROGRAM));
        let mut ixs: Vec<Instruction> = Vec::new();
        if !has_seat {
            ixs.push(from_manifest(manifest_client::claim_seat_instruction(manifest_pubkey(&wallet), manifest_pubkey(&book))));
        }
        let deposit_ata = associated_token_account(&wallet, &deposit_mint);
        ixs.push(from_manifest(manifest_client::deposit_instruction(
            manifest_pubkey(&wallet),
            manifest_pubkey(&book),
            manifest_pubkey(&deposit_ata),
            manifest_pubkey(&deposit_mint),
            token,
            manifest_client::DepositParams::new(deposit_atoms),
        )));
        let order = manifest_client::PlaceOrderParams::new(base_atoms, mantissa, exponent, intent.is_bid, manifest_client::OrderType::Limit);
        ixs.push(from_manifest(manifest_client::batch_update_instruction(
            manifest_pubkey(&wallet),
            manifest_pubkey(&book),
            manifest_client::BatchUpdateParams::new().add_order(order),
        )));
        // A bid that fills lands slices in the seat; make sure the wallet's slice account exists for
        // the later withdrawal.
        if intent.is_bid {
            ixs.insert(0, create_ata_idempotent(&wallet, &associated_token_account(&wallet, &shares), &wallet, &shares));
        }

        let (transaction, last_valid_block_height) = self.finish(&wallet, ixs).await?;
        let total = usdc(bid_lock_atoms(intent.price_usdc, base_atoms).unwrap_or(0));
        let verb = if intent.is_bid { "Bid" } else { "Offer" };
        Ok(UnsignedTransaction {
            venue_id: "metis".to_string(),
            kind: IntentKind::LimitOrder,
            transaction,
            venue_ref: action_ref("limit", &market_address, &intent.wallet),
            expires_at: now + ASSUMED_BLOCKHASH_SECS,
            required_signers: vec![intent.wallet.clone()],
            last_valid_block_height: Some(last_valid_block_height),
            cost: TransactionCost {
                total_usdc: if intent.is_bid { total } else { Decimal::ZERO },
                lines: vec![CostLine {
                    label: format!("{verb}: {} {} at ${} each", intent.quantity, side_name(side).to_uppercase(), intent.price_usdc.normalize()),
                    amount_usdc: total,
                    note: Some(if intent.is_bid {
                        "held on the book until it fills or you cancel; no fee".to_string()
                    } else {
                        "your shares are held on the book until someone buys them or you cancel; no fee".to_string()
                    }),
                }],
            },
            preview: Some(OrderPreview {
                contracts: Some(intent.quantity.to_string()),
                avg_price_usdc: Some(intent.price_usdc),
                payout_if_win_usdc: None,
                slippage_bps: None,
                max_slippage_bps: None,
            }),
        })
    }

    pub(super) async fn build_cancel_transaction(&self, intent: &CancelOrdersIntent) -> Result<UnsignedTransaction, AdapterError> {
        let wallet = parse_key("wallet", &intent.wallet)?;
        let (market_address, market, _) = self.load_market(&intent.venue_market_id).await?;
        let quote_mint = Pubkey::new_from_array(market.quote_mint.to_bytes());
        let ixs = self.seat_withdrawals(&wallet, &market_address, &quote_mint, &[ID_YES, super::view::ID_NO]).await?;
        if ixs.is_empty() {
            return Err(AdapterError::InvalidRequest("this wallet has no orders or balances on this market's books".to_string()));
        }
        let (transaction, last_valid_block_height) = self.finish(&wallet, ixs).await?;
        Ok(UnsignedTransaction {
            venue_id: "metis".to_string(),
            kind: IntentKind::CancelOrders,
            transaction,
            venue_ref: action_ref("cancel", &market_address, &intent.wallet),
            expires_at: now_unix() + ASSUMED_BLOCKHASH_SECS,
            required_signers: vec![intent.wallet.clone()],
            last_valid_block_height: Some(last_valid_block_height),
            cost: TransactionCost {
                total_usdc: Decimal::ZERO,
                lines: vec![CostLine {
                    label: "Cancel orders".to_string(),
                    amount_usdc: Decimal::ZERO,
                    note: Some("cancels your resting orders and returns their shares and USDC to your wallet".to_string()),
                }],
            },
            preview: None,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn d(s: &str) -> Decimal {
        s.parse().unwrap()
    }

    #[test]
    fn prices_encode_exactly() {
        assert_eq!(manifest_price(d("0.70")), Some((7, -1)));
        assert_eq!(manifest_price(d("0.125")), Some((125, -3)));
        assert_eq!(manifest_price(d("1.5")), Some((15, -1)));
        assert_eq!(manifest_price(d("2")), Some((2, 0)));
        assert_eq!(manifest_price(d("0")), None);
        assert_eq!(manifest_price(d("-0.1")), None);
    }

    #[test]
    fn long_prices_are_trimmed_to_fit_a_u32() {
        let (m, e) = manifest_price(d("0.123456789012")).unwrap();
        assert!(m <= u32::MAX);
        let back = Decimal::from(m) * Decimal::new(1, (-e) as u32);
        assert!((back - d("0.123456789012")).abs() < d("0.000000001"));
    }

    #[test]
    fn bids_lock_enough_usdc() {
        assert_eq!(bid_lock_atoms(d("0.7"), 10_000_000), Some(7_000_000));
        assert_eq!(bid_lock_atoms(d("0.333"), 1), Some(1)); // rounds up, never under
        assert_eq!(bid_lock_atoms(d("0.5"), 0), None);
    }
}
