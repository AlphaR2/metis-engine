#!/usr/bin/env bash
# NET=local only: a clean validator with the demo programs and the real Manifest, for rehearsing these
# scripts without spending devnet SOL. Its own ports (RPC 8999), so it cannot collide with another
# validator. Foreground: run it in its own terminal or with &.
set -euo pipefail
export NET=local
. "$(dirname "$0")/common.sh"
for f in "$SO/metis_core.so" "$SO/oracle.so" target/deploy/manifest.so; do [ -f "$f" ] || { echo "missing $f, run NET=local devnet/00-build.sh"; exit 1; }; done
rm -rf "$D/ledger"
# Optional, for rehearsing the in-play stage: pm-AMM's program (dumped from devnet into target/deploy/pmamm.so) and
# Metaplex's token-metadata program. pm-AMM takes any 6-decimal coin, so the rehearsal uses the demo eUSDC that
# 01-setup.sh creates. Absent files mean no pm-AMM.
PMAMM_ARGS=()
[ -f target/deploy/pmamm.so ] && PMAMM_ARGS+=(--bpf-program GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y target/deploy/pmamm.so)
[ -f target/deploy/mpl_token_metadata.so ] && PMAMM_ARGS+=(--bpf-program metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s target/deploy/mpl_token_metadata.so)  # pm-AMM names its YES/NO mints through Metaplex
exec solana-test-validator --reset --quiet --ledger "$D/ledger" --rpc-port 8999 --faucet-port 9999 --gossip-port 8990 --dynamic-port-range 8991-9060 \
  --bpf-program $CORE "$SO/metis_core.so" --bpf-program $ORACLE "$SO/oracle.so" --bpf-program $MANIFEST target/deploy/manifest.so \
  ${PMAMM_ARGS[@]+"${PMAMM_ARGS[@]}"}
