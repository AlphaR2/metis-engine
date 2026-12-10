#!/usr/bin/env node
"use strict";
// The demo director: the one small HTTP service that lets a guest run the demo from the website.
//
//   GET  /v1/config                   what the demo offers: modes, faucet amounts, timers
//   POST /v1/faucet   {wallet, ip}    metered: 0.05 SOL (topped up to that) + 500 eUSDC per wallet per 24 h
//   GET  /v1/fixtures                 the matches a guest may pick from, for mock and for real
//   POST /v1/matches  {mode, fixture, ip}  mode "mock" | "real", fixture an id from /v1/fixtures: registers an oracle fixture, opens a market, and sends the simulated agents in
//   GET  /v1/matches/:id              where the match is: stage, oracle phase and score, market status
//   POST /v1/matches/:id/play {outcome}   mock only: "plays" the match to full time (home | draw | away)
//   GET  /v1/wallet/:address          a wallet's devnet SOL and eUSDC (read-only)
//   GET  /v1/wallet/:address/check    an UNSIGNED test transaction for the wallet to sign (never sent): proves it signs for devnet
//   GET  /v1/health
//
// It drives the same tools an operator would (oracle-keeper create-fixture, metis-ops create-market) and writes
// the mock providers' state files; nothing here is special-cased on chain. Mock results are labelled mock all the
// way down. A real result is football-data.org's own answer for a finished match, released at the end of the live
// window (see mock_provider.py). If nobody plays a mock match, it is played automatically when the live window ends,
// well inside the programs' 20-minute demo cancel timer.
//
// Auth: set DIRECTOR_TOKEN and send it as `x-director-token` (required unless NET=local). The website's server
// is the only caller; the browser never talks to this service. It shares the in-play keeper's node_modules.
const fs = require("fs");
const path = require("path");
const http = require("http");
const { spawn } = require("child_process");
const { createRequire } = require("module");

const req = createRequire(path.join(__dirname, "..", "inplay-keeper", "package.json"));
const {
  Connection, Keypair, PublicKey, SystemProgram, Transaction, sendAndConfirmTransaction, LAMPORTS_PER_SOL,
} = req("@solana/web3.js");
const {
  getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, createMintToInstruction, getAccount,
} = req("@solana/spl-token");

const env = (k, d) => process.env[k] ?? (d !== undefined ? d : (() => { throw new Error(`set ${k}`); })());
const NET = env("NET", "devnet");
const PORT = Number(env("DIRECTOR_PORT", "8090"));
const HOST = env("DIRECTOR_HOST", NET === "local" ? "127.0.0.1" : "0.0.0.0");
const TOKEN = process.env.DIRECTOR_TOKEN || "";
if (!TOKEN && NET !== "local") throw new Error("set DIRECTOR_TOKEN");
const RPC_URL = env("RPC_URL");
const D = env("DEMO_KEYS");
const RUN = env("RUN_DIR", path.join(D, "run"));
const MINT = new PublicKey(env("MINT"));
const OPS = env("OPS_BIN");
const KEEPER = env("KEEPER_BIN");

const CREATE_SECS = Number(env("CREATE_SECS", "60"));      // room for opening the fixture and market before the pool is usable
const POOL_SECS = Number(env("POOL_SECS", "90"));        // matching: how long the pool is open once the market exists
const LIVE_SECS = Number(env("INPLAY_DURATION_SECS", "360")); // capital: the live window, the same number the in-play keeper uses (pm-AMM needs at least 5 minutes)
const RESULT_EARLY = 60;  // the result is released this long before the window ends, so the oracle has time to settle well inside the cancel timer
const FAUCET_SOL = Number(env("FAUCET_SOL", "0.05"));
const FAUCET_USDC = Number(env("FAUCET_USDC", "500"));
const FAUCET_FLOOR_SOL = Number(env("FAUCET_FLOOR_SOL", "1"));   // the faucet stops handing out SOL below this
const FAUCET_PER_IP = Number(env("FAUCET_PER_IP", "3"));
const FAUCET_DAILY_CAP = Number(env("FAUCET_DAILY_CAP", "300"));
const MAX_ACTIVE = Number(env("MAX_ACTIVE_MATCHES", "8"));
const MAX_ACTIVE_PER_IP = Number(env("MAX_ACTIVE_PER_IP", "2"));
const CREATOR_FLOOR_SOL = Number(env("CREATOR_FLOOR_SOL", "0.1"));
const DAY = 24 * 3600;

