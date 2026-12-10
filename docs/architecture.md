# Metis — how it works

## What it is

A prediction-market engine on Solana. Liquidity comes by matching first (a pari-mutuel pool before
the event), then by capital (a pm-AMM live market once it starts), and one oracle settles both.
Football is the first use case. It is made of:

| Piece | What it does |
|---|---|
| `programs/core` (`metis-core`) | The market program: a pari-mutuel AMM that mints outcome shares from a bonding curve, then settles from the oracle and pays winners from the real pot. |
| `programs/oracle` (`metis-oracle`) | Match results on chain. A result only exists once two independent reporters agree. |
| `authority` | Shared trust code: three root signers, one guardian, delegated attestations, pause/unpause. Both programs use it. |
| `tools/oracle-keeper` | Off-chain: the **keeper** reads sports-data providers and reports to the oracle; the **crank** moves every market through its life. |
| `tools/metis-ops` | Setup and operator commands: trust accounts, attestations, market creation, claims, pause/unpause. |
| `tools/inplay-keeper` | Off-chain: opens a pm-AMM live market for each Metis market at kickoff, resolves it from the settled Metis result, then withdraws its liquidity. |
| `aggregator` | The HTTP service. `metis` is one venue next to Panta and Jupiter: catalog, quotes, unsigned buy/sell/claim/create transactions. |
| pm-AMM (external) | The live-market AMM ([pm-AMM](https://github.com/sparkfun-labs/pm-amm), MIT). Our keeper is the market authority; the oracle's result decides how it resolves. |
| Manifest (external) | Order books created at kickoff. Market buy/sell is wired up; limit orders are built but not shown in the app yet. |

## One market's life

```
create ──► Open ──(primary_end)──► Closed ──(oracle final + dispute window)──► Settled ──► closed away
                │                     │                                          │
                └─────────────────────┴──► Cancelled (void / no result / two roots)┘
```

1. **Create.** The creator picks an existing oracle fixture, a condition on the 90-minute score
   (home win, away win, draw, total goals over N, both teams score) and seeds the pot with at
   least 5 USDC (`MIN_SEED`). `initialize_market` takes the kickoff from the oracle, which must
   be a real, still-scheduled match that has not kicked off yet. The question,
   the YES/NO rubrics and the labels are written by `set_metadata`, a second transaction (the text
   doesn't fit beside the market). Binary only; NO means "not YES".
2. **Bet** until `primary_end`, which is kickoff (`PRIMARY_WINDOW_SECS` = 0). `place_bet` takes the
   trade fee first, then mints shares off the curve `cost = sqrt(Σ q²)` with virtual liquidity
   (k = 30, ceiling 100). With the default dials a 5 USDC market takes a single 10 USDC bet. The
   quote the aggregator shows is the honest one: the break-even probability from what the pot
   actually pays, not the curve's price.
3. **Books open** at kickoff. `close_primary` (operator) revokes mint and freeze authority on both outcome
   mints and creates two Manifest order books by CPI (Team A/USDC, Team B/USDC) at addresses
   derived from the market.
4. **Live.** The in-play keeper sees the closed pool and opens a pm-AMM market priced at the pool's
   closing odds, seeded from its own balance. Its id is the first 6 bytes of the Metis market
   address, so anyone can find it; the aggregator trusts it only if the keeper's key created it.
   Buys after kickoff route there, and a pool holder can lock in profit by buying the other side.
5. **Result.** The oracle finalises when two reporters agree on the 90-minute score. It is
   immutable after that, except for a two-root override inside 24 h.
6. **Settle.** After the market's own dispute window, `settle_market` works out the winner from
   the oracle and the market's condition (nobody passes a winner), records the rake and what each
   party is owed, and sets the payout pool. Winners `claim`: `shares × payout_pool / winning
   shares`. The keeper then resolves the pm-AMM market to the same winner, and live winners claim
   there.
7. **Or cancel.** A voided oracle, or no result `CANCEL_AFTER_SECS` after kickoff, cancels; two
   roots can also cancel any unsettled market. Everyone is refunded pro rata over all shares,
   fees included (`claim_refund`). pm-AMM has no void outcome, so the keeper withdraws its
   liquidity and leaves that live market unresolved.
8. **Wind down.** The protocol's share is swept to the treasury (operator). The creator claims
   their own fees (anyone-signed, only ever to the creator). After `CLAIM_WINDOW_SECS` (90 d)
   `close_market` returns the rent and sends any remaining dust, **including winnings nobody
   claimed**, to the treasury.

## What is hardcoded and what lives in Config

The rule: **hardcoded = who to trust and every limit; Config = business dials, each checked
against a hardcoded bound in both `initialize_config` and `update_config`.** A compromised root
key can move a dial inside its bounds; it can never move a bound, the roots, the guardian, a
program id or a seed.

| Hardcoded (compile time, per network) | Value |
|---|---|
| Root signers (3) and guardian | `authority/src/network.rs`; build features `devnet`, `mainnet`, `localnet` |
| Program ids, seeds, discriminators | in `constants.rs` |
| `MIN_SEED` | 5 USDC |
| `MAX_VIRTUAL_LIQUIDITY_MULTIPLE` | 100 |
| `MAX_FEE_PRIMARY_BPS` / `MAX_RAKE_BPS` | 50 (0.5%) / 300 (3%) |
| `MAX_PROTOCOL_SHARE_BPS` | 5,000 |
| `MAX_PRICE_IMPACT_BPS` | 1,000 |
| `PRIMARY_WINDOW_SECS` | 0 (betting runs until kickoff) |
| `MIN_DISPUTE_SECS` / `MAX_DISPUTE_SECS` | 15 min / 24 h |
| `CANCEL_AFTER_SECS` | 7 d after kickoff |
| `OPERATOR_GRACE_SECS` | 7 d |
| `CREATOR_CLAIM_SECS` | 30 d |
| `CLAIM_WINDOW_SECS` | 90 d |
| Oracle: reporters needed / kickoff lead / override window / close grace | 2 / 1 h / 24 h / 30 d |

| Config (dials, roots update within bounds) | |
|---|---|
| `market_init_fee` (the seed), `virtual_liquidity_multiple`, `dispute_secs`, `fee_bps`, `rake_bps`, `max_in_bps_of_vault`, fee split (protocol / creator / platform, default 40/50/10), `max_outcomes` | each snapshotted onto a market when it is created, so a change only affects later markets |
| `treasury`, `quote_mint` | high friction: `update_config_critical` needs **two distinct roots** |

The `localnet` build shortens the timers (dispute 20 s, grace 120 s,
creator claim 180 s, claim window 300 s, cancel after 1200 s; oracle lead 30 s, override 120 s) so
a whole life fits in minutes. It also uses throwaway keys. It is never deployed anywhere real.

## Who may do what

| Step | Who |
|---|---|
| Create a market, bet, claim, refund, creator claim | anyone (their own money only) |
| `close_primary`, protocol `sweep_fees`, `close_market` | a root or an **attested operator** |
| `settle_market`, `cancel_market` (void / overdue) | an operator, **or anyone after `OPERATOR_GRACE_SECS`** |
| Cancel any unsettled market | two distinct roots (works while paused) |
| `forfeit_creator_fees` | two distinct roots, ≥ 30 d after settlement |
| `update_config` | one root, inside the bounds |
| `update_config_critical`, `initialize_config` | two distinct roots |
| `pause` | one root. `unpause` | guardian + two distinct roots, one transaction |
| Oracle: report a result | an attested reporter (two roots attested it) |
| Oracle: override or void | two distinct roots, within 24 h of the result |

An **operator** is a key with a completed `DelegatedAuthority` account (two roots attested it). The
crank runs on one. It is never a root key. Pausing stops creating, betting, settling, sweeping and
closing; it never stops claims, refunds or the two-root cancel, so nobody's money is trapped.

**Forfeit.** A creator who has not collected their fees 30 days after settlement can lose them to
the treasury, but only by two roots, and the amount and time stay on the market
(`forfeited_creator_fees`, `forfeited_at`) so a manual settlement is possible later. Nothing
automatic ever forfeits; the crank only lists candidates (`oracle-keeper forfeitable`).

## Fees

`fee_bps` is taken on every bet before the curve. `rake_bps` is taken from the pot at settlement.
Together they are the market's revenue, split protocol / creator / platform, 40/50/10 by default; a
market created with no platform leaves that share with the protocol. The protocol's share is swept by
the operator; the
creator's stays in the vault until they claim it (so `close_market` waits for it, or for a forfeit).

## The aggregator's `metis` venue

Reads the program's accounts straight from chain (no API), quotes in payout terms, builds the
unsigned transactions: buy (`place_bet` before kickoff, a pm-AMM swap after), lock in profit (a
pm-AMM hedge), claim or refund (pool and live), creator-fee claim, and market creation in two steps
(`POST /execution/markets` with `venue_params.step` = `create`, then `metadata`). The wallet is
the only signer; the aggregator never signs or broadcasts. Catalog prices are break-even
probabilities for a stated bet size; on the books they come from the cheapest ask, and are absent
when nobody is selling.

## Running it

- Local rehearsal: `NET=local devnet/local-validator.sh`, then the same `devnet/` scripts with `NET=local`.
- Devnet: the scripts in `devnet/` (`00-build.sh`, `01-setup.sh`, `02-start.sh`, `verify.sh`).
- Mainnet: [deploy/deploy.sh](../deploy/deploy.sh) (build, deploy, init, attest, verify).
- Review notes and open decisions: [security-review.md](security-review.md).
