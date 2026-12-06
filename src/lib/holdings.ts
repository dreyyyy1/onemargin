/**
 * Wallet holdings read path (balances + program locks), server-first.
 *
 * Why: reading balances browser-side fired one getTokenAccountBalance per
 * mint at the rate-limited public devnet RPCs, and every failure was
 * swallowed as 0 — so after a successful trade the positions tab showed
 * "No prediction positions yet" and vault credit showed 0 (user report
 * 2026-12-06). This module reads from GET /api/holdings instead (one
 * batched server read, cached, stale-on-error) and falls back to a direct
 * batched RPC read only on static hosting (GitHub Pages has no API).
 *
 * Error rule: a failed read THROWS. Callers keep last-known values and show
 * a "refreshing…" state — a failed read is never rendered as a confirmed 0.
 */
import { Connection, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { DEVNET } from "./burner";
import { lockRecordPda, parseLockRecordAccount } from "./vault";

export interface TokenHolding {
  raw: string; // raw units (string; may exceed Number.MAX_SAFE_INTEGER)
  ui: number;
  decimals: number;
}

export interface HoldingLock {
  market: string; // market PDA base58
  yesMint: string;
  noMint: string;
  yesRaw: string; // locked raw amounts from the on-chain LockRecord
  noRaw: string;
  yes: number; // ui amounts
  no: number;
  creditInUse: boolean;
  vaultYes: number; // ui balance of the per-user PDA vault ATA
  vaultNo: number;
}

export interface HoldingsResponse {
  wallet: string;
  generatedAt: number;
  /** True when served from cache after a failed refresh (RPC throttled). */
  stale?: boolean;
  sol: number;
  musdc: number;
  /** Token balances by mint (only mints with an account; missing = 0). */
  tokens: Record<string, TokenHolding>;
  /** Program locks for the seeded markets (only markets with a lock). */
  locks: HoldingLock[];
}

/** ui balance of a mint from a holdings payload (missing account = confirmed 0). */
export function tokenUi(h: HoldingsResponse | null, mint: string): number {
  return h?.tokens[mint]?.ui ?? 0;
}

async function fetchJsonTimeout(url: string, ms: number): Promise<unknown> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { signal: ctl.signal });
    if (!r.ok) throw new Error(`holdings API ${r.status}`);
    return await r.json();
  } finally {
    clearTimeout(t);
  }
}

/** Server-side holdings (Vercel). Throws on any failure — never returns fake zeros. */
export async function fetchHoldingsApi(wallet: string, timeoutMs = 15_000): Promise<HoldingsResponse> {
  const d = (await fetchJsonTimeout(`/api/holdings?wallet=${encodeURIComponent(wallet)}`, timeoutMs)) as HoldingsResponse & { error?: string };
  if (!d || typeof d.sol !== "number" || !d.tokens || !Array.isArray(d.locks)) {
    throw new Error(d?.error ?? "bad holdings payload");
  }
  return d;
}

/**
 * Direct batched RPC read (static-hosting fallback): one
 * getTokenAccountsByOwner + one getMultipleAccountsInfo for LockRecords and
 * vault ATAs. Throws on RPC failure so callers keep last-known values.
 */
export async function fetchHoldingsDirect(
  conn: Connection,
  owner: PublicKey,
  markets: { pda: string; yesMint: PublicKey; noMint: PublicKey }[],
): Promise<HoldingsResponse> {
  const [lamports, tokenAccts] = await Promise.all([
    conn.getBalance(owner),
    conn.getTokenAccountsByOwner(owner, { programId: new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA") }, "confirmed"),
  ]);
  const tokens: Record<string, TokenHolding> = {};
  for (const { account } of tokenAccts.value) {
    const data = account.data as Buffer;
    if (data.length < 72) continue;
    const mint = new PublicKey(data.subarray(0, 32)).toBase58();
    const raw = data.readBigUInt64LE(64).toString();
    tokens[mint] = { raw, ui: Number(raw) / 1e6, decimals: 6 };
  }
  // LockRecords + PDA vault ATAs for the seeded markets, one batched call.
  const recordPdas: PublicKey[] = [];
  const vaultAtas: PublicKey[] = [];
  for (const m of markets) {
    const marketPk = new PublicKey(m.pda);
    for (const mint of [m.yesMint, m.noMint]) {
      const rec = lockRecordPda(owner, marketPk, mint);
      recordPdas.push(rec);
      vaultAtas.push(getAssociatedTokenAddressSync(mint, rec, true));
    }
  }
  const infos = recordPdas.length ? await conn.getMultipleAccountsInfo([...recordPdas, ...vaultAtas]) : [];
  const locks: HoldingLock[] = [];
  markets.forEach((m, i) => {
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
    musdc: tokens[DEVNET.usdcMint.toBase58()]?.ui ?? 0,
    tokens,
    locks,
  };
}