const load = (f) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(path.join(D, f), "utf8"))));
const faucet = load("faucet.json");   // the mint authority and the SOL pool
const creator = load("creator.json");
const inplay = fs.existsSync(path.join(D, "inplay-keeper.json")) ? load("inplay-keeper.json") : null;
const conn = new Connection(RPC_URL, "confirmed");

const now = () => Math.floor(Date.now() / 1000);
const log = (...a) => console.log(new Date().toISOString(), ...a);

// ── persistent state: one JSON file, written atomically ──────────────────────────────────────────────────────────
const STORE = path.join(RUN, "director.json");
let store = { grants: {}, ipGrants: {}, sessions: {}, dayGrants: [] };
try { store = { ...store, ...JSON.parse(fs.readFileSync(STORE, "utf8")) }; } catch { /* first start */ }
const atomic = (file, text) => { const t = `${file}.${process.pid}.tmp`; fs.writeFileSync(t, text); fs.renameSync(t, file); };
const save = () => atomic(STORE, JSON.stringify(store));

// the faucet key signs for the faucet, the stocking of the creator and keeper, and nothing else: one at a time, so its
// transactions never race each other
let chain = Promise.resolve();
const exclusive = (fn) => { const run = chain.then(fn, fn); chain = run.catch(() => {}); return run; };

function exec(cmd, args, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { env: { ...process.env, KEEPER_RPC_URL: RPC_URL, ...extraEnv } });
    let out = "", err = "";
    p.stdout.on("data", (b) => (out += b));
    p.stderr.on("data", (b) => (err += b));
    p.on("error", reject);
    p.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`${path.basename(cmd)} ${args[0]} failed: ${(err || out).trim().slice(-400)}`))));
  });
}
const field = (text, name) => (text.match(new RegExp(`^${name}:\\s+(\\S+)`, "m")) || [])[1];

// ── faucet ───────────────────────────────────────────────────────────────────────────────────────────────────────
// "unknown" is what the website sends when it can't tell who is asking (no trusted proxy in front): everyone would share
// one bucket and lock each other out, so a caller with no known address is limited by wallet only.
const knownIp = (ip) => (ip && ip !== "unknown" ? ip : "");
const isWallet = (w) => { try { return typeof w === "string" && new PublicKey(w).toBytes().length === 32; } catch { return false; } };
const prune = (list, t) => list.filter((x) => t - x < DAY);

async function grant(wallet, rawIp) {
  const ip = knownIp(rawIp);
  if (!isWallet(wallet)) throw httpErr(400, "That isn't a Solana wallet address.");
  const t = now();
  const last = store.grants[wallet];
  if (last && t - last < DAY) throw httpErr(429, `This wallet already got test funds. Try again in ${Math.ceil((DAY - (t - last)) / 3600)} h.`, DAY - (t - last));
  const ipList = prune(store.ipGrants[ip] || [], t);
  if (ip && ipList.length >= FAUCET_PER_IP) throw httpErr(429, "Too many requests from this network today.", DAY);
  store.dayGrants = prune(store.dayGrants, t);
  if (store.dayGrants.length >= FAUCET_DAILY_CAP) throw httpErr(503, "The faucet is out of test funds for today.", 3600);
  const pool = (await conn.getBalance(faucet.publicKey)) / LAMPORTS_PER_SOL;
  if (pool < FAUCET_FLOOR_SOL) throw httpErr(503, "The faucet is out of test funds for now.", 3600);

  const to = new PublicKey(wallet);
  const ata = getAssociatedTokenAddressSync(MINT, to, true);
  const have = (await conn.getBalance(to)) / LAMPORTS_PER_SOL;
  const topUp = Math.max(0, Math.round((FAUCET_SOL - have) * LAMPORTS_PER_SOL));
  const tx = new Transaction();
  if (topUp > 0) tx.add(SystemProgram.transfer({ fromPubkey: faucet.publicKey, toPubkey: to, lamports: topUp }));
  tx.add(createAssociatedTokenAccountIdempotentInstruction(faucet.publicKey, ata, to, MINT));
  tx.add(createMintToInstruction(MINT, ata, faucet.publicKey, BigInt(FAUCET_USDC) * 1_000_000n));
  const signature = await exclusive(() => sendAndConfirmTransaction(conn, tx, [faucet]));
  store.grants[wallet] = t;
  if (ip) store.ipGrants[ip] = [...ipList, t];
  store.dayGrants.push(t);
  save();
  log("faucet", wallet, `+${topUp / LAMPORTS_PER_SOL} SOL +${FAUCET_USDC} eUSDC`);
  return { signature, sol: topUp / LAMPORTS_PER_SOL, usdc: FAUCET_USDC };
}

