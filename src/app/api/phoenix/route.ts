import { NextResponse } from "next/server";

/** Proxy Phoenix SOL mark (candles markClose) — avoids browser CORS issues. */
export async function GET() {
  try {
    const res = await fetch("https://perp-api.phoenix.trade/v1/candles/SOL?timeframe=1m", {
      cache: "no-store",
    });
    const candles = (await res.json()) as Array<{ markClose: number; time: number }>;
    const last = candles[candles.length - 1];
    return NextResponse.json({ symbol: "SOL", mark: last.markClose, time: last.time, source: "phoenix candles 1m markClose" });
  } catch (e) {
    return NextResponse.json({ error: String(e) }, { status: 502 });
  }
}
