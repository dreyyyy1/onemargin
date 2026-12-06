import { NextResponse } from "next/server";
import { Connection, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import bs58 from "bs58";
import nacl from "tweetnacl";

/**
 * Vault release (devnet, demo-grade accounting).
 *
 * The burner signs `onemargin-release:<wallet>:<market>:<unix-ts>`
 * attesting its preview positions are closed (the UI enforces zero open
 * positions before calling). This route verifies the ed25519 signature,
 * checks the vault's on-chain token balances cover the requested raw
 * amounts, then transfers vault → wallet signed by VAULT_SECRET
 * (base58 secret key, server-only env — never NEXT_PUBLIC_).
 *
 * Honest scope: the vault is one shared custodial account, so per-user
 * accounting rests on the signed request + on-chain balance check.
 * Per-user PDA vaults in an Anchor program are the mainnet design.
 */
const RPCS = ["https://devnet.rpcpool.com", "https://api.devnet.solana.com"];
const MAX_SKEW_SECS = 600; // signed message must be <10 min old
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function vaultKeypair(): Keypair | null {
  const secret = process.env.VAULT_SECRET;
  if (!secret) return null;
  try {
    return Keypair.fromSecretKey(bs58.decode(secret.trim()));
  } catch {
    return null;
  }
}

function verifyRelease(wallet: PublicKey, market: string, message: string, signature: string): boolean {
  const parts = message.split(":");
  if (parts.length !== 4 || parts[0] !== "onemargin-release") return false;
  if (parts[1] !== wallet.toBase58() || parts[2] !== market) return false;
  const ts = Number(parts[3]);
  if (!Number.isFinite(ts) || Math.abs(Math.floor(Date.now() / 1000) - ts) > MAX_SKEW_SECS) return false;
  try {
    return nacl.sign.detached.verify(
      new TextEncoder().encode(message),
      bs58.decode(signature),
      wallet.toBytes(),
    );
  } catch {
    return false;
  }
}

async function pollConfirm(conn: Connection, sig: string): Promise<void> {
  for (let i = 0; i < 30; i++) {
    const st = await conn.getSignatureStatus(sig, { searchTransactionHistory: true }).catch(() => null);
    const v = st?.value;
    if (v?.err) throw new Error(`release transfer failed on-chain: ${JSON.stringify(v.err)}`);
    if (v?.confirmationStatus === "confirmed" || v?.confirmationStatus === "finalized") return;
    await sleep(2000);
  }
  throw new Error("release transfer not confirmed in time");
}

async function rawBalance(conn: Connection, owner: PublicKey, mint: PublicKey): Promise<bigint> {
  try {
    const b = await conn.getTokenAccountBalance(getAssociatedTokenAddressSync(mint, owner));
    return BigInt(b.value.amount);
  } catch {
    return BigInt(0);
  }
}

interface ReleaseBody {
  wallet?: string; market?: string; yesMint?: string; noMint?: string;
  yesRaw?: string; noRaw?: string; message?: string; signature?: string;
}

export async function POST(req: Request) {
  const vault = vaultKeypair();
  if (!vault) return NextResponse.json({ error: "vault not configured" }, { status: 503 });
  let body: ReleaseBody;
  let wallet: PublicKey, yesMint: PublicKey, noMint: PublicKey, yesRaw: bigint, noRaw: bigint;
  try {
    body = (await req.json()) as ReleaseBody;
    wallet = new PublicKey(body.wallet ?? "");
    yesMint = new PublicKey(body.yesMint ?? "");
    noMint = new PublicKey(body.noMint ?? "");
    yesRaw = BigInt(body.yesRaw ?? "0");
    noRaw = BigInt(body.noRaw ?? "0");
    if (!body.market || !body.message || !body.signature) throw new Error("missing fields");
    if (yesRaw < BigInt(0) || noRaw < BigInt(0) || (yesRaw === BigInt(0) && noRaw === BigInt(0))) throw new Error("bad amounts");
  } catch {
    return NextResponse.json({ error: "invalid request" }, { status: 400 });
  }
  if (!verifyRelease(wallet, body.market, body.message, body.signature)) {
    return NextResponse.json({ error: "signature verification failed" }, { status: 401 });
  }
  try {
    let lastErr: unknown;
    for (const rpc of RPCS) {
      try {
        const conn = new Connection(rpc, { commitment: "confirmed", httpAgent: false });
        const [vaultYes, vaultNo] = await Promise.all([
          rawBalance(conn, vault.publicKey, yesMint),
          rawBalance(conn, vault.publicKey, noMint),
        ]);
        if (vaultYes < yesRaw || vaultNo < noRaw) {
          return NextResponse.json({ error: "vault balance below requested release" }, { status: 409 });
        }
        const tx = new Transaction();
        const legs = [
          { mint: yesMint, amt: yesRaw },
          { mint: noMint, amt: noRaw },
        ].filter((l) => l.amt > BigInt(0));
        for (const leg of legs) {
          const vaultAta = getAssociatedTokenAddressSync(leg.mint, vault.publicKey);
          const walletAta = getAssociatedTokenAddressSync(leg.mint, wallet);
          tx.add(createAssociatedTokenAccountIdempotentInstruction(vault.publicKey, walletAta, wallet, leg.mint));
          tx.add(createTransferInstruction(vaultAta, walletAta, vault.publicKey, leg.amt));
        }
        tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
        tx.feePayer = vault.publicKey;
        tx.sign(vault);
        const sig = await conn.sendRawTransaction(tx.serialize());
        await pollConfirm(conn, sig);
        return NextResponse.json({ ok: true, signature: sig });
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr;
  } catch (e) {
    return NextResponse.json({ error: String(e).slice(0, 200) }, { status: 502 });
  }
}
