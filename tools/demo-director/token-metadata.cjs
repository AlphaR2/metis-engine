#!/usr/bin/env node
"use strict";
// Names the demo coin so wallets show "eUSDC" instead of an unknown token: one Metaplex metadata account for the mint,
// signed by the faucet key (the mint authority). Run once, after devnet/01-setup.sh. Safe to re-run: it says so if
// the metadata already exists.
//
//   RPC_URL=... DEMO_KEYS=... MINT=... node tools/demo-director/token-metadata.cjs [name] [symbol]
const fs = require("fs");
const path = require("path");
const { createRequire } = require("module");
const req = createRequire(path.join(__dirname, "..", "inplay-keeper", "package.json"));
const { Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, sendAndConfirmTransaction } = req("@solana/web3.js");

const METADATA_PROGRAM = new PublicKey("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
const name = process.argv[2] || "eUSDC";
const symbol = process.argv[3] || "eUSDC";
const uri = "";

const str = (v) => { const b = Buffer.from(v, "utf8"); const n = Buffer.alloc(4); n.writeUInt32LE(b.length); return Buffer.concat([n, b]); };

(async () => {
  const conn = new Connection(process.env.RPC_URL, "confirmed");
  const mint = new PublicKey(process.env.MINT);
  const faucet = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(path.join(process.env.DEMO_KEYS, "faucet.json"), "utf8"))));
  const [metadata] = PublicKey.findProgramAddressSync([Buffer.from("metadata"), METADATA_PROGRAM.toBuffer(), mint.toBuffer()], METADATA_PROGRAM);
  if (await conn.getAccountInfo(metadata)) return console.log("metadata already exists for", mint.toBase58());
  // CreateMetadataAccountV3: DataV2 { name, symbol, uri, fee 0, no creators, no collection, no uses }, mutable, no collection details
  const data = Buffer.concat([Buffer.from([33]), str(name), str(symbol), str(uri), Buffer.from([0, 0]), Buffer.from([0]), Buffer.from([0]), Buffer.from([0]), Buffer.from([1]), Buffer.from([0])]);
  const ix = new TransactionInstruction({
    programId: METADATA_PROGRAM, data,
    keys: [
      { pubkey: metadata, isSigner: false, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: faucet.publicKey, isSigner: true, isWritable: false },   // mint authority
      { pubkey: faucet.publicKey, isSigner: true, isWritable: true },    // payer
      { pubkey: faucet.publicKey, isSigner: false, isWritable: false },  // update authority
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
  });
  const sig = await sendAndConfirmTransaction(conn, new Transaction().add(ix), [faucet]);
  console.log(`named ${mint.toBase58()} "${name}" (${symbol}):`, sig);
})().catch((e) => { console.error(e.message || e); process.exit(1); });
