# Metis

## Built during the hackathon (Solana Perps & Prediction Markets, Dec 2026)

One market, three stages, no liquidity provider needed to start:

1. **Before kickoff: a pari-mutuel pool** (Metis). The bettors' own money is the pot, and the crowd sets the price.
2. **During the match: a live market on [pm-AMM](https://github.com/sparkfun-labs/pm-amm)** (Paradigm's
   prediction-market AMM). At kickoff our keeper opens it at the pool's closing odds and funds it. Anyone can bet
   live, and a pool holder can **lock in profit**: one tap buys the other side, so they're paid the same either way.
3. **After full time: one decentralised oracle settles both.** Two attested reporters must agree on the score, and a
   dispute window must pass. Then Metis settles, and the keeper resolves the pm-AMM market to the same winner.
   pm-AMM markets are normally resolved by their creator's key. Here **the result comes from the oracle, not a
   person**.

New in this period:
- `tools/inplay-keeper/`: opens, resolves and unwinds the pm-AMM live market for every Metis market (10 tests). The link
  is derivable by anyone: pm-AMM market id = the first 6 bytes of the Metis market address. The app trusts only
  markets created by the keeper's key, in the pool's own token.
- `aggregator/src/services/metis/inplay.rs`: reads pm-AMM markets and ports its pricing maths to Rust (checked against
  the SDK to the token). It also builds live bets, lock-in (hedge), claims and positions, routed automatically after
  kickoff.
- One token everywhere: markets are denominated in pm-AMM's devnet mUSDC, so the pool and the live market share it.
- Program: betting runs right up to kickoff; minimum seed is 5 USDC; fees are a simple three-way split
  (protocol / creator / platform). The Meteora DBC backer path was removed.
- Limit orders and cancel on Manifest books (`limits.rs`). Built but **benched** in the app for now.
- Web (Metis-Markets): live panel, Bet live, Lock in profit, in-play positions and claims, and per-action wallet
  safety checks.

**Rehearsed end to end** on a local validator running pm-AMM's real program: pool bets, kickoff, live market
opened at the pool's odds, a live bet, lock-in, full-time settlement by the oracle, pm-AMM resolved from it, and every
claim paid. That rehearsal found and fixed three integration bugs:
- quotes now apply pm-AMM's time decay;
- reads use `confirmed`, not `finalized`;
- the winner is decoded as pm-AMM stores it (1 = YES, 2 = NO).

Rehearse it yourself: `devnet/local-validator.sh` loads pm-AMM when `target/deploy/pmamm.so` is present.

Existed before the hackathon: the Metis pari-mutuel program, the two-reporter football oracle, the aggregator with
Panta (mainnet) and the Fill Score, and market buy/sell on Manifest books.

Open source we build on: [pm-AMM](https://github.com/sparkfun-labs/pm-amm) (MIT) and its SDK,
[Manifest](https://github.com/CKS-Systems/manifest), [Pinocchio](https://github.com/anza-xyz/pinocchio).

**Liquidity by matching, not by capital.** Metis is an intent exchange for prediction markets. A call is filled by
finding someone who disagrees, across venues, instead of by a market maker's money.

Two parts do the work:

- **The Metis market engine** (this repo's on-chain programs): an AMM-priced, pari-mutuel prediction market for
  football calls, settled by a two-reporter oracle.
- **The aggregator**: one API that lists the same question from several venues (Panta on mainnet, Metis on devnet),
  matches them, and scores where a bet is most likely to fill (the **Fill Score**).

A market is opened by its creator, who pays a small seed (5 USDC minimum) that becomes the pot's first shares.
Betting on the AMM runs until kickoff. At kickoff a **live market on pm-AMM** opens at the pool's closing odds, so
people can still bet and lock in profit during the match. After full time one oracle settles both.
The market's revenue (the rake and the bet fees) is shared three ways: protocol, creator and the platform it was
created through (40 / 50 / 10 by default).

## How it fits together

```text
  website (companion repo: Metis-Markets)
        |
        v
  aggregator (aggregator/)  ----->  Panta (mainnet)
        |
        v
  Solana devnet
    programs/core    market AMM: bets, settlement, claims
    programs/oracle  football oracle: two attested reporters must agree
    Manifest         order books holders trade on after betting closes (at kickoff)

  background services
    tools/oracle-keeper   reporters and the settlement crank
```

## Repository map

| Path | What it is |
|---|---|
| `programs/core` | The market program (Pinocchio, no Anchor). Priced by a share-ratio AMM, settled pari-mutuel; outcome shares are SPL tokens. |
| `programs/oracle` | The football oracle. A result needs two distinct attested reporters to agree; there is a dispute window and a two-root override. |
| `authority` | The trust roots (3 roots and a guardian), compiled in per network. |
| `aggregator` | `metis-api`: the cross-venue API, transaction builders and the Fill Score. |
| `tools/metis-ops`, `tools/oracle-keeper` | Setup and operator commands; the reporters and the crank. |
| `devnet/` | Scripts to deploy, initialise and verify on devnet. |
| `localnet/` | A local-validator harness with throwaway keys. |
| `docs/` | Architecture, formulas, security review, deployment guides. |

## Run the tests

```bash
cargo build-sbf --manifest-path programs/core/Cargo.toml
cargo build-sbf --manifest-path programs/oracle/Cargo.toml
cargo test --workspace
```

The litesvm tests load `target/deploy/metis_core.so`, so rebuild it after any program change. Some aggregator tests
execute the transactions it builds against the real compiled program.

## Read first

- [`docs/architecture.md`](docs/architecture.md): how the pieces fit, including the demo timers.
- [`docs/security-review.md`](docs/security-review.md): findings and what was checked.
- [`docs/formulas.md`](docs/formulas.md): the curve and payout maths.
- [`docs/devnet-setup.md`](docs/devnet-setup.md) and [`docs/deployment.md`](docs/deployment.md): deploying it.
- [`docs/disclosure.md`](docs/disclosure.md): what existed before 14 September 2026 and what is new.

## What is real and what is demo

- **Real:** the programs, the oracle logic, the aggregator, and the transactions, which are signed in the user's own
  wallet.
- **Demo:** the deployed programs use short timers so a market lives about ten minutes, and match results come from
  a labelled mock feed. Panta runs on mainnet, everything else on devnet.

## Security notes

No private key is stored in this repository. The roots and guardian are compiled in as public keys only; demo hot
keys exist only on the machine or hosting account that runs the demo. `localnet` builds use throwaway keys and must
never be deployed to a public cluster (the devnet build script refuses a binary that contains one).
