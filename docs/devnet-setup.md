# Devnet setup

Deploys both programs to devnet, initialises them, and starts the background services. Run every
command from the repository root. They send real devnet transactions.

## The build model

- **Program ids** come from `target/deploy/metis_core-keypair.json` and `oracle-keypair.json`.
  `devnet/set-program-ids.sh` writes them into the code. Back the keypairs up.
- **Trust roots** (three roots, one guardian) are compiled in as public keys
  (`devnet/set-roots.sh`). Two root key files sign initialisation.
- **Demo timers** (`short-timers`) make a market's whole life take minutes. The devnet build uses
  them; production timers are 5 h (dispute) and 7 d (cancel).
- **One token:** markets use pm-AMM's devnet mUSDC, so the pool and the live market share it.

## 0. Environment

```bash
export NET=devnet
export RPC_URL=<your devnet RPC>          # the scripts never print it
export DEPLOYER=/path/to/deployer.json
export ROOT_A=/path/to/root-a.json ROOT_B=/path/to/root-b.json
export DEMO_KEYS=$PWD/devnet/keys-devnet-v2
export QUOTE_MINT=3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ
devnet/cost.sh                            # SOL the deployer needs
```

## 1. Program ids (only for a fresh deploy)

```bash
mkdir -p target/deploy/old && mv target/deploy/{metis_core,oracle}-keypair.json target/deploy/old/
solana-keygen new --no-bip39-passphrase --silent -o target/deploy/metis_core-keypair.json
solana-keygen new --no-bip39-passphrase --silent -o target/deploy/oracle-keypair.json
devnet/set-program-ids.sh                 # prints the two new addresses
```

## 2. Build, deploy, verify

```bash
devnet/00-build.sh                        # refuses a build that carries test roots
devnet/01-setup.sh                        # deploy, demo keys, oracle, config, attestations; re-runnable
devnet/verify.sh                          # every line must say PASS
```

## 3. In-play keeper key

```bash
solana-keygen new --no-bip39-passphrase --silent -o "$DEMO_KEYS/inplay-keeper.json"
solana transfer --allow-unfunded-recipient -u "$RPC_URL" --keypair "$DEPLOYER" \
  $(solana-keygen pubkey "$DEMO_KEYS/inplay-keeper.json") 0.2
```

## 4. mUSDC

The creator, both bettors and the keeper (100 per live market) need mUSDC, from pm-AMM's faucet:

```bash
for k in creator bettor1 bettor2 inplay-keeper; do
  curl -s -X POST https://pm-amm-devnet.vercel.app/api/faucet -H 'content-type: application/json' \
    --data "{\"wallet\":\"$(solana-keygen pubkey "$DEMO_KEYS/$k.json")\"}"; echo " <- $k"
done
```

## 5. Services

```bash
devnet/02-start.sh                        # mock feeds, two reporters, crank, in-play keeper
CORS_ORIGIN=<web app URL> devnet/run-aggregator.sh
```

Logs are in `$DEMO_KEYS/run/`. `CORS_ORIGIN` must be the web app's exact origin, or the browser
blocks every request.

## 6. Web app (Metis-Markets)

```
NEXT_PUBLIC_API_URL=<aggregator URL>
NEXT_PUBLIC_METIS_CLUSTER=devnet
NEXT_PUBLIC_METIS_PROGRAM=<core program id>
NEXT_PUBLIC_ORACLE_PROGRAM=<oracle program id>
NEXT_PUBLIC_DEVNET_USDC_MINT=3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ
SOLANA_RPC_URL_DEVNET=<your devnet RPC>   # server-side only
```

## 7. Markets

```bash
devnet/03-markets.sh seed                 # standing markets hours away
devnet/03-markets.sh live 330             # demo market: kickoff in 5½ min, then a 7-minute live window
devnet/04-settle.sh <matchId> 2 0         # after the live window ends, within ~10 min of kickoff
```

Open the demo market before kickoff and keep that page: once kickoff passes the market leaves the
events board, but its page keeps working.

## If something fails

- **`01-setup.sh` stopped halfway:** fix the cause and run it again; finished steps are skipped.
- **A service is DOWN:** read its log in `$DEMO_KEYS/run/`, then run `02-start.sh` again.
- **The keeper skips a market:** its quote mint isn't mUSDC, or kickoff passed long before the
  keeper saw it.
- **The market was cancelled:** no result reached the oracle within ~10 minutes of kickoff.
