#!/usr/bin/env python3
"""MOCK football provider for the demo. NOT real match data, except where a match is marked `real`.

Stands in for football-data.org (GET /v4/matches/<id>). A mock response carries `"mock": true` and an
`X-Mock-Provider: true` header, so nothing it says can be mistaken for a real result.

usage: mock_provider.py <port> <state.json>

state.json maps a match id to its state; the file is re-read on every request, so changing it "plays" the match:
  {"<id>": {"status": "FINISHED", "duration": "REGULAR", "home": 2, "away": 1, "ht_home": 1, "ht_away": 0}}
  {"default": {...}}                  used for an id that has no entry
  {"<id>": {"real": true, "real_id": "<football-data match id>", "release_at": <unix>}}
        a REAL result: until `release_at` the match reads SCHEDULED, then the answer is football-data.org's own
        for `real_id` (fetched with the token in the file named by FOOTBALL_DATA_KEY_FILE, cached for 30 s) and
        carries `X-Real-Provider: football-data.org` instead of the mock marks.
A flat {"status": ...} object is also accepted and applies to every match.
"""
import json, os, sys, time, urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer

port, state_file = int(sys.argv[1]), sys.argv[2]
REAL_BASE = os.environ.get("FOOTBALL_DATA_BASE_URL", "https://api.football-data.org/v4")
KEY_FILE = os.environ.get("FOOTBALL_DATA_KEY_FILE", "")
_cache = {}  # real id -> (fetched_at, body)


def read_state():
    # the file is rewritten by other processes: a half-written read is retried instead of failing the keeper
    for _ in range(5):
        try:
            return json.load(open(state_file))
        except (ValueError, OSError):
            time.sleep(0.05)
    return {}


def real_body(real_id):
    hit = _cache.get(real_id)
    if hit and time.time() - hit[0] < 30:
        return hit[1]
    token = open(KEY_FILE).read().strip()
    req = urllib.request.Request(f"{REAL_BASE}/matches/{real_id}", headers={"X-Auth-Token": token})
    with urllib.request.urlopen(req, timeout=15) as r:
        body = json.load(r)
    _cache[real_id] = (time.time(), body)
    return body


class H(BaseHTTPRequestHandler):
    def reply(self, code, body, headers=None):
        data = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json")
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if not self.path.startswith("/v4/matches/"):
            self.send_response(404); self.end_headers(); return
        match_id = self.path.split("?")[0].rstrip("/").split("/")[-1]
        s = read_state()
        if "status" not in s:
            s = s.get(match_id) or s.get("default") or {"status": "SCHEDULED"}
        if s.get("real"):
            if time.time() < s.get("release_at", 0):
                self.reply(200, {"status": "SCHEDULED", "score": {"duration": "REGULAR", "fullTime": {"home": None, "away": None}}},
                           {"x-real-provider": "football-data.org"})
                return
            try:
                self.reply(200, real_body(s["real_id"]), {"x-real-provider": "football-data.org"})
            except Exception:
                self.reply(502, {"error": "football-data.org did not answer"})
            return
        body = {"mock": True, "status": s["status"], "score": {"duration": s.get("duration", "REGULAR"),
                "fullTime": {"home": s.get("home"), "away": s.get("away")},
                "halfTime": {"home": s.get("ht_home"), "away": s.get("ht_away")}}}
        if "reg_home" in s:
            body["score"]["regularTime"] = {"home": s["reg_home"], "away": s["reg_away"]}
        self.reply(200, body, {"x-mock-provider": "true"})

    def log_message(self, *a):
        pass


HTTPServer(("127.0.0.1", port), H).serve_forever()