// keeps the keys that seed markets stocked; eUSDC is ours to mint
async function topUpUsdc(owner, below, to) {
  const ata = getAssociatedTokenAddressSync(MINT, owner, true);
  let bal = 0n;
  try { bal = (await getAccount(conn, ata)).amount; } catch { /* no account yet */ }
  if (bal >= BigInt(below) * 1_000_000n) return;
  const tx = new Transaction()
    .add(createAssociatedTokenAccountIdempotentInstruction(faucet.publicKey, ata, owner, MINT))
    .add(createMintToInstruction(MINT, ata, faucet.publicKey, BigInt(to) * 1_000_000n));
  await exclusive(() => sendAndConfirmTransaction(conn, tx, [faucet]));
  log("stocked", owner.toBase58(), `to ${to} eUSDC`);
}

// ── matches ──────────────────────────────────────────────────────────────────────────────────────────────────────
const TEAMS = [["Nigeria", "Ghana"], ["Senegal", "Cameroon"], ["Egypt", "Morocco"], ["Ivory Coast", "Algeria"], ["Brazil", "Argentina"], ["France", "Spain"],
  ["Germany", "Italy"], ["England", "Netherlands"], ["Portugal", "Belgium"], ["Mexico", "USA"]];
const mockList = () => TEAMS.map(([home, away], i) => ({ id: `m${i}`, home, away, competition: "Mock match" }));
// what a guest may pick from: the real ones show no score (the result is the point of the demo)
const fixtureList = () => ({
  mock: mockList(),
  real: realList().map((m) => ({ id: String(m.id), home: m.home, away: m.away, competition: m.competition || "" })),
});
const OUTCOMES = { home: [2, 1], draw: [1, 1], away: [0, 2] };
const files = () => [1, 2].map((i) => path.join(RUN, `mock-${i}.json`));
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return d; } };
const setMock = (id, state) => { for (const f of files()) { const s = readJson(f, {}); s[id] = state; atomic(f, JSON.stringify(s)); } };
const realList = () => readJson(path.join(D, "real-matches.json"), []).filter((m) => m && m.id && m.home && m.away);
const realReady = () => realList().length > 0 && fs.existsSync(process.env.FOOTBALL_DATA_KEY_FILE || "");

function nextNonce() {
  const f = path.join(D, "nonce");
  const last = Number(fs.existsSync(f) ? fs.readFileSync(f, "utf8") : 0) || 0;
  const n = Math.max(now(), last + 1);
  atomic(f, String(n));
  return n;
}

