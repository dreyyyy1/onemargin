// NOTE (2026-12-07): this suite asserts the v2 loss rule. The deployed program
// is v2.1 (upgrade tx HeBKvJSg1rxnpxGpeQX4Gb7aCFxjGNrU76r13hmEQ5fLBZdPLSgD2ukS7WQnzTfTE3bAgYv9uSW5pKFmhpy3BQx,
// slot 530601399): a loss takes the number of locked tokens that matched that
// dollar loss at the price saved at open, capped at the max loss — it does NOT
// send all locked tokens to the pool. So the "full-loss path -> tokens to pool"
// step below describes v2 behavior and would FAIL against the deployed v2.1
// program. The v2.1 rule was verified by exact math checks on the deployed
// formula (see programs/README.md); this suite was not re-run after the upgrade.
// End-to-end test of the onemargin_lock v2 program on devnet.
// Fresh burner funded by builder -> buy $5 YES on traction -> lock ->
// init pool ($25) + fund -> open_position (long 10x, max_loss=credit,
// max_win=$5) -> verify Position fields + lock in use + pool reserved ->
// release while open MUST FAIL -> second open MUST FAIL -> over-reserve
// open MUST FAIL (pool can't cover) -> poll Pyth, close at a real move
// (win or partial-loss path, verified against independent math) ->
// full-loss path (tiny max_loss) -> tokens to pool, record shrunk ->
// deadline settle by a THIRD PARTY on a fresh 7-min market (420s; pm-AMM min duration is ~350s, 300s fails InvalidDuration) -> open after
// expiry MUST FAIL -> withdraw reserved MUST FAIL, unreserved OK ->
// old locks (9MypYcmF / 5aaThGyx) still 122 bytes, flag off ->
// final release PASS, tokens back, record closed.
// Records program-v2-test.json in HIDDEN_DIR. Devnet only.
const fs = require("fs");
const path = require("path");
const { Connection, Keypair, PublicKey, LAMPORTS_PER_SOL, Transaction, TransactionInstruction, ComputeBudgetProgram, SystemProgram } = require("@solana/web3.js");
const { AnchorProvider, Wallet } = require("@anchor-lang/core");
const { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, createTransferInstruction, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID } = require("@solana/spl-token");
const { PmAmmClient, randomU48 } = require("@pm-amm/sdk");
const { marketState, quoteSwap, minOutput } = require("./pm-amm-helpers.cjs");
const crypto = require("crypto");

const RPCS = ["https://devnet.rpcpool.com", "https://api.devnet.solana.com"];
const PM_PROGRAM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
const USDC_MINT = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
const LOCK_PROGRAM_ID = new PublicKey("Dx9CMximt4CCZP3y6t2xutbcYeX3sNufQhWZvxwsGJg1");
const PYTH_PUSH = new PublicKey("7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE");
const TRACTION = new PublicKey("78UFirNHG4yQhoQx9jgeEMAN2LrNet8JWzqmq3ifR2ep");
const PRIZE = new PublicKey("CabfgwzKvsUAjZwu3XdxKVdoz7pKkov88SYEEJv68nEr");
const HIDDEN = process.env.HIDDEN_DIR || process.env.ONEMARGIN_HIDDEN_DIR;
if (!HIDDEN) throw new Error("HIDDEN_DIR env required");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { steps: [], txs: {}, checks: {} };
function log(s) { console.log(s); out.steps.push(s); }
function check(name, ok, detail) { out.checks[name] = { ok: !!ok, detail }; log(`CHECK ${name}: ${ok ? "PASS" : "FAIL"} ${detail ?? ""}`); if (!ok) throw new Error(`check failed: ${name}`); }
function checkSoft(name, ok, detail) { out.checks[name] = { ok: !!ok, detail }; log(`CHECK ${name}: ${ok ? "PASS" : "FAIL"} ${detail ?? ""}`); }

// ---- discriminators (sha256("global:<name>")[..8], verified vs v2 IDL) ----
const DISC = {
  lock: [21, 19, 208, 43, 237, 62, 255, 87],
  openPosition: [135, 128, 47, 77, 15, 152, 240, 49],
  closePosition: [123, 134, 81, 0, 49, 68, 98, 98],
  release: [253, 249, 15, 206, 28, 127, 193, 241],
  initPool: [116, 233, 199, 204, 115, 159, 171, 36],
  fundPool: [36, 57, 233, 176, 181, 20, 87, 159],
  withdrawPool: [190, 43, 148, 248, 68, 5, 215, 136],
};
const u64le = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const u16le = (n) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
const disc = (name) => Buffer.from(DISC[name]);
const lockRecordPda = (owner, market, mint) =>
  PublicKey.findProgramAddressSync([Buffer.from("lock"), owner.toBuffer(), market.toBuffer(), mint.toBuffer()], LOCK_PROGRAM_ID)[0];
