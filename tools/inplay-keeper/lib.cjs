// Pure logic of the in-play keeper: no RPC, no keys, so every rule here is unit-tested.
//
// A Metis market lives in three stages. Before kickoff it is a pari-mutuel pool. At kickoff the
// pool locks and this keeper opens an in-play pm-AMM market on the same question, priced at the
// pool's closing odds. After full time, once the two-reporter oracle has settled the Metis market
// (agreement plus dispute window), the keeper resolves the pm-AMM market to the same side.
//
// The link between the two is deterministic: the pm-AMM market id is the first six bytes of the
// Metis market address. Anyone (the web app, a partner, a judge) can derive the in-play market
// from the Metis one and check that its authority is the published keeper key - no registry.

"use strict";

const STATUS = { Open: 1, Closed: 2, Settled: 3, Cancelled: 4 };
const OUTCOME_YES = 0;
const NAME_MAX_BYTES = 64; // pm-AMM InvalidName: 1-64 bytes
const MIN_RUNWAY_SECS = 330; // pm-AMM needs end_ts >= now + 300; leave room for confirmation

/** pm-AMM market id for a Metis market: its first six address bytes, big-endian (fits a u48). */
function inplayMarketId(metisMarketBytes) {
  if (!metisMarketBytes || metisMarketBytes.length < 6) throw new Error("need a 32-byte address");
  let n = 0;
  for (let i = 0; i < 6; i++) n = n * 256 + metisMarketBytes[i];
  return n;
}

/** pm-AMM wants a price strictly inside (0, 1); keep the opening price off the extremes. */
function openingPriceBps(yesPriceBps) {
  const p = Number.isFinite(yesPriceBps) ? Math.round(yesPriceBps) : 5000;
  return Math.min(9900, Math.max(100, p));
}

/** Truncate to at most NAME_MAX_BYTES of UTF-8 without splitting a character. */
function marketName(title, metisMarket) {
  const base = (title && title.trim()) || `Metis in-play ${metisMarket.slice(0, 8)}`;
  const enc = new TextEncoder();
  if (enc.encode(base).length <= NAME_MAX_BYTES) return base;
  let out = "";
  for (const ch of base) {
    if (enc.encode(out + ch + "…").length > NAME_MAX_BYTES) break;
    out += ch;
  }
  return out + "…";
}

/**
 * Decide what to do for one Metis market.
 *
 * m:   a line of `metis-ops markets-json` (status, primaryEnd, yesPriceBps, winningOutcome, quoteMint, numOutcomes)
 * pm:  the linked pm-AMM market as read from chain, or null if it doesn't exist yet:
 *      { authority, endTs, resolved, lpShares, collateralMint }
 * cfg: { keeper, collateralMint, durationSecs, now }
 *
 * Returns one action: { kind: "open", endTs, priceBps } | { kind: "resolve", side } |
 * { kind: "withdraw" } | { kind: "wait", why } | { kind: "skip", why }.
 */
function decide(m, pm, cfg) {
  const { now } = cfg;
  if (m.numOutcomes !== undefined && m.numOutcomes !== 2) return { kind: "skip", why: "not a two-outcome market" };

  if (!pm) {
    if (m.status !== STATUS.Open && m.status !== STATUS.Closed) return { kind: "skip", why: "pool already finished" };
    if (now < m.primaryEnd) return { kind: "wait", why: "before kickoff" };
    if (m.quoteMint !== cfg.collateralMint) return { kind: "skip", why: "pool quote mint is not pm-AMM's collateral" };
    const endTs = m.primaryEnd + cfg.durationSecs;
    if (endTs - now < MIN_RUNWAY_SECS) return { kind: "skip", why: "too late to open an in-play market" };
    return { kind: "open", endTs, priceBps: openingPriceBps(m.yesPriceBps) };
  }

  if (pm.authority !== cfg.keeper) return { kind: "skip", why: "linked pm-AMM market is not ours (do not trust it)" };

  // pm-AMM lets the LP withdraw only BEFORE resolution, so after trading ends the keeper takes its
  // liquidity out first (once; `cfg.withdrawn` remembers the attempt), then resolves, then redeems.
  const tried = cfg.withdrawn && cfg.withdrawn.has(m.market);
  if (!pm.resolved) {
    if (now <= pm.endTs) return { kind: "wait", why: "in-play market still trading" };
    if (pm.lpShares > 0n && !tried && (m.status === STATUS.Settled || m.status === STATUS.Cancelled)) return { kind: "withdraw" };
    if (m.status === STATUS.Cancelled) return { kind: "skip", why: "pool voided; pm-AMM has no void outcome, left unresolved" };
    if (m.status !== STATUS.Settled) return { kind: "wait", why: "oracle has not settled the pool" };
    return { kind: "resolve", side: m.winningOutcome === OUTCOME_YES ? "yes" : "no" };
  }

  if (!(cfg.redeemed && cfg.redeemed.has(m.market))) return { kind: "redeem" };
  return { kind: "skip", why: "done" };
}

/** Parse `metis-ops markets-json` output: one JSON object per line. */
function parseMarketsJson(text) {
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("{"))
    .map((l) => JSON.parse(l));
}

module.exports = { STATUS, OUTCOME_YES, inplayMarketId, openingPriceBps, marketName, decide, parseMarketsJson, MIN_RUNWAY_SECS };