async function createMatch(mode, rawIp, fixture) {
  const ip = knownIp(rawIp);
  if (mode === "real" && !realReady()) throw httpErr(409, "The real-result option isn't set up on this server.");
  if (mode !== "mock" && mode !== "real") throw httpErr(400, "mode must be mock or real");
  const active = Object.values(store.sessions).filter((s) => !s.done);
  if (active.length >= MAX_ACTIVE) throw httpErr(503, "The demo is busy. Try again in a few minutes.", 120);
  if (ip && active.filter((s) => s.ip === ip).length >= MAX_ACTIVE_PER_IP) throw httpErr(429, "You already have matches running. Let one finish first.", 120);
  if ((await conn.getBalance(creator.publicKey)) / LAMPORTS_PER_SOL < CREATOR_FLOOR_SOL) throw httpErr(503, "The demo is refilling. Try again later.", 600);

  // Opening a match is a few finalized transactions (about a minute), so the request answers at once with a match
  // that is still "creating"; the page polls it. The kickoff leaves room for that minute before the pool opens.
  // Guests' matches open side by side: each is its own fixture and market, and nonces are handed out in order.
  const chosenReal = mode === "real" && fixture ? realList().find((m) => String(m.id) === String(fixture)) : null;
  if (mode === "real" && fixture && !chosenReal) throw httpErr(404, "That match isn't available any more. Pick another.");
  const chosenMock = mode === "mock" && fixture ? mockList().find((m) => m.id === String(fixture)) : null;
  if (mode === "mock" && fixture && !chosenMock) throw httpErr(404, "That match isn't available any more. Pick another.");
  const real = mode === "real" ? chosenReal || pick(realList()) : null;
  const [home, away] = real ? [real.home, real.away] : chosenMock ? [chosenMock.home, chosenMock.away] : pick(TEAMS);
  const id = `${mode === "real" ? "R" : "M"}${now()}${Math.floor(Math.random() * 90 + 10)}`;
  const kickoff = now() + CREATE_SECS + POOL_SECS;
  const s = { id, mode, home, away, market: null, oracle: null, root: null, kickoff, created: now(), ip: ip || "", liveEndsAt: kickoff + LIVE_SECS, resultAt: kickoff + LIVE_SECS - RESULT_EARLY, played: null, done: false, error: null };
  store.sessions[id] = s; save();
  (async () => {
    const out = await exec(KEEPER, ["create-fixture", "--kickoff", String(kickoff), "--id", `football-data=${id}`], { KEEPER_KEYPAIR: path.join(D, "reporter1.json") });
    const root = field(out, "fixture_root"), oracle = field(out, "oracle");
    if (!root || !oracle) throw new Error(`create-fixture: ${out.slice(-200)}`);
    s.root = root; s.oracle = oracle; save();

    const watchFile = path.join(RUN, "watch.json");
    atomic(watchFile, JSON.stringify([...readJson(watchFile, []), { fixture_root: root, external_id: id }]));
    setMock(id, real ? { real: true, real_id: String(real.id), release_at: kickoff + LIVE_SECS - RESULT_EARLY } : { status: "SCHEDULED", home: null, away: null });

    const league = real ? "Demo (real result)" : "Demo (mock match)";
    const made = await exec(OPS, ["create-market", "--creator", path.join(D, "creator.json"), "--mint", MINT.toBase58(), "--oracle", oracle,
      "--nonce", String(nextNonce()), "--condition", "home-win", "--question", `Will ${home} beat ${away}?`,
      "--rubric-yes", `YES if ${home} lead after 90 minutes, stoppage time included.`,
      "--rubric-no", "NO otherwise, after 90 minutes. Extra time and penalties do not count.",
      "--label-yes", `${home} win`, "--label-no", `Draw or ${away}`, "--league", league], { RPC_URL });
    const market = field(made, "market");
    if (!market) throw new Error(`create-market: ${made.slice(-200)}`);
    s.market = market; save();
    log("match", id, mode, `${home} v ${away}`, market);
    runCrowd(s).catch((e) => log("crowd", id, e.message));
  })().catch((e) => {
    log("create failed", id, e.message);
    s.error = "The match couldn't be opened. Start another."; s.done = true; save();
  });
  return view(s, {});
}
const pick = (a) => a[Math.floor(Math.random() * a.length)];