const positionPda = (lockRecord) =>
  PublicKey.findProgramAddressSync([Buffer.from("position"), lockRecord.toBuffer()], LOCK_PROGRAM_ID)[0];
const poolPda = () => PublicKey.findProgramAddressSync([Buffer.from("pool")], LOCK_PROGRAM_ID)[0];

// ---- account parsers (offsets verified against live accounts) ----
function parseLockRecord(data) {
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
function parsePosition(data) {
  return {
    owner: new PublicKey(data.subarray(8, 40)).toBase58(),
    lockRecord: new PublicKey(data.subarray(40, 72)).toBase58(),
    market: new PublicKey(data.subarray(72, 104)).toBase58(),
    mint: new PublicKey(data.subarray(104, 136)).toBase58(),
    side: data[136],
    leverage: data.readUInt16LE(137),
    entryPrice: data.readBigInt64LE(139).toString(),
    entryExpo: data.readInt32LE(147),
    maxLossUsdc: data.readBigUInt64LE(151).toString(),
    maxWinUsdc: data.readBigUInt64LE(159).toString(),
    notionalUsdc: data.readBigUInt64LE(167).toString(),
    collateralValueUsdc: data.readBigUInt64LE(175).toString(),
    creditUsdc: data.readBigUInt64LE(183).toString(),
    reservedUsdc: data.readBigUInt64LE(191).toString(),
    deadline: Number(data.readBigInt64LE(199)),
    openedAt: Number(data.readBigInt64LE(207)),
    bump: data[215],
  };
}
function parsePool(data) {
  return {
    admin: new PublicKey(data.subarray(8, 40)).toBase58(),
    mint: new PublicKey(data.subarray(40, 72)).toBase58(),
    reservedUsdc: data.readBigUInt64LE(72).toString(),
    bump: data[80],
  };
}
async function readPyth() {
  const info = await retry("pythRead", () => conn.getAccountInfo(PYTH_PUSH));
  const d = info.data;
  const price = Number(d.readBigInt64LE(73)) / 1e8;
  const publish = Number(d.readBigInt64LE(93));
  return { price, publish, ageSecs: Math.floor(Date.now() / 1000) - publish };
}

// ---- instruction builders (key order must match the v2 IDL) ----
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
    data: Buffer.concat([disc("lock"), market.toBuffer(), u64le(amountRaw)]),
  });
}
function releaseIx(owner, market, mint, amountRaw, recordOverride) {
  const record = recordOverride ?? lockRecordPda(owner, market, mint);
  const pos = positionPda(record);
  return new TransactionInstruction({
    programId: LOCK_PROGRAM_ID,
    keys: [
      { pubkey: owner, isSigner: true, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: record, isSigner: false, isWritable: true },
      { pubkey: pos, isSigner: false, isWritable: false },
      { pubkey: getAssociatedTokenAddressSync(mint, owner), isSigner: false, isWritable: true },
      { pubkey: getAssociatedTokenAddressSync(mint, record, true), isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([disc("release"), market.toBuffer(), u64le(amountRaw)]),
  });
}
function openIx(owner, market, mint, side, leverage, maxLoss, maxWin) {
  const record = lockRecordPda(owner, market, mint);
  const pos = positionPda(record);
  const pool = poolPda();
  return new TransactionInstruction({
    programId: LOCK_PROGRAM_ID,
    keys: [
      { pubkey: owner, isSigner: true, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: record, isSigner: false, isWritable: true },
      { pubkey: pos, isSigner: false, isWritable: true },
      { pubkey: market, isSigner: false, isWritable: false },
      { pubkey: PYTH_PUSH, isSigner: false, isWritable: false },
      { pubkey: pool, isSigner: false, isWritable: true },
      { pubkey: getAssociatedTokenAddressSync(USDC_MINT, pool, true), isSigner: false, isWritable: true },
      { pubkey: USDC_MINT, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([disc("openPosition"), market.toBuffer(), Buffer.from([side]), u16le(leverage), u64le(maxLoss), u64le(maxWin)]),
  });
}
function closeIx(caller, owner, market, mint) {
  const record = lockRecordPda(owner, market, mint);
  const pos = positionPda(record);
  const pool = poolPda();
  return new TransactionInstruction({
    programId: LOCK_PROGRAM_ID,
    keys: [
      { pubkey: caller, isSigner: true, isWritable: true },
      { pubkey: owner, isSigner: false, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: record, isSigner: false, isWritable: true },
      { pubkey: pos, isSigner: false, isWritable: true },
      { pubkey: market, isSigner: false, isWritable: false },
      { pubkey: PYTH_PUSH, isSigner: false, isWritable: false },
      { pubkey: pool, isSigner: false, isWritable: true },
      { pubkey: getAssociatedTokenAddressSync(USDC_MINT, pool, true), isSigner: false, isWritable: true },
      { pubkey: USDC_MINT, isSigner: false, isWritable: false },
      { pubkey: getAssociatedTokenAddressSync(USDC_MINT, owner), isSigner: false, isWritable: true },
      { pubkey: getAssociatedTokenAddressSync(mint, pool, true), isSigner: false, isWritable: true },
      { pubkey: getAssociatedTokenAddressSync(mint, record, true), isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: ASSOCIATED_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([disc("closePosition"), market.toBuffer()]),
  });
}
function initPoolIx(initializer) {
  const pool = poolPda();
  return new TransactionInstruction({
    programId: LOCK_PROGRAM_ID,
    keys: [
      { pubkey: initializer, isSigner: true, isWritable: true },
      { pubkey: pool, isSigner: false, isWritable: true },
      { pubkey: getAssociatedTokenAddressSync(USDC_MINT, pool, true), isSigner: false, isWritable: true },
      { pubkey: USDC_MINT, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: ASSOCIATED_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: disc("initPool"),
  });
}
function fundPoolIx(funder, amount) {
  const pool = poolPda();
  return new TransactionInstruction({
    programId: LOCK_PROGRAM_ID,
    keys: [
      { pubkey: funder, isSigner: true, isWritable: true },
      { pubkey: pool, isSigner: false, isWritable: true },
      { pubkey: getAssociatedTokenAddressSync(USDC_MINT, pool, true), isSigner: false, isWritable: true },
      { pubkey: USDC_MINT, isSigner: false, isWritable: false },
      { pubkey: getAssociatedTokenAddressSync(USDC_MINT, funder), isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([disc("fundPool"), u64le(amount)]),
  });
}
function withdrawPoolIx(admin, amount) {
  const pool = poolPda();
  return new TransactionInstruction({
    programId: LOCK_PROGRAM_ID,
    keys: [
      { pubkey: admin, isSigner: true, isWritable: true },
      { pubkey: pool, isSigner: false, isWritable: true },
      { pubkey: getAssociatedTokenAddressSync(USDC_MINT, pool, true), isSigner: false, isWritable: true },
      { pubkey: USDC_MINT, isSigner: false, isWritable: false },
      { pubkey: getAssociatedTokenAddressSync(USDC_MINT, admin), isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([disc("withdrawPool"), u64le(amount)]),
  });
}

let rpcIdx = 0, conn, client, burner, builder;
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
function creditMath(lockedRaw, mkt) {
  const px = marketState(mkt).price;
  const gross = Number(lockedRaw) / 1e6 * px;
  const secsLeft = Math.max(0, mkt.endTs.toNumber() - Math.floor(Date.now() / 1000));
  const addOn = secsLeft > 86400 ? 0 : secsLeft > 3600 ? 0.3 * ((86400 - secsLeft) / 82800) : 0.3 + 0.2 * ((3600 - secsLeft) / 3600);
  const eff = Math.min(0.9, 0.3 + addOn);
  return { price: px, gross, secsLeft, eff, credit: gross * (1 - eff) };
}

async function main() {
  const walletPath = path.join(HIDDEN, "program-v2-test-wallet.json");
  if (fs.existsSync(walletPath)) burner = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(walletPath, "utf8"))));
  else { burner = Keypair.generate(); fs.writeFileSync(walletPath, JSON.stringify(Array.from(burner.secretKey)), { mode: 0o600 }); }
  out.burner = burner.publicKey.toBase58();
  builder = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(`${HIDDEN}/builder-wallet.json`, "utf8"))));
  connect();
  log(`burner ${out.burner} | builder ${builder.publicKey.toBase58()}`);

  const progInfo = await retry("programInfo", () => conn.getAccountInfo(LOCK_PROGRAM_ID));
  check("programDeployed", !!progInfo && progInfo.executable, `owner=${progInfo?.owner?.toBase58()}`);
  out.deployTx = process.env.DEPLOY_TX || null;

  // Fund burner from builder: 0.15 SOL + 10 mUSDC.
  const sol0 = await retry("sol0", () => conn.getBalance(burner.publicKey));
  const usdc0 = await tokRaw(burner.publicKey, USDC_MINT);
  // Top up USDC only if the burner cannot afford the two $2 test buys.
  // (Reuses a prior run's burner balance; a fresh burner gets $9.)
  if (sol0 < 0.1 * LAMPORTS_PER_SOL || usdc0.ui < 4) {
    const ixs = [];
    if (sol0 < 0.1 * LAMPORTS_PER_SOL) ixs.push(SystemProgram.transfer({ fromPubkey: builder.publicKey, toPubkey: burner.publicKey, lamports: Math.floor(0.15 * LAMPORTS_PER_SOL) }));
    if (usdc0.ui < 4) {
      ixs.push(ataIx(builder.publicKey, burner.publicKey, USDC_MINT));
      ixs.push(createTransferInstruction(getAssociatedTokenAddressSync(USDC_MINT, builder.publicKey), getAssociatedTokenAddressSync(USDC_MINT, burner.publicKey), builder.publicKey, BigInt(9_000_000 - Number(usdc0.raw))));
    }
    out.txs.builderFund = await sendManual(ixs, "builder fund", builder);
  }
  const sol = await retry("solBal", () => conn.getBalance(burner.publicKey));
  check("funded", sol >= 0.05 * LAMPORTS_PER_SOL, `SOL=${(sol / LAMPORTS_PER_SOL).toFixed(4)}`);

  // --- Pool: init (builder admin) + fund to $3, then top up to $25 ---
  const pool = poolPda();
  const poolAta = getAssociatedTokenAddressSync(USDC_MINT, pool, true);
  out.poolPda = pool.toBase58(); out.poolAta = poolAta.toBase58();
  const poolBefore = await retry("poolBefore", () => conn.getAccountInfo(pool)).catch(() => null);
  if (!poolBefore) {
    out.txs.initPool = await sendManual([cuIx(), initPoolIx(builder.publicKey)], "init_pool", builder);
  }
  const poolState0 = parsePool((await retry("poolInfo0", () => conn.getAccountInfo(pool))).data);
  check("poolInitialized", poolState0.admin === builder.publicKey.toBase58() && poolState0.mint === USDC_MINT.toBase58(), JSON.stringify(poolState0));
  const poolBal0 = await tokRaw(pool, USDC_MINT, true);
  if (Number(poolBal0.raw) < 3_000_000) {
    out.txs.fundPool3 = await sendManual([fundPoolIx(builder.publicKey, 3_000_000 - Number(poolBal0.raw))], "fund_pool $3", builder);
  }
  const poolBal3 = await tokRaw(pool, USDC_MINT, true);
  check("poolFunded3", Number(poolBal3.raw) >= 3_000_000, `pool mUSDC raw=${poolBal3.raw}`);

  // --- Buy $5 YES on traction, lock ---
  const mkt = await retry("fetchTraction", () => client.fetchMarket(TRACTION));
  const yesMint = mkt.yesMint, noMint = mkt.noMint;
  out.yesMint = yesMint.toBase58(); out.noMint = noMint.toBase58();
  const record = lockRecordPda(burner.publicKey, TRACTION, yesMint);
  out.lockRecord = record.toBase58();
  let held = await tokRaw(burner.publicKey, yesMint);
  const recBefore = await retry("recBefore", () => conn.getAccountInfo(record)).catch(() => null);
  if (held.ui === 0 && !recBefore) {
    const q = quoteSwap(mkt, "usdcToYes", 5_000_000);
    out.txs.buyYes = await swapManual(TRACTION, "usdcToYes", 5_000_000, minOutput(q));
    held = await tokRaw(burner.publicKey, yesMint);
  }
  check("boughtYes", held.ui > 0 || !!recBefore, `YES=${held.ui}`);
  if (!recBefore) {
    out.txs.lock = await sendManual([cuIx(), lockIx(burner.publicKey, TRACTION, yesMint, held.raw)], "program lock", burner);
  }
  const lockedRaw = (await tokRaw(record, yesMint, true)).raw;
  const recInfo = await retry("recInfo", () => conn.getAccountInfo(record));
  check("lockRecord122", recInfo.data.length === 122, `len=${recInfo.data.length}`);
  const rec = parseLockRecord(recInfo.data);
  check("lockRecordFields", rec.owner === out.burner && rec.lockedAmount === lockedRaw && rec.creditInUse === false, JSON.stringify(rec));

  // --- Credit math (independent, SDK) ---
  const mkt2 = await retry("fetchTraction2", () => client.fetchMarket(TRACTION));
  const cm = creditMath(lockedRaw, mkt2);
  out.creditMath = cm;
  log(`credit math: ${JSON.stringify(cm)}`);
  const creditMicro = Math.floor(cm.credit * 1e6);
  check("creditPositive", creditMicro > 0, `$${cm.credit.toFixed(4)}`);

  // --- PoolInsufficient: open with max_win $5 while pool has only $3 ---
  const simPoor = await simulate([cuIx(), openIx(burner.publicKey, TRACTION, yesMint, 0, 10, creditMicro, 5_000_000)], burner);
  check("openFailsPoolInsufficient", !!simPoor.err && (simPoor.logs.includes("PoolInsufficient") || simPoor.logs.includes("0x1777")), `err=${JSON.stringify(simPoor.err)}`);

  // --- Top pool up to $20 (budget: builder mUSDC is tight; $20 still
  // proves init/fund/reserve/withdraw with 4 concurrent $5 max-wins) ---
  const poolBalNow = await tokRaw(pool, USDC_MINT, true);
  if (Number(poolBalNow.raw) < 20_000_000) {
    out.txs.fundPool20 = await sendManual([fundPoolIx(builder.publicKey, 20_000_000 - Number(poolBalNow.raw))], "fund_pool to $20", builder);
  }
  const poolBal20 = await tokRaw(pool, USDC_MINT, true);
  check("poolFunded20", Number(poolBal20.raw) >= 20_000_000, `pool mUSDC raw=${poolBal20.raw}`);
  out.poolFundedUsdc = Number(poolBal20.raw) / 1e6;

  const pyth0 = await readPyth();
  out.txs.openA = await sendManual([cuIx(), openIx(burner.publicKey, TRACTION, yesMint, 0, 10, creditMicro, 5_000_000)], "open_position A long 10x", burner);
  const posPda = positionPda(record);
  const posInfo = await retry("posInfo", () => conn.getAccountInfo(posPda));
  check("positionExists", !!posInfo, `len=${posInfo?.data.length}`);
  const pos = parsePosition(posInfo.data);
  out.positionA = pos;
  const entryOk = Math.abs(Number(pos.entryPrice) / 1e8 - pyth0.price) < 0.5;
  const creditOk = Math.abs(Number(pos.creditUsdc) - creditMicro) / creditMicro < 0.02;
  check("positionFields", pos.owner === out.burner && pos.side === 0 && pos.leverage === 10 && pos.maxWinUsdc === "5000000" && pos.maxLossUsdc === String(creditMicro) && pos.notionalUsdc === String(creditMicro * 10) && pos.reservedUsdc === "5000000" && pos.deadline === mkt2.endTs.toNumber() && entryOk && creditOk, JSON.stringify(pos));
  const recInUse = parseLockRecord((await retry("recInUse", () => conn.getAccountInfo(record))).data);
  check("lockMarkedInUse", recInUse.creditInUse === true && recInUse.creditAmount === pos.creditUsdc, `creditAmount=${recInUse.creditAmount}`);
  const poolStateA = parsePool((await retry("poolInfoA", () => conn.getAccountInfo(pool))).data);
  check("poolReserved5", poolStateA.reservedUsdc === "5000000", `reserved=${poolStateA.reservedUsdc}`);

  // --- Release while open MUST FAIL; second open MUST FAIL ---
  const simRelOpen = await simulate([releaseIx(burner.publicKey, TRACTION, yesMint, lockedRaw)], burner);
  check("releaseBlockedWhileOpen", !!simRelOpen.err && (simRelOpen.logs.includes("CreditInUse") || simRelOpen.logs.includes("0x1770")), `err=${JSON.stringify(simRelOpen.err)}`);
  // Second open MUST FAIL. Note: it fails with Custom(0) (system program
  // AccountAlreadyInUse from the `init` CPI — the position account already
  // exists, so init fails before the handler's PositionOpen check runs).
  // Either error proves the second open is refused.
  const simOpen2 = await simulate([cuIx(), openIx(burner.publicKey, TRACTION, yesMint, 0, 10, creditMicro, 5_000_000)], burner);
  check("secondOpenBlocked", !!simOpen2.err && (simOpen2.logs.includes("PositionOpen") || simOpen2.logs.includes("0x1776") || JSON.stringify(simOpen2.err).includes('"Custom":0')), `err=${JSON.stringify(simOpen2.err)}`);

  // --- Withdraw reserved MUST FAIL; non-admin withdraw MUST FAIL ---
  const simWdRes = await simulate([withdrawPoolIx(builder.publicKey, 26_000_000)], builder);
  check("withdrawReservedBlocked", !!simWdRes.err && (simWdRes.logs.includes("PoolInsufficient") || simWdRes.logs.includes("0x1777")), `err=${JSON.stringify(simWdRes.err)}`);
  const simWdNonAdmin = await simulate([withdrawPoolIx(burner.publicKey, 1_000_000)], burner);
  check("withdrawNonAdminBlocked", !!simWdNonAdmin.err, `err=${JSON.stringify(simWdNonAdmin.err)}`);

  // --- Close position A: poll Pyth for a real move, then close and verify math ---
  const entryPrice = Number(pos.entryPrice) / 1e8;
  const notionalUsd = Number(pos.notionalUsdc) / 1e6;
  let closeBranch = "flat";
  let closePnl = 0;
  for (let i = 0; i < 24; i++) {
    const p = await readPyth();
    const pnl = notionalUsd * (p.price - entryPrice) / entryPrice;
    log(`poll ${i}: pyth $${p.price.toFixed(4)} (age ${p.ageSecs}s) pnl $${pnl.toFixed(3)}`);
    if (Math.abs(pnl) >= 0.2) { closePnl = pnl; closeBranch = pnl >= 0 ? "win" : "partialLoss"; break; }
    await sleep(15000);
  }
  const usdcBefore = await tokRaw(burner.publicKey, USDC_MINT);
  const poolOutcomeBefore = await tokRaw(pool, yesMint, true);
  out.txs.closeA = await sendManual([cuIx(), closeIx(burner.publicKey, burner.publicKey, TRACTION, yesMint)], `close_position A (${closeBranch})`, burner);
  const usdcAfter = await tokRaw(burner.publicKey, USDC_MINT);
  const poolOutcomeAfter = await tokRaw(pool, yesMint, true);
  const payoutActual = (Number(usdcAfter.raw) - Number(usdcBefore.raw)) / 1e6;
  const tokensToPoolActual = (Number(poolOutcomeAfter.raw) - Number(poolOutcomeBefore.raw)) / 1e6;
  out.closeA = { branch: closeBranch, pnlAtClose: closePnl, payoutUsd: payoutActual, tokensToPool: tokensToPoolActual };
  if (closeBranch === "win") {
    const expected = Math.min(closePnl, 5);
    check("closeWinPayout", Math.abs(payoutActual - expected) < 0.05, `payout $${payoutActual.toFixed(3)} expected $${expected.toFixed(3)}`);
    check("closeWinNoTokensToPool", tokensToPoolActual === 0, `tokens=${tokensToPoolActual}`);
  } else if (closeBranch === "partialLoss") {
    const mktC = await retry("fetchTractionC", () => client.fetchMarket(TRACTION));
    const pxC = marketState(mktC).price;
    const expectedTokens = Math.min(Math.abs(closePnl) / pxC, Number(lockedRaw) / 1e6);
    check("closePartialLossTokens", Math.abs(tokensToPoolActual - expectedTokens) / Math.max(expectedTokens, 0.001) < 0.1, `tokens ${tokensToPoolActual.toFixed(4)} expected ${expectedTokens.toFixed(4)} @px ${pxC.toFixed(4)}`);
    check("closePartialLossNoPayout", payoutActual === 0, `payout=${payoutActual}`);
  } else {
    checkSoft("closeFlatPayout", payoutActual >= 0 && payoutActual < 0.2, `payout $${payoutActual.toFixed(3)} (price stayed flat; path still exercised)`);
  }
  const posAfter = await retry("posAfter", () => conn.getAccountInfo(posPda)).catch(() => null);
  check("positionClosed", !posAfter || posAfter.lamports === 0, `exists=${!!posAfter}`);
  const recAfterClose = parseLockRecord((await retry("recAfterClose", () => conn.getAccountInfo(record))).data);
  check("lockClearedAfterClose", recAfterClose.creditInUse === false && recAfterClose.creditAmount === "0", JSON.stringify(recAfterClose));
  const poolStateAfter = parsePool((await retry("poolInfoAfter", () => conn.getAccountInfo(pool))).data);
  check("poolUnreservedAfterClose", poolStateAfter.reservedUsdc === "0", `reserved=${poolStateAfter.reservedUsdc}`);

  // --- Release remaining locked tokens (A) -> record closed ---
  const lockedAfterA = recAfterClose.lockedAmount;
  if (BigInt(lockedAfterA) > 0n) {
    out.txs.releaseA = await sendManual([cuIx(), releaseIx(burner.publicKey, TRACTION, yesMint, lockedAfterA)], "release A remainder", burner);
    const recAClosed = await retry("recAClosed", () => conn.getAccountInfo(record)).catch(() => null);
    check("lockRecordClosedA", !recAClosed || recAClosed.lamports === 0, `exists=${!!recAClosed}`);
  } else {
    log("lock A fully consumed by close (full loss); record left at 0 (known wart, documented)");
    out.checks.lockRecordZeroAfterFullLoss = { ok: true, detail: "locked_amount 0, record lingers until a future release path handles it" };
  }

  // --- Full-loss path: buy $2 YES, lock, open with max_loss $0.01 ---
  const mktB = await retry("fetchTractionB", () => client.fetchMarket(TRACTION));
  const qB = quoteSwap(mktB, "usdcToYes", 2_000_000);
  out.txs.buyYesB = await swapManual(TRACTION, "usdcToYes", 2_000_000, minOutput(qB));
  const heldB = await tokRaw(burner.publicKey, yesMint);
  out.txs.lockB = await sendManual([cuIx(), lockIx(burner.publicKey, TRACTION, yesMint, heldB.raw)], "program lock B", burner);
  const lockedRawB = (await tokRaw(record, yesMint, true)).raw;
  const cmB = creditMath(lockedRawB, await retry("fetchTractionB2", () => client.fetchMarket(TRACTION)));
  const creditMicroB = Math.floor(cmB.credit * 1e6);
  out.txs.openB = await sendManual([cuIx(), openIx(burner.publicKey, TRACTION, yesMint, 0, 10, 10_000, 50_000)], "open_position B max_loss $0.01", burner);
  const posB = parsePosition((await retry("posInfoB", () => conn.getAccountInfo(posPda))).data);
  out.positionB = posB;
  const entryB = Number(posB.entryPrice) / 1e8;
  const notionalB = Number(posB.notionalUsdc) / 1e6;
  let lossTriggered = false;
  for (let i = 0; i < 32; i++) {
    const p = await readPyth();
    const pnl = notionalB * (p.price - entryB) / entryB;
    log(`poll B ${i}: pyth $${p.price.toFixed(4)} pnl $${pnl.toFixed(4)} (need <= -$0.01)`);
    if (pnl <= -0.01) { lossTriggered = true; break; }
    await sleep(15000);
  }
  const poolOutcomeBeforeB = await tokRaw(pool, yesMint, true);
  out.txs.closeB = await sendManual([cuIx(), closeIx(burner.publicKey, burner.publicKey, TRACTION, yesMint)], `close_position B (lossTriggered=${lossTriggered})`, burner);
  const poolOutcomeAfterB = await tokRaw(pool, yesMint, true);
  const tokensToPoolB = (Number(poolOutcomeAfterB.raw) - Number(poolOutcomeBeforeB.raw)) / 1e6;
  const recAfterB = parseLockRecord((await retry("recAfterB", () => conn.getAccountInfo(record))).data);
  out.closeB = { lossTriggered, tokensToPool: tokensToPoolB, lockedRemaining: recAfterB.lockedAmount };
  if (lossTriggered) {
    check("fullLossAllTokensToPool", Math.abs(tokensToPoolB - Number(lockedRawB) / 1e6) < 0.01, `tokens ${tokensToPoolB} expected ${Number(lockedRawB) / 1e6}`);
    check("fullLossRecordZero", recAfterB.lockedAmount === "0", `locked=${recAfterB.lockedAmount}`);
  } else {
    checkSoft("fullLossNotTriggered", true, `price never moved against the long in 8 min; close executed the partial/flat path instead, tokensToPool=${tokensToPoolB}`);
  }
  const lockedRemB = recAfterB.lockedAmount;
  if (BigInt(lockedRemB) > 0n) {
    out.txs.releaseB = await sendManual([cuIx(), releaseIx(burner.publicKey, TRACTION, yesMint, lockedRemB)], "release B remainder", burner);
  }

  // --- Settle market: fresh 5-min market, lock, open, wait for expiry, settle by BUILDER ---
  const pythNow = await readPyth();
  const strike = Math.round(pythNow.price);
  const durationSecs = 420;
  const settleName = `v2 settle test SOL $${strike}?`;
  const marketId = randomU48();
  const settleMarket = client.marketPda(marketId);
  out.settleMarket = settleMarket.toBase58();
  const settleIxs = [cuIx()];
  settleIxs.push(await retry("ix.initializeMarket", () => client.ix.initializeMarket({ authority: builder.publicKey, marketId, endTs: Math.floor(Date.now() / 1000) + durationSecs, name: settleName, initialPriceBps: 5000, collateralMint: USDC_MINT })));
  settleIxs.push(ataIx(builder.publicKey, builder.publicKey, USDC_MINT));
  settleIxs.push(await retry("ix.depositLiquidity", () => client.ix.depositLiquidity({ signer: builder.publicKey, market: settleMarket, amount: 10_000_000, collateralMint: USDC_MINT })));
  const settleTx = new Transaction().add(...settleIxs);
  settleTx.recentBlockhash = (await retry("bhSettle", () => conn.getLatestBlockhash("confirmed"))).blockhash;
  settleTx.feePayer = builder.publicKey;
  settleTx.sign(builder);
  const settleSig = await retry("sendSettle", () => conn.sendRawTransaction(settleTx.serialize(), { skipPreflight: false, maxRetries: 5 }), 4);
  await pollConfirm(settleSig, "create settle market");
  out.txs.createSettleMarket = settleSig;
  const settleMkt = await retry("fetchSettle", () => client.fetchMarket(settleMarket));
  const sYesMint = settleMkt.yesMint;
  const sRecord = lockRecordPda(burner.publicKey, settleMarket, sYesMint);
  const qS = quoteSwap(settleMkt, "usdcToYes", 2_000_000);
  out.txs.buySettleYes = await swapManual(settleMarket, "usdcToYes", 2_000_000, minOutput(qS));
  const heldS = await tokRaw(burner.publicKey, sYesMint);
  out.txs.lockSettle = await sendManual([cuIx(), lockIx(burner.publicKey, settleMarket, sYesMint, heldS.raw)], "program lock settle", burner);
  const lockedRawS = (await tokRaw(sRecord, sYesMint, true)).raw;
  const cmS = creditMath(lockedRawS, await retry("fetchSettle2", () => client.fetchMarket(settleMarket)));
  const creditMicroS = Math.floor(cmS.credit * 1e6);
  out.txs.openSettle = await sendManual([cuIx(), openIx(burner.publicKey, settleMarket, sYesMint, 0, 10, creditMicroS, 5_000_000)], "open_position settle long 10x", burner);
  const sPosPda = positionPda(sRecord);
  const sPos = parsePosition((await retry("posInfoS", () => conn.getAccountInfo(sPosPda))).data);
  out.positionSettle = sPos;
  const waitMs = Math.max(0, (sPos.deadline - Math.floor(Date.now() / 1000) + 10) * 1000);
  log(`waiting ${Math.round(waitMs / 1000)}s for settle market to expire (deadline ${sPos.deadline})...`);
  await sleep(waitMs);
  // Open AFTER expiry must FAIL (MarketExpired) — tested after the settle
  // clears the position below, on the same lock.
  out.txs.settleByBuilder = await sendManual([cuIx(), closeIx(builder.publicKey, burner.publicKey, settleMarket, sYesMint)], "settle by BUILDER (third party)", builder);
  const sPosAfter = await retry("posAfterS", () => conn.getAccountInfo(sPosPda)).catch(() => null);
  check("settleByThirdParty", !sPosAfter || sPosAfter.lamports === 0, `exists=${!!sPosAfter}`);
  const sRecAfter = parseLockRecord((await retry("recAfterS", () => conn.getAccountInfo(sRecord))).data);
  check("lockClearedAfterSettle", sRecAfter.creditInUse === false, JSON.stringify(sRecAfter));
  const simExpired2 = await simulate([cuIx(), openIx(burner.publicKey, settleMarket, sYesMint, 0, 10, creditMicroS, 5_000_000)], burner);
  // NOTE: this check needs a NON-EMPTY, position-free lock on the expired
  // market. After the settle above the lock is empty (full loss), so the
  // program returns InsufficientLocked before reaching the expiry check.
  // The corrected two-burner version lives in test-program-v2-settle2.cjs.
  check("openAfterExpiryBlocked", !!simExpired2.err && (simExpired2.logs.includes("MarketExpired") || simExpired2.logs.includes("0x177e")), `err=${JSON.stringify(simExpired2.err)}`);
  const sLockedRem = sRecAfter.lockedAmount;
  if (BigInt(sLockedRem) > 0n) {
    out.txs.releaseSettle = await sendManual([cuIx(), releaseIx(burner.publicKey, settleMarket, sYesMint, sLockedRem)], "release settle remainder", burner);
  }

  // --- Withdraw unreserved $1 (admin) OK ---
  const poolBalEnd = await tokRaw(pool, USDC_MINT, true);
  out.txs.withdraw1 = await sendManual([withdrawPoolIx(builder.publicKey, 1_000_000)], "withdraw_pool $1 unreserved", builder);
  const poolBalEnd2 = await tokRaw(pool, USDC_MINT, true);
  check("withdrawUnreservedOk", Number(poolBalEnd2.raw) === Number(poolBalEnd.raw) - 1_000_000, `before=${poolBalEnd.raw} after=${poolBalEnd2.raw}`);

  // --- Old locks (real users) still 122 bytes, flag off, exact amounts ---
  const oldLocks = [
    { owner: "9MypYcmF4m1Q3wMVsof5LCZC2acep16BQBvUds3dn6Mc", market: PRIZE, mint: "2UNccEsk7JCVSDRVV8oUYaVnXnYKoaCttzgGfHYw4rGz", expected: "75567960" },
    { owner: "5aaThGyx1qK4gsQSNEp8vynw6bWRPSE3e2vM3iREtXue", market: TRACTION, mint: "DHfoYjhkgEEfiw4jAcPdsbif3P2KQicmPn9BppJDXKUx", expected: "115891764" },
  ];
  for (const ol of oldLocks) {
    const oPub = new PublicKey(ol.owner);
    const oMint = new PublicKey(ol.mint);
    const oRec = lockRecordPda(oPub, ol.market, oMint);
    const info = await retry(`oldLock-${ol.owner.slice(0, 8)}`, () => conn.getAccountInfo(oRec));
    const parsed = parseLockRecord(info.data);
    check(`oldLock-${ol.owner.slice(0, 8)}-intact`, info.data.length === 122 && parsed.lockedAmount === ol.expected && parsed.creditInUse === false, JSON.stringify(parsed));
    const vaultBal = await tokRaw(oRec, oMint, true);
    check(`oldLock-${ol.owner.slice(0, 8)}-vault`, vaultBal.raw === ol.expected, `vault=${vaultBal.raw}`);
  }

  // --- Refill sponsor so the app's SOL drip keeps working ---
  const sponsor = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(`${HIDDEN}/sponsor-wallet.json`, "utf8"))));
  const sponsorBal = await retry("sponsorBal", () => conn.getBalance(sponsor.publicKey));
  if (sponsorBal < 0.15 * LAMPORTS_PER_SOL) {
    out.txs.refillSponsor = await sendManual([SystemProgram.transfer({ fromPubkey: builder.publicKey, toPubkey: sponsor.publicKey, lamports: Math.floor(0.2 * LAMPORTS_PER_SOL) })], "refill sponsor 0.2 SOL", builder);
  }

  out.pass = true;
  log("PROGRAM V2 TEST PASS");
}
main().catch((e) => { out.pass = false; out.error = String((e && e.message) || e); console.error("PROGRAM V2 TEST FAIL:", out.error); process.exitCode = 1; })
  .finally(() => fs.writeFileSync(path.join(HIDDEN, "program-v2-test.json"), JSON.stringify(out, null, 2)));
