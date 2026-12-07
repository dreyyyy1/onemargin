"use client";
/**
 * React hook: a funded devnet burner wallet + a signing pm-AMM client.
 *
 *   const { client, publicKey, balances, status, error, refresh } = useBurnerWallet();
 *   await client?.send.swap(market, "usdcToYes", 5_000_000, minOut);
 *   refresh();
 *
 * See burner.ts for the DEVNET-ONLY caveat.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { Connection, Keypair } from "@solana/web3.js";
import type { PmAmmClient } from "@pm-amm/sdk";
import {
  DEVNET,
  type Balances,
  createBurnerClient,
  ensureFunded,
  exportBurner,
  getBalances,
  importBurner,
  loadOrCreateBurner,
  resetBurner,
} from "./burner";
import { fetchHoldingsApi } from "./holdings";

export type BurnerStatus = "loading" | "funding" | "ready" | "error";

export function useBurnerWallet(opts: { storageKey?: string; rpc?: string } = {}) {
  const { storageKey, rpc = DEVNET.rpc } = opts;
  const connection = useMemo(() => new Connection(rpc, "confirmed"), [rpc]);
  const [keypair, setKeypair] = useState<Keypair | null>(null);
  const [balances, setBalances] = useState<Balances | null>(null);
  const [status, setStatus] = useState<BurnerStatus>("loading");
  const [error, setError] = useState<string | null>(null);
  const [fundNote, setFundNote] = useState<string | null>(null);

  // localStorage only exists in the browser: create/load after mount (SSR-safe).
  useEffect(() => setKeypair(loadOrCreateBurner(storageKey)), [storageKey]);

  const client: PmAmmClient | null = useMemo(
    () => (keypair ? createBurnerClient(connection, keypair) : null),
    [connection, keypair],
  );

  // Balances via the server holdings API first (one batched read); direct
  // RPC only as fallback (static hosting). A failed read keeps the last
  // known balances — it must never render as 0 or wedge the status pill.
  const readBalances = useCallback(async (): Promise<Balances | null> => {
    if (!keypair) return null;
    try {
      const h = await fetchHoldingsApi(keypair.publicKey.toBase58());
      return { sol: h.sol, usdc: h.musdc };
    } catch {
      try {
        return await getBalances(connection, keypair.publicKey);
      } catch {
        return null;
      }
    }
  }, [connection, keypair]);

  // Fund on first load (and whenever the wallet changes), if it is low.
  useEffect(() => {
    if (!keypair) return;
    let cancelled = false;
    setStatus("funding");
    ensureFunded(connection, keypair.publicKey)
      .then(async ({ balances, fund }) => {
        if (cancelled) return;
        // Prefer the batched server read for display (direct reads throttle).
        const apiBal = await readBalances();
        if (cancelled) return;
        const shown = apiBal ?? balances;
        setBalances(shown);
        setFundNote(fund?.funded && fund.source === "drip" ? "Topped up from the OneMargin drip — the pm-AMM faucet hit its daily cap (20 mUSDC)." : null);
        const empty = shown.sol === 0 || shown.usdc === 0;
        if (fund && !fund.funded && empty) {
          setError(fund.reason);
          setStatus("error");
        } else {
          setError(null);
          setStatus("ready");
        }
      })
      .catch(async (e) => {
        // RPC throttling must not leave the pill stuck on "funding" forever.
        if (cancelled) return;
        const apiBal = await readBalances();
        if (cancelled) return;
        if (apiBal) {
          setBalances(apiBal);
          setError(null);
          setStatus("ready");
        } else {
          setError(`Balance read failed (RPC busy): ${String(e).slice(0, 120)}`);
          setStatus("error");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [connection, keypair, readBalances]);

  /** Re-read balances (call after a trade). Keeps last known on failure. */
  const refresh = useCallback(async () => {
    const next = await readBalances();
    if (next) setBalances(next);
  }, [readBalances]);

  /** Re-run faucet + sponsor funding (e.g. burner has mUSDC but 0 SOL for fees). */
  const retryFunding = useCallback(async () => {
    if (!keypair) return;
    setStatus("funding");
    try {
      const { balances: next, fund } = await ensureFunded(connection, keypair.publicKey);
      const shown = (await readBalances()) ?? next;
      setBalances(shown);
      setFundNote(fund?.funded && fund.source === "drip" ? "Topped up from the OneMargin drip — the pm-AMM faucet hit its daily cap (20 mUSDC)." : null);
      const empty = shown.sol === 0 || shown.usdc === 0;
      if (fund && !fund.funded && empty) {
        setError(fund.reason);
        setStatus("error");
      } else {
        setError(null);
        setStatus("ready");
      }
    } catch (e) {
      const apiBal = await readBalances();
      if (apiBal) {
        setBalances(apiBal);
        setError(null);
        setStatus("ready");
      } else {
        setError(`Funding check failed (RPC busy): ${String(e).slice(0, 120)}`);
        setStatus("error");
      }
    }
  }, [connection, keypair, readBalances]);

  // Keypair.publicKey is a getter that returns a NEW PublicKey on every access:
  // returning it raw would re-run every effect that depends on it on every
  // render (an endless RPC loop). Memoize it on the keypair.
  const publicKey = useMemo(() => keypair?.publicKey ?? null, [keypair]);

  return {
    publicKey,
    keypair,
    client,
    connection,
    balances,
    status,
    error,
    fundNote,
    refresh,
    retryFunding,
    /** Base58 secret, e.g. for a "copy my wallet" button. */
    exportKey: () => exportBurner(storageKey),
    /** Switch to an exported wallet (e.g. the same user on another device). */
    importKey: (secret: string) => setKeypair(importBurner(secret, storageKey)),
    /** Drop this wallet and start over with a new, freshly funded one. */
    reset: () => {
      resetBurner(storageKey);
      setKeypair(loadOrCreateBurner(storageKey));
    },
  };
}
