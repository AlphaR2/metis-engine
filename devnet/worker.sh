#!/usr/bin/env bash
# The hosted worker: everything that must run in the background for the demo, in one container.
# Oracle keepers + crank + mock providers (02-start.sh), kept alive by a watchdog in the foreground:
# if a keeper, the crank or a provider dies, it starts them again.
#
# Environment (set on the host, never in the image):
#   RPC_URL            a devnet RPC endpoint
#   METIS_KEYS_B64     from devnet/pack-secrets.sh (unpacked once, into DEMO_KEYS)
#   DEMO_KEYS          where keys and state live: a persistent volume, default /data/keys
#   DIRECTOR_TOKEN     shared with the website (DEMO_DIRECTOR_TOKEN): required, the demo director refuses without it
#   FOOTBALL_DATA_KEY  optional: football-data.org token, enables the demo's "Real result" option
#   PORT               the demo director listens here (default 8090)
set -euo pipefail
cd "$(dirname "$0")/.."
export NET=${NET:-devnet}
export DEMO_KEYS=${DEMO_KEYS:-/data/keys}
: "${RPC_URL:?set RPC_URL to a devnet RPC endpoint}"

mkdir -p "$DEMO_KEYS"; chmod 700 "$DEMO_KEYS"
if [ ! -f "$DEMO_KEYS/operator.json" ]; then
  : "${METIS_KEYS_B64:?set METIS_KEYS_B64 (from devnet/pack-secrets.sh) for the first start}"
  # (a bundle packed on a Mac carries macOS file metadata that GNU tar warns about: harmless, so those lines are dropped)
  printf '%s' "$METIS_KEYS_B64" | base64 -d | tar -xzf - -C "$DEMO_KEYS" 2> >(grep -v "Ignoring unknown extended header" >&2 || true)
  chmod 600 "$DEMO_KEYS"/*.json
  echo "keys unpacked into $DEMO_KEYS"
fi

# the football-data.org token for the demo's "Real result" option, kept in a file the mock provider reads
if [ -n "${FOOTBALL_DATA_KEY:-}" ]; then (umask 077; printf '%s' "$FOOTBALL_DATA_KEY" > "$DEMO_KEYS/football-data.key"); fi

devnet/02-start.sh
# the watchdog, in the foreground (it is the container's main process): every 20 s, if any background process
# is gone, start the set again
while sleep 20; do
  for p in "$DEMO_KEYS"/run/*.pid; do
    [ -f "$p" ] || continue
    kill -0 "$(cat "$p")" 2>/dev/null || { echo "$(basename "$p" .pid) died: restarting the set"; devnet/02-start.sh >/dev/null; break; }
  done
done