// ── the crowd: simulated agents that back a side in the pool before the guest does ─────────────────────────────────
// Each agent is a real wallet with test money, so its bet is a real transaction in the pool. They are labelled agents
// everywhere; nobody is told they are people.
const AGENTS = [
  { name: "Atlas", style: "backs the favourite", lean: 0.7, stakes: [20, 30, 40] },
  { name: "Nova", style: "fades the crowd", lean: 0.35, stakes: [10, 15, 25] },
  { name: "Quill", style: "small, steady stakes", lean: 0.55, stakes: [5, 8, 10] },
  { name: "Helix", style: "follows the pool", lean: 0.6, stakes: [12, 18, 25] },
  { name: "Mira", style: "waits, then commits", lean: 0.5, stakes: [15, 20, 35] },
  { name: "Rook", style: "big and bold", lean: 0.45, stakes: [30, 45, 60] },
];
const CROWD_SOL = Number(env("CROWD_SOL", "0.05"));       // an agent's SOL top-up when it runs low
const CROWD_USDC = Number(env("CROWD_USDC", "400"));      // an agent's eUSDC stock
const AGENT_DIR = path.join(D, "agents");
let agentKeys = null;
function agents() {
  if (agentKeys) return agentKeys;
  fs.mkdirSync(AGENT_DIR, { recursive: true, mode: 0o700 });
  agentKeys = AGENTS.map((a) => {
    const file = path.join(AGENT_DIR, `${a.name.toLowerCase()}.json`);
    if (!fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify(Array.from(Keypair.generate().secretKey)), { mode: 0o600 });
    const key = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(file, "utf8"))));
    return { ...a, file, key };
  });
  return agentKeys;
}
// keeps every agent stocked: eUSDC is ours to mint; SOL comes from the faucet's pool while it is above its floor
async function stockAgents() {
  const all = agents();
  const pool = (await conn.getBalance(faucet.publicKey)) / LAMPORTS_PER_SOL;
  let spare = pool - FAUCET_FLOOR_SOL - 0.5;
  for (const a of all) {
    try {
      const have = (await conn.getBalance(a.key.publicKey)) / LAMPORTS_PER_SOL;
      if (have < CROWD_SOL * 0.6 && spare > CROWD_SOL) {
        const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: faucet.publicKey, toPubkey: a.key.publicKey, lamports: Math.round(CROWD_SOL * LAMPORTS_PER_SOL) }));
        await exclusive(() => sendAndConfirmTransaction(conn, tx, [faucet]));
        spare -= CROWD_SOL;
      }
      await topUpUsdc(a.key.publicKey, Math.round(CROWD_USDC / 2), CROWD_USDC);
    } catch (e) { log("stock agent", a.name, e.message); }
  }
}
// a small fixed hash, so the same match always draws the same crowd
const hash = (text) => { let h = 2166136261; for (const c of text) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0; return h; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runCrowd(s) {
  if (!s.market) return;
  s.crowd = s.crowd || [];
  const order = agents().slice().sort((a, b) => hash(s.id + a.name) - hash(s.id + b.name));
  let at = now() + 2;
  for (const a of order) {
    const h = hash(`${s.id}:${a.name}`);
    const side = (h % 100) / 100 < a.lean ? 0 : 1;               // 0 backs "home win", 1 backs "draw or away"
    const usdc = a.stakes[(h >>> 8) % a.stakes.length];
    at += 5 + (h % 5);                                           // 5 to 9 seconds apart, so the pool visibly fills
    if (at > s.kickoff - 12) break;                              // never at the last moment: the guest gets the open window
    await sleep(Math.max(0, at - now()) * 1000);
    if (s.error || now() > s.kickoff - 8) break;
    try {
      await exec(OPS, ["bet", "--bettor", a.file, "--market", s.market, "--mint", MINT.toBase58(), "--side", String(side), "--usdc", String(usdc)], { RPC_URL });
      s.crowd.push({ agent: a.name, style: a.style, side, usdc, at: now() });
      save();
    } catch (e) { log("agent bet failed", a.name, e.message.slice(0, 160)); }
  }
}

function play(s, outcome, auto) {
  if (s.mode !== "mock") throw httpErr(409, "A real result can't be played: it comes from the provider.");
  if (!s.market || s.played) return;
  const [h, a] = OUTCOMES[outcome];
  setMock(s.id, { status: "FINISHED", duration: "REGULAR", home: h, away: a, ht_home: Math.min(h, 1), ht_away: Math.min(a, 1) });
  s.played = { at: now(), home: h, away: a, auto: !!auto };
  save();
  log("played", s.id, `${h}-${a}`, auto ? "(auto)" : "");
}

// what the chain says right now, cached a few seconds so a busy page can't hammer the RPC
const peek = new Map();
async function observe(s) {
  const hit = peek.get(s.id);
  if (hit && Date.now() - hit.at < 4000) return hit.v;
  if (!s.market) return {};
  const [m, o] = await Promise.allSettled([exec(OPS, ["show", "--market", s.market], { RPC_URL }), exec(KEEPER, ["show", s.root])]);
  const v = {};
  if (m.status === "fulfilled") v.market = { status: field(m.value, "status"), kickoff: Number(field(m.value, "kickoff")) || null, resolvedAt: Number((m.value.match(/resolved_at:\s+(\d+)/) || [])[1]) || null };
  if (o.status === "fulfilled") {
    const sc = (o.value.match(/^score:\s+\((\d+),\s*(\d+)\)/m) || []);
    v.oracle = { phase: field(o.value, "status"), score: sc[1] !== undefined ? [Number(sc[1]), Number(sc[2])] : null, finalized: /finalized:\s+true/.test(o.value), voided: /voided:\s+true/.test(o.value) };
  }
  peek.set(s.id, { at: Date.now(), v });
  return v;
}

function stageOf(s, v, t) {
  if (s.error) return "failed";
  if (!s.market) return "creating";
  const ms = v.market && v.market.status;
  if (ms === "Settled") return "settled";
  if (ms === "Cancelled" || ms === "Canceled" || (v.oracle && v.oracle.voided)) return "cancelled";
  if (v.oracle && v.oracle.finalized) return "settling";
  if (t < s.kickoff) return "matching";
  if (v.oracle && !["Scheduled", undefined].includes(v.oracle.phase) && s.played) return "result";
  return t < s.liveEndsAt ? "live" : "result";
}

function view(s, v) {
  const t = now();
  const stage = stageOf(s, v, t);
  return {
    id: s.id, mode: s.mode, home: s.home, away: s.away, market: s.market, kickoff: s.kickoff, liveEndsAt: s.liveEndsAt,
    stage, now: t, played: s.played, error: s.error, canPlay: !!s.market && s.mode === "mock" && !s.played && t >= s.kickoff && stage !== "settled" && stage !== "cancelled",
    autoPlayAt: s.mode === "mock" ? s.resultAt : null, resultAt: s.resultAt, oracle: v.oracle || null, marketStatus: v.market ? v.market.status : null,
    crowd: s.crowd || [],
    resultSource: s.mode === "real" ? "football-data.org (a finished real match)" : "mock provider (labelled)",
  };
}

// background duties, every few seconds
async function tick() {
  const t = now();
  for (const s of Object.values(store.sessions)) {
    if (s.done) continue;
    if (s.mode === "mock" && s.market && !s.played && t >= s.resultAt) play(s, pick(["home", "draw", "away"]), true);
    if (t > s.liveEndsAt + 900 || t > s.kickoff + 1500) { s.done = true; s.doneAt = t; save(); }
  }
  // drop finished matches from the keepers' watch list, so a long-running demo keeps its rounds short
  const live = new Set(Object.values(store.sessions).filter((s) => !s.done).map((s) => s.root));
  const watchFile = path.join(RUN, "watch.json");
  const cur = readJson(watchFile, null);
  if (Array.isArray(cur)) {
    const known = new Set(Object.values(store.sessions).map((s) => s.root));
    const keep = cur.filter((w) => live.has(w.fixture_root) || !known.has(w.fixture_root));
    if (keep.length !== cur.length) atomic(watchFile, JSON.stringify(keep));
  }
  for (const [id, s] of Object.entries(store.sessions)) if (s.doneAt && t - s.doneAt > 6 * 3600) delete store.sessions[id];
}

// ── http ─────────────────────────────────────────────────────────────────────────────────────────────────────────
function httpErr(status, message, retry) { const e = new Error(message); e.status = status; e.retry = retry; return e; }
const send = (res, status, body, headers = {}) => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
  res.end(JSON.stringify(body));
};
const body = (r) => new Promise((ok, no) => {
  let t = ""; r.on("data", (c) => { t += c; if (t.length > 2000) { no(httpErr(413, "Request too large.")); r.destroy(); } });
  r.on("end", () => { try { ok(t ? JSON.parse(t) : {}); } catch { no(httpErr(400, "Invalid request.")); } });
});

