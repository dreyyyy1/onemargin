import { NextResponse } from "next/server";
import { Connection, Keypair, PublicKey, Transaction, VersionedTransaction } from "@solana/web3.js";
import { AnchorProvider } from "@anchor-lang/core";
import { PmAmmClient } from "@pm-amm/sdk";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { fetchMarkets } from "../../../lib/pm-amm-helpers";
import { lockRecordPda, parseLockRecordAccount } from "../../../lib/vault";
import type { HoldingLock, HoldingsResponse, TokenHolding } from "../../../lib/holdings";
import { SEEDED_MARKET_PDAS } from "../../../lib/config";

/**
 * Batched wallet holdings (SOL, mUSDC, all token balances, program locks
 * for the seeded markets) so the browser makes ONE request instead of one
 * getTokenAccountBalance per mint at the rate-limited public devnet RPCs.
 *
 * The old per-mint browser reads swallowed every RPC failure as 0, which
 * made positions/vault credit vanish right after successful trades
 * (user report 2026-12-06). Here: RPC rotation + retry with backoff,
 * 12s per-wallet cache, and stale-on-error (last good payload with
 * `stale: true`) — a failed read is never reported as a confirmed 0.
 */
const RPCS = ["https://devnet.rpcpool.com", "https://api.devnet.solana.com"];
const PROGRAM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
const MUSDC = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
const TOKEN_PROGRAM_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const CACHE_MS = 12_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const cache = new Map<string, { at: number; data: HoldingsResponse }>();

function readOnlyClient(conn: Connection): PmAmmClient {
  const kp = Keypair.generate();
  const sign = <T extends Transaction | VersionedTransaction>(tx: T): T => tx;
  const wallet = {
    publicKey: kp.publicKey, payer: kp,
    signTransaction: async <T extends Transaction | VersionedTransaction>(tx: T) => sign(tx),
    signAllTransactions: async <T extends Transaction | VersionedTransaction>(txs: T[]) => txs.map(sign),
  };
  return PmAmmClient.fromProvider(new AnchorProvider(conn, wallet, { commitment: "confirmed" }), PROGRAM_ID, MUSDC);
}

async function fetchOnce(rpc: string, owner: PublicKey): Promise<HoldingsResponse> {
  const conn = new Connection(rpc, { commitment: "confirmed", httpAgent: false });
  const client = readOnlyClient(conn);

  const [lamports, tokenAccts, seededAccts] = await Promise.all([
    conn.getBalance(owner),
    conn.getTokenAccountsByOwner(owner, { programId: TOKEN_PROGRAM_ID }, "confirmed"),
    fetchMarkets(client, SEEDED_MARKET_PDAS.map((p) => new PublicKey(p))),
  ]);

  const tokens: Record<string, TokenHolding> = {};
  for (const { account } of tokenAccts.value) {
    const data = account.data as Buffer;
    if (data.length < 72) continue;
    const mint = new PublicKey(data.subarray(0, 32)).toBase58();
    const raw = data.readBigUInt64LE(64).toString();
    tokens[mint] = { raw, ui: Number(raw) / 1e6, decimals: 6 };
  }

  // LockRecords + PDA vault ATAs for seeded markets, one batched call.
  const recordPdas: PublicKey[] = [];
  const vaultAtas: PublicKey[] = [];
  const seeded: { pda: string; yesMint: PublicKey; noMint: PublicKey }[] = [];
  seededAccts.forEach((acct, i) => {
    if (!acct) return;
    const pda = SEEDED_MARKET_PDAS[i];
    seeded.push({ pda, yesMint: acct.yesMint, noMint: acct.noMint });
    const marketPk = new PublicKey(pda);
    for (const mint of [acct.yesMint, acct.noMint]) {
      const rec = lockRecordPda(owner, marketPk, mint);
      recordPdas.push(rec);
      vaultAtas.push(getAssociatedTokenAddressSync(mint, rec, true));
    }
  });
  const infos = recordPdas.length ? await conn.getMultipleAccountsInfo([...recordPdas, ...vaultAtas]) : [];
  const locks: HoldingLock[] = [];
  seeded.forEach((m, i) => {
    const yInfo = infos[i * 2];
    const nInfo = infos[i * 2 + 1];
    const yVault = infos[recordPdas.length + i * 2];
    const nVault = infos[recordPdas.length + i * 2 + 1];
    const y = yInfo && yInfo.data.length >= 122 ? parseLockRecordAccount(yInfo.data as Buffer) : null;
    const n = nInfo && nInfo.data.length >= 122 ? parseLockRecordAccount(nInfo.data as Buffer) : null;
    const yesRaw = y?.lockedRaw ?? "0";
    const noRaw = n?.lockedRaw ?? "0";
    if (yesRaw === "0" && noRaw === "0") return;
    const vaultUi = (info: typeof yVault) => (info && info.data.length >= 72 ? Number((info.data as Buffer).readBigUInt64LE(64)) / 1e6 : 0);
    locks.push({
      market: m.pda,
      yesMint: m.yesMint.toBase58(),
      noMint: m.noMint.toBase58(),
      yesRaw,
      noRaw,
      yes: Number(yesRaw) / 1e6,
      no: Number(noRaw) / 1e6,
      creditInUse: (y?.creditInUse ?? false) || (n?.creditInUse ?? false),
      vaultYes: vaultUi(yVault),
      vaultNo: vaultUi(nVault),
    });
  });

  return {
    wallet: owner.toBase58(),
    generatedAt: Date.now(),
    sol: lamports / 1e9,
    musdc: tokens[MUSDC.toBase58()]?.ui ?? 0,
    tokens,
    locks,
  };
}

export async function GET(req: Request) {
  const walletParam = new URL(req.url).searchParams.get("wallet") ?? "";
  let owner: PublicKey;
  try {
    owner = new PublicKey(walletParam);
  } catch {
    return NextResponse.json({ error: "invalid wallet" }, { status: 400 });
  }
  const key = owner.toBase58();
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return NextResponse.json(hit.data);
  let lastErr: unknown;
  for (const rpc of RPCS) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const data = await fetchOnce(rpc, owner);
        cache.set(key, { at: Date.now(), data });
        return NextResponse.json(data);
      } catch (e) {
        lastErr = e;
        await sleep(1200 * (attempt + 1));
      }
    }
  }
  // Never report fake zeros: serve last good payload, marked stale.
  if (hit) return NextResponse.json({ ...hit.data, stale: true });
  return NextResponse.json({ error: String(lastErr).slice(0, 200) }, { status: 502 });
}
