#!/usr/bin/env bash
# Picks recently FINISHED real matches from football-data.org for the demo's "Real result" option and writes
# them to $DEMO_KEYS/real-matches.json (the demo director offers one at random per run).
#
#   devnet/real-matches.sh              the last 10 days, every competition your key's plan covers
#
# Needs the key in the file named by FOOTBALL_DATA_KEY_FILE (default $DEMO_KEYS/football-data.key). Read only:
# it sends nothing on chain. Only matches that ended in 90 minutes are kept (no extra time or penalties),
# so the 90-minute result is plain. Re-run it whenever you want fresh fixtures.
set -euo pipefail
. "$(dirname "$0")/common.sh"
KEY_FILE=${FOOTBALL_DATA_KEY_FILE:-$D/football-data.key}
[ -s "$KEY_FILE" ] || { echo "no key at $KEY_FILE (put your football-data.org token there, chmod 600)"; exit 1; }
BASE=${FOOTBALL_DATA_BASE_URL:-https://api.football-data.org/v4}
FROM=$(python3 -I -c 'import datetime;print((datetime.date.today()-datetime.timedelta(days=9)).isoformat())')
TO=$(python3 -I -c 'import datetime;print(datetime.date.today().isoformat())')
OUT=$(curl -fsS -H "X-Auth-Token: $(cat "$KEY_FILE")" "$BASE/matches?status=FINISHED&dateFrom=$FROM&dateTo=$TO") \
  || { echo "football-data.org did not answer (check the key and your plan)"; exit 1; }
printf '%s' "$OUT" | python3 -I -c '
import json, sys
d = json.load(sys.stdin)
keep = []
for m in d.get("matches", []):
    s = m.get("score", {})
    ft = s.get("fullTime", {})
    if m.get("status") != "FINISHED" or s.get("duration") != "REGULAR": continue
    if ft.get("home") is None or ft.get("away") is None: continue
    keep.append({"id": m["id"], "home": m["homeTeam"].get("shortName") or m["homeTeam"]["name"],
                 "away": m["awayTeam"].get("shortName") or m["awayTeam"]["name"],
                 "competition": m.get("competition", {}).get("name", ""), "score": "%s-%s" % (ft["home"], ft["away"])})
keep = keep[-12:]
if not keep: sys.exit("no finished 90-minute matches in the last 10 days for this key")
json.dump(keep, open(sys.argv[1], "w"), indent=1)
for k in keep: print(k["id"], k["home"], "v", k["away"], k["score"], "-", k["competition"])
' "$D/real-matches.json"
echo "wrote $D/real-matches.json"
