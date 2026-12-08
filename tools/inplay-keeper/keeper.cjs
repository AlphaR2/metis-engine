#!/usr/bin/env node
// In-play keeper: opens a pm-AMM in-play market for every Metis market at kickoff, and resolves it
// from the Metis oracle's settlement after full time. Rules live in lib.cjs (unit-tested); this
// file only reads chain state and sends transactions.
//
// Environment:
//   RPC_URL                 Solana RPC (devnet). Never logged.
//   KEEPER_KEYPAIR          path to the keeper's keypair JSON. It becomes the pm-AMM `authority` of
//                           every in-play market, so publish its PUBLIC key (the web app checks it).
//   METIS_OPS               path to the metis-ops binary built for the same network
//                           (default: ../../target/release/metis-ops). Lists Metis markets.
//   AGGREGATOR_URL          optional; used only to read market titles for the pm-AMM name.
//   INPLAY_SEED_USDC        liquidity the keeper deposits into each in-play market (default 100).
//   INPLAY_DURATION_SECS    in-play trading length after kickoff (default 6900 = 115 min).
//                           Use ~420 for the demo fixture.
//   PMAMM_PROGRAM_ID        default GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y
//   PMAMM_COLLATERAL_MINT   default 3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ (devnet mUSDC)
//   POLL_SECS               default 10. `--once` runs a single pass and exits.

"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { Connection, Keypair, PublicKey, ComputeBudgetProgram } = require("@solana/web3.js");
const { AnchorProvider, Wallet } = require("@anchor-lang/core");
const { PmAmmClient, mapAnchorError } = require("@pm-amm/sdk");
const { inplayMarketId, marketName, decide, parseMarketsJson } = require("./lib.cjs");

const run = promisify(execFile);
const env = (k, d) => (process.env[k] && process.env[k].trim()) || d;

const PROGRAM_ID = new PublicKey(env("PMAMM_PROGRAM_ID", "GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y"));
const COLLATERAL = new PublicKey(env("PMAMM_COLLATERAL_MINT", "3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ"));
const SEED_USDC = Number(env("INPLAY_SEED_USDC", "100"));
const DURATION = Number(env("INPLAY_DURATION_SECS", "6900"));
const POLL_SECS = Number(env("POLL_SECS", "10"));
const METIS_OPS = env("METIS_OPS", path.resolve(__dirname, "../../target/release/metis-ops"));
const AGGREGATOR_URL = env("AGGREGATOR_URL", "");

function log(...a) {
  console.log(new Date().toISOString(), ...a);
}

function loadKeypair(file) {
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(file, "utf8"))));
}

async function metisMarkets() {
  const { stdout } = await run(METIS_OPS, ["markets-json"], { env: process.env, maxBuffer: 64 << 20 });
  return parseMarketsJson(stdout);
}

async function title(metisMarket) {
  if (!AGGREGATOR_URL) return "";
  try {
    const r = await fetch(`${AGGREGATOR_URL}/v1/markets/metis/${metisMarket}/live`, { signal: AbortSignal.timeout(5000) });
    if (!r.ok) return "";
    const j = await r.json();
    return j.display_title || j.title || "";
  } catch {
    return "";
  }
}

async function linked(client, keeper, metisMarket) {
  const id = inplayMarketId(new PublicKey(metisMarket).toBytes());
  const pda = client.marketPda(id);
  const acct = await client.fetchMarket(pda);
  if (!acct) return { id, pda, state: null };
  const lp = await client.fetchLpPosition(pda, keeper).catch(() => null);
  return {
    id,
    pda,
    state: {
      authority: acct.authority.toBase58(),
      endTs: acct.endTs.toNumber(),
      resolved: acct.resolved,
      collateralMint: acct.collateralMint.toBase58(),
      lpShares: lp ? BigInt(lp.shares.toString()) : 0n,
    },
  };
}

