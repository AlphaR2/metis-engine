# Metis

Open infrastructure for prediction markets. Anyone can create a market on anything. Liquidity comes
**by matching first, then by capital**, and a decentralised oracle settles it.

1. **Matching (before the event):** a pari-mutuel pool. The creator seeds 5 USDC; bettors are matched
   against each other and their own money is the pot. No market maker, no house.
2. **Capital (once it starts):** the pool locks and a live market opens on
   [pm-AMM](https://github.com/sparkfun-labs/pm-amm) at the pool's closing odds. There is always a price;
   pool holders can **lock in profit** in one tap.
3. **Settlement:** two attested reporters must agree on the result and a dispute window must pass. Metis
   settles, and the keeper resolves the pm-AMM market to the same winner. No single key picks the result.

Football is the first use case. This repo is the engine: programs, oracle, API and keepers. The web app is
[Metis-Markets](https://github.com/AlphaR2/Metis-Markets.git). The web repo is private: to get access, reach out
to DanielAlphaR2.

## Built during the hackathon (Solana Perps & Prediction Markets, Dec 2026)

- **The live stage on pm-AMM**, resolved by the oracle:
  - `tools/inplay-keeper/` opens, resolves and unwinds a pm-AMM market for every Metis market. The link is
    derivable by anyone (pm-AMM market id = first 6 bytes of the Metis market address), and the app trusts
    only markets made by the keeper's key.
  - `aggregator/src/services/metis/inplay.rs` ports pm-AMM's pricing to Rust, matching the SDK to the token,
    and builds live bets, lock-in, claims and positions, routed automatically after the event starts.
- **Program:** betting runs until the event starts; 5 USDC minimum seed; fees split three ways (protocol /
  creator / platform). The old Meteora DBC backing path was removed.
- **One token**: the demo coin, eUSDC, across both stages. pm-AMM takes any 6-decimal coin; we mint our own so the
  faucet is ours.
- **Demo:** `tools/demo-director/` is the service behind the website's `/demo`: it opens a match for each guest, plays
  mock matches, and meters the test-funds faucet (0.05 SOL + 500 eUSDC). Guests choose mock football data or a real
  finished match read from football-data.org.
- **Web:** live panel, Bet live, Lock in profit, live positions and claims, per-action wallet checks.

**Existed before:** the pari-mutuel program, the two-reporter oracle, and the aggregator with Panta (mainnet).

**Tested end to end** on a local validator running pm-AMM's real program: pool bets, kickoff, live market opened
at the pool's odds, live bet, lock-in, settlement by the oracle, pm-AMM resolved from it, every claim paid.

## How it fits together

```text
  web app (Metis-Markets)
        |
        v
  aggregator  ----------------->  Panta (mainnet)
        |
        v
  Solana
    programs/core     the pool: bets, settlement, claims
    programs/oracle   results: two attested reporters must agree
    pm-AMM            the live market after the event starts

  keepers
    tools/oracle-keeper   reporters and the crank that moves markets through their life
    tools/inplay-keeper   opens and resolves the pm-AMM live market
    tools/demo-director   the demo's HTTP service: opens matches, plays mock ones, test-funds faucet
```

## Repository map

| Path | What it is |
|---|---|
| `programs/core` | The market program (Pinocchio). Share-ratio AMM pricing, pari-mutuel settlement, SPL outcome tokens. |
| `programs/oracle` | The oracle. Two distinct attested reporters must agree; dispute window and two-root override. |
| `authority` | Trust roots (three roots, one guardian), compiled in per network. |
| `aggregator` | `metis-api`: cross-venue catalog, quotes and unsigned transactions for every action. |
| `tools/oracle-keeper` | Reporters and the crank. |
| `tools/inplay-keeper` | The pm-AMM live-market keeper (Node). |
| `tools/demo-director` | The demo's HTTP service for the website (Node, no dependencies of its own). |
| `tools/metis-ops` | Setup and operator commands. |
| `devnet/` | Build, deploy, initialise, verify and run, on devnet or a local validator (`NET=local`). |
| `docs/` | Architecture, formulas, security review. |

## Run the tests

```bash
cargo build-sbf --manifest-path programs/core/Cargo.toml
cargo build-sbf --manifest-path programs/oracle/Cargo.toml
cargo test --workspace
(cd tools/inplay-keeper && npm ci && npm test)
```

The litesvm tests load the compiled programs, so rebuild them after any program change.

## Docs

- [`docs/architecture.md`](docs/architecture.md): how the pieces fit and one market's life.
- [`docs/formulas.md`](docs/formulas.md): the curve and payout maths.
- [`docs/security-review.md`](docs/security-review.md): findings and what was checked.
- [`docs/adding-a-venue.md`](docs/adding-a-venue.md): plugging another venue into the aggregator.

## Real and demo

- **Real:** the programs, the oracle logic, the aggregator and the transactions, signed in the user's own wallet.
- **Demo:** devnet builds use short timers so a market lives about twenty minutes, and match results come from a
  labelled mock feed. Panta runs on mainnet; everything else on devnet.

No private key is stored in this repository. Roots and the guardian are compiled in as public keys only.

Built on [pm-AMM](https://github.com/sparkfun-labs/pm-amm) (MIT) and its SDK,
[Manifest](https://github.com/CKS-Systems/manifest) and [Pinocchio](https://github.com/anza-xyz/pinocchio).
