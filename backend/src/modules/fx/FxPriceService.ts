import { getEnv } from "../../config/env";
import { logger } from "../../utils/logger";

export interface FxRates {
  inrPerUsdc: number;
  inrPerEth: number;
  source: "live" | "fallback";
  updatedAt: string;
}

export interface FxFetchOptions {
  forceLive?: boolean;
  fetchImpl?: typeof fetch;
  nowMs?: number;
}

export const FX_CACHE_TTL_MS = 5 * 60 * 1000;
export const FX_FETCH_TIMEOUT_MS = 2500;
const COINGECKO_SIMPLE_PRICE_URL =
  "https://api.coingecko.com/api/v3/simple/price?ids=ethereum,usd-coin&vs_currencies=inr";

let cachedEntry: { rates: FxRates; expiresAt: number } | null = null;

export function resetFxCache(): void {
  cachedEntry = null;
}

function buildFallback(nowMs: number): FxRates {
  const env = getEnv();
  return {
    inrPerUsdc: env.DEFAULT_INR_PER_USDC,
    inrPerEth: env.DEFAULT_INR_PER_ETH,
    source: "fallback",
    updatedAt: new Date(nowMs).toISOString(),
  };
}

/**
 * Fetches live CoinGecko INR prices for USDC & ETH with a 5-minute in-memory cache
 * and 2.5s timeout. Gracefully falls back to env defaults on any failure and disables
 * live HTTP requests when NODE_ENV === "test" unless forceLive is set.
 */
export async function getFxRates(opts?: FxFetchOptions): Promise<FxRates> {
  const nowMs = opts?.nowMs ?? Date.now();
  const forceLive = Boolean(opts?.forceLive);

  if (!forceLive && cachedEntry && nowMs < cachedEntry.expiresAt) {
    return cachedEntry.rates;
  }

  const env = getEnv();
  if (env.NODE_ENV === "test" && !forceLive) {
    return buildFallback(nowMs);
  }

  const fetchFn = opts?.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== "function") {
    return buildFallback(nowMs);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FX_FETCH_TIMEOUT_MS);

  try {
    const res = await fetchFn(COINGECKO_SIMPLE_PRICE_URL, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    if (!res.ok) {
      logger.warn("FX live rate fetch non-OK; using fallback defaults", {
        status: res.status,
      });
      return buildFallback(nowMs);
    }

    const data = (await res.json()) as {
      ethereum?: { inr?: unknown };
      "usd-coin"?: { inr?: unknown };
    };
    const inrPerEth = Number(data?.ethereum?.inr);
    const inrPerUsdc = Number(data?.["usd-coin"]?.inr);

    if (
      !Number.isFinite(inrPerEth) ||
      inrPerEth <= 0 ||
      !Number.isFinite(inrPerUsdc) ||
      inrPerUsdc <= 0
    ) {
      logger.warn("FX live rate payload invalid; using fallback defaults");
      return buildFallback(nowMs);
    }

    const rates: FxRates = {
      inrPerUsdc,
      inrPerEth,
      source: "live",
      updatedAt: new Date(nowMs).toISOString(),
    };
    cachedEntry = {
      rates,
      expiresAt: nowMs + FX_CACHE_TTL_MS,
    };
    return rates;
  } catch (err) {
    logger.warn("FX live rate fetch failed; using fallback defaults", {
      error: err instanceof Error ? err.message : String(err),
    });
    return buildFallback(nowMs);
  } finally {
    clearTimeout(timer);
  }
}

export class FxPriceService {
  static getRates(opts?: FxFetchOptions): Promise<FxRates> {
    return getFxRates(opts);
  }

  static resetCache(): void {
    resetFxCache();
  }
}