async function open(client, keeper, m, link, action) {
  const name = marketName(await title(m.market), m.market);
  const ixs = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
    await client.ix.initializeMarket({ authority: keeper, marketId: link.id, endTs: action.endTs, name, initialPriceBps: action.priceBps }),
    await client.ix.depositLiquidity({ signer: keeper, market: link.pda, amount: Math.round(SEED_USDC * 1e6) }),
  ];
  const sig = await client.sendIxs(ixs);
  log("opened in-play", link.pda.toBase58(), "for", m.market, `price ${action.priceBps}bps`, `ends ${action.endTs}`, sig);
}

async function resolve(client, m, link, action) {
  const sig = await client.send.resolveMarket(link.pda, action.side);
  log("resolved in-play", link.pda.toBase58(), action.side.toUpperCase(), "from Metis settlement of", m.market, sig);
}

async function withdraw(client, link) {
  // Best effort, before resolution: pull the LP out and collect residual YES/NO.
  const steps = [
    ["withdraw liquidity", () => client.send.withdrawLiquidity(link.pda, link.state.lpShares.toString())],
    ["claim LP residuals", () => client.send.claimLpResiduals(link.pda)],
  ];
  await runSteps(steps, link);
}

async function redeem(client, link) {
  // After resolution: the winning tokens the withdrawal returned become USDC.
  await runSteps([["claim winnings", () => client.send.claimWinnings(link.pda)]], link);
}

async function runSteps(steps, link) {
  for (const [label, step] of steps) {
    try {
      log(label, link.pda.toBase58(), await step());
    } catch (e) {
      log(label, "failed", link.pda.toBase58(), explain(e));
    }
  }
}

function explain(e) {
  const a = mapAnchorError(e);
  return a ? `${a.name}${a.msg ? `: ${a.msg}` : ""}` : (e && e.message) || String(e);
}

const withdrawn = new Set(); // markets whose liquidity withdrawal was attempted
const redeemed = new Set(); // markets whose winnings were redeemed
const quiet = new Map(); // market -> last "why", so waits aren't logged every pass

async function pass(client, keeper) {
  const now = Math.floor(Date.now() / 1000);
  const cfg = { now, keeper: keeper.toBase58(), collateralMint: COLLATERAL.toBase58(), durationSecs: DURATION, withdrawn, redeemed };
  for (const m of await metisMarkets()) {
    try {
      const link = await linked(client, keeper, m.market);
      const action = decide(m, link.state, cfg);
      if (action.kind === "open") await open(client, keeper, m, link, action);
      else if (action.kind === "resolve") await resolve(client, m, link, action);
      else if (action.kind === "withdraw") {
        withdrawn.add(m.market); // one attempt: a failure must not hold up resolution
        await withdraw(client, link);
      } else if (action.kind === "redeem") {
        redeemed.add(m.market);
        await redeem(client, link);
      }
      else if (quiet.get(m.market) !== action.why) {
        quiet.set(m.market, action.why);
        if (action.why !== "pool already finished" && action.why !== "done") log(m.market, action.kind, action.why);
      }
    } catch (e) {
      log("error on", m.market, explain(e));
    }
  }
}

async function main() {
  const rpc = env("RPC_URL", "");
  const keyFile = env("KEEPER_KEYPAIR", "");
  if (!rpc || !keyFile) throw new Error("set RPC_URL and KEEPER_KEYPAIR");
  const kp = loadKeypair(keyFile);
  const provider = new AnchorProvider(new Connection(rpc, "confirmed"), new Wallet(kp), { commitment: "confirmed" });
  const client = PmAmmClient.fromProvider(provider, PROGRAM_ID, COLLATERAL);
  log("in-play keeper", kp.publicKey.toBase58(), `seed ${SEED_USDC} | in-play ${DURATION}s | program ${PROGRAM_ID.toBase58()}`);
  const once = process.argv.includes("--once");
  for (;;) {
    try {
      await pass(client, kp.publicKey);
    } catch (e) {
      log("pass failed:", explain(e));
    }
    if (once) break;
    await new Promise((r) => setTimeout(r, POLL_SECS * 1000));
  }
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
