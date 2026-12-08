"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { STATUS, inplayMarketId, openingPriceBps, marketName, decide, parseMarketsJson } = require("./lib.cjs");

const MINT = "3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ";
const KEEPER = "Keeper1111111111111111111111111111111111111";
const cfg = (now) => ({ now, keeper: KEEPER, collateralMint: MINT, durationSecs: 6900 });
const market = (over = {}) => ({ status: STATUS.Open, primaryEnd: 1000, yesPriceBps: 6200, winningOutcome: 255, quoteMint: MINT, numOutcomes: 2, ...over });
const pm = (over = {}) => ({ authority: KEEPER, endTs: 7900, resolved: false, lpShares: 10n, collateralMint: MINT, ...over });

test("market id is the first six address bytes, big-endian, under 2^48", () => {
  const bytes = new Uint8Array(32);
  bytes.set([1, 2, 3, 4, 5, 6, 7]);
  assert.equal(inplayMarketId(bytes), 0x010203040506);
  assert.ok(inplayMarketId(new Uint8Array(32).fill(255)) < 2 ** 48);
});

test("opening price is clamped strictly inside (0,1)", () => {
  assert.equal(openingPriceBps(0), 100);
  assert.equal(openingPriceBps(10000), 9900);
  assert.equal(openingPriceBps(6234.4), 6234);
  assert.equal(openingPriceBps(undefined), 5000);
});

test("names fit pm-AMM's 64-byte limit", () => {
  const long = "Will Manchester United beat Wolverhampton Wanderers by two or more goals at Old Trafford?";
  assert.ok(new TextEncoder().encode(marketName(long, "abc")).length <= 64);
  assert.equal(marketName("", "AbCdEfGhXYZ"), "Metis in-play AbCdEfGh");
  assert.equal(marketName("Short", "x"), "Short");
});

test("waits for kickoff, then opens at the pool's closing price", () => {
  assert.equal(decide(market(), null, cfg(999)).kind, "wait");
  assert.deepEqual(decide(market(), null, cfg(1000)), { kind: "open", endTs: 7900, priceBps: 6200 });
  assert.equal(decide(market({ status: STATUS.Closed }), null, cfg(1200)).kind, "open");
});

test("does not open for a finished pool, a foreign mint, or too late", () => {
  assert.equal(decide(market({ status: STATUS.Settled }), null, cfg(2000)).kind, "skip");
  assert.equal(decide(market({ quoteMint: "Other" }), null, cfg(2000)).kind, "skip");
  assert.equal(decide(market(), null, cfg(7700)).kind, "skip");
});

test("never touches a linked market someone else created", () => {
  assert.match(decide(market({ status: STATUS.Settled, winningOutcome: 0 }), pm({ authority: "Squatter" }), cfg(9000)).why, /not ours/);
});

test("resolves only after the oracle settles and trading has ended", () => {
  const done = { withdrawn: new Set([undefined]) }; // liquidity already taken out
  assert.equal(decide(market({ status: STATUS.Closed }), pm(), cfg(9000)).kind, "wait");
  assert.equal(decide(market({ status: STATUS.Settled, winningOutcome: 0 }), pm(), cfg(7900)).kind, "wait");
  assert.deepEqual(decide(market({ status: STATUS.Settled, winningOutcome: 0 }), pm(), { ...cfg(7901), ...done }), { kind: "resolve", side: "yes" });
  assert.deepEqual(decide(market({ status: STATUS.Settled, winningOutcome: 1 }), pm({ lpShares: 0n }), cfg(7901)), { kind: "resolve", side: "no" });
});

test("takes its liquidity out after trading ends and BEFORE resolving (pm-AMM refuses it after)", () => {
  assert.equal(decide(market({ status: STATUS.Settled, winningOutcome: 0 }), pm(), cfg(7901)).kind, "withdraw");
  assert.equal(decide(market({ status: STATUS.Settled, winningOutcome: 0 }), pm(), cfg(7800)).kind, "wait", "not while trading");
});

test("a voided pool: liquidity back, in-play market left unresolved", () => {
  assert.equal(decide(market({ status: STATUS.Cancelled }), pm(), cfg(9000)).kind, "withdraw");
  assert.match(decide(market({ status: STATUS.Cancelled }), pm({ lpShares: 0n }), cfg(9000)).why, /void/);
});

test("redeems once after resolution, then stops", () => {
  assert.equal(decide(market({ status: STATUS.Settled }), pm({ resolved: true }), cfg(9000)).kind, "redeem");
  assert.equal(decide(market({ status: STATUS.Settled }), pm({ resolved: true }), { ...cfg(9000), redeemed: new Set([undefined]) }).why, "done");
});

test("parses one JSON object per line and ignores noise", () => {
  assert.deepEqual(parseMarketsJson('warning\n{"a":1}\n\n{"a":2}\n'), [{ a: 1 }, { a: 2 }]);
});