const server = http.createServer(async (rq, res) => {
  try {
    const url = new URL(rq.url, "http://x");
    const p = url.pathname.replace(/\/+$/, "");
    if (p === "/v1/health") return send(res, 200, { ok: true });
    if (TOKEN && rq.headers["x-director-token"] !== TOKEN) return send(res, 401, { message: "Not allowed." });
    if (rq.method === "GET" && p === "/v1/config") {
      const pool = (await conn.getBalance(faucet.publicKey)) / LAMPORTS_PER_SOL;
      return send(res, 200, {
        network: NET === "local" ? "local" : "devnet", mint: MINT.toBase58(), symbol: "eUSDC",
        faucet: { sol: FAUCET_SOL, usdc: FAUCET_USDC, open: pool >= FAUCET_FLOOR_SOL },
        modes: { mock: true, real: realReady() }, poolSecs: POOL_SECS + CREATE_SECS, liveSecs: LIVE_SECS,
      });
    }
    if (rq.method === "POST" && p === "/v1/faucet") { const b = await body(rq); return send(res, 200, await grant(b.wallet, String(b.ip || ""))); }
    if (rq.method === "GET" && p === "/v1/fixtures") return send(res, 200, fixtureList());
    if (rq.method === "POST" && p === "/v1/matches") { const b = await body(rq); return send(res, 200, await createMatch(b.mode, String(b.ip || ""), b.fixture === undefined ? "" : String(b.fixture).slice(0, 20))); }
    const w = p.match(/^\/v1\/wallet\/([1-9A-HJ-NP-Za-km-z]{32,44})(\/check)?$/);
    if (w && rq.method === "GET") {
      let owner;
      try { owner = new PublicKey(w[1]); } catch { throw httpErr(400, "That isn't a Solana wallet address."); }
      if (w[2]) {
        // A harmless self-transfer of 1 lamport, built for this wallet and left unsigned. The page asks the wallet to
        // sign it so a wrong network or an unsupported wallet shows up now, not at the first bet. It is never sent.
        const { blockhash } = await conn.getLatestBlockhash("confirmed");
        const tx = new Transaction({ feePayer: owner, recentBlockhash: blockhash })
          .add(SystemProgram.transfer({ fromPubkey: owner, toPubkey: owner, lamports: 1 }));
        return send(res, 200, { transaction: tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64") });
      }
      const lamports = await conn.getBalance(owner);
      let usdc = 0n;
      try { usdc = (await getAccount(conn, getAssociatedTokenAddressSync(MINT, owner, true))).amount; } catch { /* no account yet */ }
      return send(res, 200, { sol: lamports / LAMPORTS_PER_SOL, usdc: Number(usdc) / 1_000_000 });
    }
    const m = p.match(/^\/v1\/matches\/([A-Za-z0-9]+)(\/play)?$/);
    if (m) {
      const s = store.sessions[m[1]];
      if (!s) return send(res, 404, { message: "No such match." });
      if (rq.method === "POST" && m[2]) {
        const b = await body(rq);
        if (!OUTCOMES[b.outcome]) throw httpErr(400, "outcome must be home, draw or away");
        if (now() < s.kickoff) throw httpErr(409, "The match hasn't kicked off yet.");
        play(s, b.outcome, false);
      } else if (rq.method !== "GET") return send(res, 405, { message: "Not allowed." });
      return send(res, 200, view(s, await observe(s)));
    }
    send(res, 404, { message: "Not found." });
  } catch (e) {
    const status = e.status || 500;
    if (status === 500) log("error", e.message);
    send(res, status, { message: status === 500 ? "The demo hit a problem. Try again." : e.message }, e.retry ? { "retry-after": String(e.retry) } : {});
  }
});

server.listen(PORT, HOST, async () => {
  log("demo director on", `${HOST}:${PORT}`, "net", NET, "mint", MINT.toBase58(), `pool ${POOL_SECS}s (+${CREATE_SECS}s to open) live ${LIVE_SECS}s`);
  setInterval(() => tick().catch((e) => log("tick", e.message)), 3000);
  const stock = async () => {
    try {
      await topUpUsdc(creator.publicKey, 100, 1000);
      if (inplay) await topUpUsdc(inplay.publicKey, 300, 1000);
    } catch (e) { log("stock", e.message); }
    try { await stockAgents(); } catch (e) { log("stock agents", e.message); }
  };
  stock(); setInterval(stock, 120000);
});
process.on("SIGTERM", () => server.close(() => process.exit(0)));
