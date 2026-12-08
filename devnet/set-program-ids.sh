#!/usr/bin/env bash
# Points the code at NEW program ids, for a fresh deploy (the Market and Config layouts changed when DBC was
# removed, so the old devnet programs' accounts cannot be reused).
#
#   devnet/set-program-ids.sh                 uses target/deploy/metis_core-keypair.json and oracle-keypair.json
#   CORE_KEYPAIR=… ORACLE_KEYPAIR=… devnet/set-program-ids.sh
#
# Make the new keypairs first (keep the old ones: they are the old programs' addresses):
#   mkdir -p target/deploy/old && mv target/deploy/metis_core-keypair.json target/deploy/oracle-keypair.json target/deploy/old/
#   solana-keygen new --no-bip39-passphrase --silent -o target/deploy/metis_core-keypair.json
#   solana-keygen new --no-bip39-passphrase --silent -o target/deploy/oracle-keypair.json
#
# It reads the CURRENT ids from the programs' declare_id! and replaces them everywhere in metis-engine (source,
# tests, scripts). Public addresses only; no secret is read or printed. Then rebuild: devnet/00-build.sh.
set -euo pipefail
ENGINE=$(cd "$(dirname "$0")/.." && pwd); cd "$ENGINE"
CORE_KP=${CORE_KEYPAIR:-target/deploy/metis_core-keypair.json}
ORACLE_KP=${ORACLE_KEYPAIR:-target/deploy/oracle-keypair.json}
new_core=$(solana-keygen pubkey "$CORE_KP"); new_oracle=$(solana-keygen pubkey "$ORACLE_KP")
old_core=$(sed -n 's/^declare_id!("\([1-9A-HJ-NP-Za-km-z]*\)");/\1/p' programs/core/src/lib.rs)
old_oracle=$(sed -n 's/^declare_id!("\([1-9A-HJ-NP-Za-km-z]*\)");/\1/p' programs/oracle/src/lib.rs)
[ -n "$old_core" ] && [ -n "$old_oracle" ] || { echo "could not read the current declare_id!"; exit 1; }
if [ "$old_core" = "$new_core" ] && [ "$old_oracle" = "$new_oracle" ]; then echo "already set: core $new_core oracle $new_oracle"; exit 0; fi
files=$(grep -rlE "$old_core|$old_oracle" . --exclude-dir=target --exclude-dir=node_modules --exclude-dir=.git || true)
for f in $files; do
  sed -i.bak -e "s/$old_core/$new_core/g" -e "s/$old_oracle/$new_oracle/g" "$f" && rm -f "$f.bak"
  echo "updated $f"
done
echo "core   $old_core -> $new_core"
echo "oracle $old_oracle -> $new_oracle"
echo "next: devnet/00-build.sh, and set NEXT_PUBLIC_METIS_PROGRAM=$new_core NEXT_PUBLIC_ORACLE_PROGRAM=$new_oracle in the web env"
