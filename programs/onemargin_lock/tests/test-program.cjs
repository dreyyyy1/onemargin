// End-to-end test of the onemargin_lock Anchor program on devnet.
// Fresh keypair funded by builder -> buy $5 YES on traction market ->
// program lock -> verify balances + LockRecord -> set_credit_in_use(true)
// -> release MUST FAIL (CreditInUse) -> set_credit_in_use(false) ->
// release amount+1 MUST FAIL (InsufficientLocked) -> non-owner release
// MUST FAIL -> wrong-mint release MUST FAIL -> wrong-market release MUST
// FAIL -> release exact PASS, tokens back, LockRecord closed.
// Records test-result.json next to this script. Devnet only.
const fs = require("fs");
const path = require("path");
const { Connection, Keypair, PublicKey, LAMPORTS_PER_SOL, Transaction, TransactionInstruction, ComputeBudgetProgram, SystemProgram } = require("@solana/web3.js");
const { AnchorProvider, Wallet } = require("@anchor-lang/core");
const { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, createTransferInstruction, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID } = require("@solana/spl-token");
const { PmAmmClient } = require("@pm-amm/sdk");
const { marketState, quoteSwap, minOutput } = require("../../hidden_files/pm-amm-helpers.cjs (local dev helper, not in repo)");

const RPCS = ["https://devnet.rpcpool.com", "https://api.devnet.solana.com"];
const PM_PROGRAM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
const USDC_MINT = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
const LOCK_PROGRAM_ID = new PublicKey("Dx9CMximt4CCZP3y6t2xutbcYeX3sNufQhWZvxwsGJg1");
const TRACTION = new PublicKey("78UFirNHG4yQhoQx9jgeEMAN2LrNet8JWzqmq3ifR2ep");
const PRIZE = new PublicKey("CabfgwzKvsUAjZwu3XdxKVdoz7pKkov88SYEEJv68nEr");
const HIDDEN = process.env.ONEMARGIN_HIDDEN_DIR || "./hidden_files"; // local keypairs/fixtures dir (not in repo)
const HERE = __dirname;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { steps: [], txs: {}, checks: {} };
function log(s) { console.log(s); out.steps.push(s); }
function check(name, ok, detail) { out.checks[name] = { ok: !!ok, detail }; log(`CHECK ${name}: ${ok ? "PASS" : "FAIL"} ${detail ?? ""}`); if (!ok) throw new Error(`check failed: ${name}`); }

// ---- raw instruction builders (discriminators from the IDL) ----
const DISC = {
  lock: Buffer.from([21, 19, 208, 43, 237, 62, 255, 87]),
  release: Buffer.from([253, 249, 15, 206, 28, 127, 193, 241]),
  setCreditInUse: Buffer.from([27, 247, 87, 235, 184, 187, 107, 112]),
};
const u64le = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const lockRecordPda = (owner, market, mint) =>
  PublicKey.findProgramAddressSync([Buffer.from("lock"), owner.toBuffer(), market.toBuffer(), mint.toBuffer()], LOCK_PROGRAM_ID)[0];

