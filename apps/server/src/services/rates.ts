/**
 * CKB/USD rate frozen into a campaign at creation.
 * Default: the reference rate in @proba/shared. With PROBA_RATE_SOURCE=coingecko a live rate is fetched
 * (3 s timeout, cached 10 minutes) and any failure falls back to the reference rate.
 * Tests never set PROBA_RATE_SOURCE, so they never touch the network.
 */
import { REFERENCE_CKB_USD_RATE } from "@proba/shared";

export interface RateQuote {
  rate: number;
  source: "reference" | "coingecko";
}

const COINGECKO_URL = "https://api.coingecko.com/api/v3/simple/price?ids=nervos-network&vs_currencies=usd";
const CACHE_MS = 10 * 60_000;
const TIMEOUT_MS = 3000;

let cache: { at: number; quote: RateQuote } | null = null;

export async function currentCkbUsdRate(
  opts: { source?: string; fetchImpl?: typeof fetch; nowMs?: number } = {},
): Promise<RateQuote> {
  const source = opts.source ?? process.env.PROBA_RATE_SOURCE;
  if (source !== "coingecko") return { rate: REFERENCE_CKB_USD_RATE, source: "reference" };
  const nowMs = opts.nowMs ?? Date.now();
  if (cache && nowMs - cache.at < CACHE_MS) return cache.quote;
  try {
    const res = await (opts.fetchImpl ?? fetch)(COINGECKO_URL, { signal: AbortSignal.timeout(TIMEOUT_MS), headers: { accept: "application/json" } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()) as { "nervos-network"?: { usd?: unknown } };
    const usd = body["nervos-network"]?.usd;
    if (typeof usd !== "number" || !(usd > 0) || !Number.isFinite(usd)) throw new Error("no rate in response");
    const quote: RateQuote = { rate: usd, source: "coingecko" };
    cache = { at: nowMs, quote };
    return quote;
  } catch {
    return { rate: REFERENCE_CKB_USD_RATE, source: "reference" };
  }
}

/** Test helper. */
export function clearRateCache(): void {
  cache = null;
}