function lockIx(owner, market, mint, amountRaw) {
  const record = lockRecordPda(owner, market, mint);
  return new TransactionInstruction({
    programId: LOCK_PROGRAM_ID,
    keys: [
      { pubkey: owner, isSigner: true, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: record, isSigner: false, isWritable: true },
      { pubkey: getAssociatedTokenAddressSync(mint, owner), isSigner: false, isWritable: true },
      { pubkey: getAssociatedTokenAddressSync(mint, record, true), isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: ASSOCIATED_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([DISC.lock, market.toBuffer(), u64le(amountRaw)]),
  });
}
function setCreditIx(owner, market, mint, inUse, creditAmount) {
  const record = lockRecordPda(owner, market, mint);
  return new TransactionInstruction({
    programId: LOCK_PROGRAM_ID,
    keys: [
      { pubkey: owner, isSigner: true, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: record, isSigner: false, isWritable: true },
    ],
    data: Buffer.concat([DISC.setCreditInUse, market.toBuffer(), Buffer.from([inUse ? 1 : 0]), u64le(creditAmount)]),
  });
}
function releaseIx(owner, market, mint, amountRaw, recordOverride) {
  const record = recordOverride ?? lockRecordPda(owner, market, mint);
  return new TransactionInstruction({
    programId: LOCK_PROGRAM_ID,
    keys: [
      { pubkey: owner, isSigner: true, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: record, isSigner: false, isWritable: true },
      { pubkey: getAssociatedTokenAddressSync(mint, owner), isSigner: false, isWritable: true },
      { pubkey: getAssociatedTokenAddressSync(mint, record, true), isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([DISC.release, market.toBuffer(), u64le(amountRaw)]),
  });
}
function parseLockRecord(data) {
  // 8 disc + owner 32 + market 32 + mint 32 + locked u64 + credit u64 + inUse bool + bump u8
  return {
    owner: new PublicKey(data.subarray(8, 40)).toBase58(),
    market: new PublicKey(data.subarray(40, 72)).toBase58(),
    mint: new PublicKey(data.subarray(72, 104)).toBase58(),
    lockedAmount: data.readBigUInt64LE(104).toString(),
    creditAmount: data.readBigUInt64LE(112).toString(),
    creditInUse: data[120] !== 0,
    bump: data[121],
  };
}

let rpcIdx = 0, conn, client, burner;
function connect() {
  conn = new Connection(RPCS[rpcIdx], { commitment: "confirmed", httpAgent: false });
  const provider = new AnchorProvider(conn, new Wallet(burner), { commitment: "confirmed" });
  client = PmAmmClient.fromProvider(provider, PM_PROGRAM_ID, USDC_MINT);
  log(`RPC -> ${RPCS[rpcIdx]}`);
}
function rotateRpc() { rpcIdx = (rpcIdx + 1) % RPCS.length; connect(); }
async function retry(label, fn, tries = 8) {
  let lastErr;
  for (let i = 1; i <= tries; i++) {
    try { return await fn(); } catch (e) {
      lastErr = e; log(`retry ${label} ${i}/${tries}: ${String((e && e.message) || e).slice(0, 160)}`);
      if (i === tries) break; rotateRpc(); await sleep(6000 + i * 2000);
    }
  }
  throw lastErr;
}
async function pollConfirm(sig, label) {
  for (let i = 1; i <= 40; i++) {
    try {
      const st = await conn.getSignatureStatus(sig, { searchTransactionHistory: true });
      const v = st && st.value;
      if (v) {
        if (v.err) throw new Error(`${label} failed on-chain: ${JSON.stringify(v.err)}`);
        if (v.confirmationStatus === "confirmed" || v.confirmationStatus === "finalized") { log(`${label} confirmed ${sig}`); return; }
      }
    } catch (e) { if (String(e.message || "").includes("failed on-chain")) throw e; if (i % 5 === 0) rotateRpc(); }
    await sleep(3000);
  }
  throw new Error(`${label} not confirmed`);
}
const cuIx = () => ComputeBudgetProgram.setComputeUnitLimit({ units: 1400000 });
const ataIx = (payer, owner, mint, allowOffCurve = false) =>
  createAssociatedTokenAccountIdempotentInstruction(payer, getAssociatedTokenAddressSync(mint, owner, allowOffCurve), owner, mint);
async function buildTx(ixs, signer) {
  const tx = new Transaction().add(...ixs);
  tx.recentBlockhash = (await retry("bh", () => conn.getLatestBlockhash("confirmed"))).blockhash;
  tx.feePayer = signer.publicKey;
  tx.sign(signer);
  return tx;
}
async function sendManual(ixs, label, signer) {
  const tx = await buildTx(ixs, signer);
  const sig = await retry(`send ${label}`, () => conn.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 5 }), 4);
  log(`${label} sent ${sig}`);
  await pollConfirm(sig, label);
  return sig;
}
/** Simulate; return {err, logs} — used for must-fail cases. */
async function simulate(ixs, signer) {
  const tx = await buildTx(ixs, signer);
  const sim = await retry("simulate", () => conn.simulateTransaction(tx), 4);
  return { err: sim.value.err, logs: (sim.value.logs || []).join("\n") };
}
async function tokRaw(owner, mint, allowOffCurve = false) {
  for (let i = 0; i < 3; i++) {
    try { const b = await conn.getTokenAccountBalance(getAssociatedTokenAddressSync(mint, owner, allowOffCurve)); return { raw: b.value.amount, ui: Number(b.value.uiAmount ?? 0) }; }
    catch (e) { if (String((e && e.message) || e).includes("could not find account")) return { raw: "0", ui: 0 }; rotateRpc(); await sleep(3000); }
  }
  return { raw: "0", ui: 0 };
}
async function swapManual(market, direction, amountIn, minOut) {
  const signer = burner.publicKey;
  const m = await retry("fetchMarket", () => client.fetchMarket(market));
  const pre = [ataIx(signer, signer, client.yesMint(market)), ataIx(signer, signer, client.noMint(market)), ataIx(signer, signer, m.collateralMint)];
  if (!m.authority.equals(signer)) pre.push(ataIx(signer, m.authority, m.collateralMint, true));
  const ix = await retry("ix.swap", () => client.ix.swap({ signer, market, direction, amountIn, minOutput: minOut, creatorAuthority: m.authority, collateralMint: m.collateralMint }));
  return sendManual([cuIx(), ...pre, ix], `swap ${direction}`, burner);
}

async function main() {
  const walletPath = path.join(HERE, "program-test-wallet.json");
  if (fs.existsSync(walletPath)) burner = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(walletPath, "utf8"))));
  else { burner = Keypair.generate(); fs.writeFileSync(walletPath, JSON.stringify(Array.from(burner.secretKey)), { mode: 0o600 }); }
  out.burner = burner.publicKey.toBase58();
  const builder = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(`${HIDDEN}/builder-wallet.json`, "utf8"))));
  connect();
  log(`burner ${out.burner}`);

  // Program must exist.
  const progInfo = await retry("programInfo", () => conn.getAccountInfo(LOCK_PROGRAM_ID));
  check("programDeployed", !!progInfo && progInfo.executable, `owner=${progInfo?.owner?.toBase58()}`);

  // Fund burner from builder: 0.08 SOL + 20 mUSDC (only if needed).
  const sol0 = await retry("sol0", () => conn.getBalance(burner.publicKey));
  const usdc0 = await tokRaw(burner.publicKey, USDC_MINT);
  if (sol0 < 0.05 * LAMPORTS_PER_SOL || usdc0.ui < 10) {
    const ixs = [];
    if (sol0 < 0.05 * LAMPORTS_PER_SOL) ixs.push(SystemProgram.transfer({ fromPubkey: builder.publicKey, toPubkey: burner.publicKey, lamports: Math.floor(0.08 * LAMPORTS_PER_SOL) }));
    if (usdc0.ui < 10) {
      ixs.push(ataIx(builder.publicKey, burner.publicKey, USDC_MINT));
      ixs.push(createTransferInstruction(getAssociatedTokenAddressSync(USDC_MINT, builder.publicKey), getAssociatedTokenAddressSync(USDC_MINT, burner.publicKey), builder.publicKey, BigInt(20_000_000)));
    }
    out.txs.builderFund = await sendManual(ixs, "builder fund", builder);
  }
  const sol = await retry("solBal", () => conn.getBalance(burner.publicKey));
  check("funded", sol >= 0.03 * LAMPORTS_PER_SOL, `SOL=${(sol / LAMPORTS_PER_SOL).toFixed(4)}`);

  const mkt = await retry("fetchTraction", () => client.fetchMarket(TRACTION));
  const yesMint = mkt.yesMint, noMint = mkt.noMint;
  out.yesMint = yesMint.toBase58(); out.noMint = noMint.toBase58();
  const record = lockRecordPda(burner.publicKey, TRACTION, yesMint);
  out.lockRecord = record.toBase58();

  // Buy $5 YES (skip if already holding from a previous partial run).
  let held = await tokRaw(burner.publicKey, yesMint);
  const recBefore = await retry("recBefore", () => conn.getAccountInfo(record)).catch(() => null);
  if (held.ui === 0 && !recBefore) {
    const amountIn = 5_000_000;
    const q = quoteSwap(mkt, "usdcToYes", amountIn);
    out.txs.buyYes = await swapManual(TRACTION, "usdcToYes", amountIn, minOutput(q));
    held = await tokRaw(burner.publicKey, yesMint);
  }
  check("boughtYes", held.ui > 0 || !!recBefore, `YES=${held.ui} recordExists=${!!recBefore}`);

  // Lock all YES via the program.
  if (!recBefore) {
    out.txs.lock = await sendManual([cuIx(), lockIx(burner.publicKey, TRACTION, yesMint, held.raw)], "program lock", burner);
  }
  const afterLockUser = await tokRaw(burner.publicKey, yesMint);
  const afterLockVault = await tokRaw(record, yesMint, true);
  check("userZeroAfterLock", afterLockUser.ui === 0, `user YES=${afterLockUser.ui}`);
  check("vaultHoldsLocked", BigInt(afterLockVault.raw) > 0n, `vault YES raw=${afterLockVault.raw}`);
  const lockedRaw = afterLockVault.raw;

  const recInfo = await retry("recInfo", () => conn.getAccountInfo(record));
  check("lockRecordExists", !!recInfo, `len=${recInfo?.data.length}`);
  const rec = parseLockRecord(recInfo.data);
  out.lockRecordState = rec;
  check("lockRecordFields", rec.owner === out.burner && rec.market === TRACTION.toBase58() && rec.mint === yesMint.toBase58() && rec.lockedAmount === lockedRaw && rec.creditInUse === false, JSON.stringify(rec));

  // Credit math (client-side, as the app computes it).
  const mkt2 = await retry("fetchTraction2", () => client.fetchMarket(TRACTION));
  const px = marketState(mkt2).price;
  const lockedUi = Number(lockedRaw) / 1e6;
  const gross = lockedUi * px;
  const secsLeft = Math.max(0, mkt2.endTs.toNumber() - Math.floor(Date.now() / 1000));
  const addOn = secsLeft > 86400 ? 0 : secsLeft > 3600 ? 0.3 * ((86400 - secsLeft) / 82800) : 0.3 + 0.2 * ((3600 - secsLeft) / 3600);
  const eff = Math.min(0.9, 0.3 + addOn);
  out.creditMath = { lockedYesUi: lockedUi, yesPrice: px, grossUsd: gross, secsLeft, effectiveHaircut: eff, creditUsd: gross * (1 - eff) };
  log(`credit math: ${JSON.stringify(out.creditMath)}`);
  check("creditPositive", out.creditMath.creditUsd > 0, `$${out.creditMath.creditUsd.toFixed(4)}`);

  // set_credit_in_use(true) -> release must FAIL with CreditInUse (6000/0x1770).
  out.txs.setCreditTrue = await sendManual([setCreditIx(burner.publicKey, TRACTION, yesMint, true, Math.round(out.creditMath.creditUsd * 1e6))], "set_credit_in_use true", burner);
  const recInUse = parseLockRecord((await retry("recInUse", () => conn.getAccountInfo(record))).data);
  check("creditInUseSet", recInUse.creditInUse === true, `creditAmount=${recInUse.creditAmount}`);
  const simBlocked = await simulate([releaseIx(burner.publicKey, TRACTION, yesMint, lockedRaw)], burner);
  check("releaseBlockedWhileCreditInUse", !!simBlocked.err && (simBlocked.logs.includes("CreditInUse") || simBlocked.logs.includes("0x1770")), `err=${JSON.stringify(simBlocked.err)}`);

  // set_credit_in_use(false) -> over-release must FAIL (InsufficientLocked 6001/0x1771).
  out.txs.setCreditFalse = await sendManual([setCreditIx(burner.publicKey, TRACTION, yesMint, false, 0)], "set_credit_in_use false", burner);
  const simOver = await simulate([releaseIx(burner.publicKey, TRACTION, yesMint, (BigInt(lockedRaw) + 1n).toString())], burner);
  check("overReleaseBlocked", !!simOver.err && (simOver.logs.includes("InsufficientLocked") || simOver.logs.includes("0x1771")), `err=${JSON.stringify(simOver.err)}`);

  // Non-owner release (builder signer, owner's record) must FAIL.
  const simNonOwner = await simulate([releaseIx(builder.publicKey, TRACTION, yesMint, lockedRaw, record)], builder);
  check("nonOwnerReleaseBlocked", !!simNonOwner.err, `err=${JSON.stringify(simNonOwner.err)}`);

  // Wrong-mint release (NO mint against the YES record) must FAIL.
  const simWrongMint = await simulate([releaseIx(burner.publicKey, TRACTION, noMint, lockedRaw, record)], burner);
  check("wrongMintReleaseBlocked", !!simWrongMint.err, `err=${JSON.stringify(simWrongMint.err)}`);

  // Wrong-market release (prize market arg against the traction record) must FAIL.
  const simWrongMarket = await simulate([releaseIx(burner.publicKey, PRIZE, yesMint, lockedRaw, record)], burner);
  check("wrongMarketReleaseBlocked", !!simWrongMarket.err, `err=${JSON.stringify(simWrongMarket.err)}`);

  // Exact release PASS -> tokens back, record closed.
  out.txs.release = await sendManual([cuIx(), releaseIx(burner.publicKey, TRACTION, yesMint, lockedRaw)], "program release", burner);
  const finalUser = await tokRaw(burner.publicKey, yesMint);
  check("tokensReturned", finalUser.raw === lockedRaw, `user YES raw=${finalUser.raw} expected ${lockedRaw}`);
  const recAfter = await retry("recAfter", () => conn.getAccountInfo(record)).catch(() => null);
  check("lockRecordClosed", !recAfter || recAfter.lamports === 0, `exists=${!!recAfter}`);

  out.pass = true;
  log("PROGRAM TEST PASS");
}
main().catch((e) => { out.pass = false; out.error = String((e && e.message) || e); console.error("PROGRAM TEST FAIL:", out.error); process.exitCode = 1; })
  .finally(() => fs.writeFileSync(path.join(HERE, "test-result.json"), JSON.stringify(out, null, 2)));
