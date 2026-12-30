/**
 * Strict atomic integer arithmetic helpers for money.
 * Zero floating-point math enters the ledger or settlement pipeline!
 *
 * USDC: 6 decimals (1 USDC = 1_000_000n)
 * INR:  2 decimals (1 INR  = 100n paisa)
 */

export const USDC_DECIMALS = 6;
export const USDC_SCALE = 1_000_000n;
export const INR_SCALE = 100n;
export const WEI_PER_ETH = 1_000_000_000_000_000_000n;

export function parseDecimalToAtomic(input: string | number, decimals: number): bigint {
  const raw = typeof input === "number" ? input.toFixed(decimals) : input.trim();
  if (!/^\d+(\.\d+)?$/.test(raw)) {
    throw new Error(`Invalid monetary amount: "${raw}"`);
  }
  const [whole, frac = ""] = raw.split(".");
  if (frac.length > decimals) {
    throw new Error(`Amount "${raw}" exceeds ${decimals} decimal precision`);
  }
  const padded = frac.padEnd(decimals, "0");
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt(padded);
}

export function formatAtomic(amount: bigint, decimals: number, fixedPlaces?: number): string {
  const negative = amount < 0n;
  const abs = negative ? -amount : amount;
  const scale = 10n ** BigInt(decimals);
  const whole = abs / scale;
  const frac = (abs % scale).toString().padStart(decimals, "0");
  const trimmed =
    fixedPlaces !== undefined
      ? frac.slice(0, fixedPlaces).padEnd(fixedPlaces, "0")
      : frac.replace(/0+$/, "");
  const out = trimmed.length > 0 ? `${whole}.${trimmed}` : whole.toString();
  return negative ? `-${out}` : out;
}

export function inrPaisaToUsdcAtomic(inrPaisa: bigint, fxRateInrPerUsdc: number): bigint {
  // Multiply rate by 10_000 to stay in pure BigInt arithmetic:
  // usdcAtomic = (inrPaisa * 1_000_000 * 10_000) / (100 * fxScaled)
  const fxScaled = BigInt(Math.round(fxRateInrPerUsdc * 10_000));
  if (fxScaled <= 0n) throw new Error("FX rate must be positive");
  return (inrPaisa * USDC_SCALE * 10_000n) / (INR_SCALE * fxScaled);
}

export function usdcAtomicToInrPaisa(usdcAtomic: bigint, fxRateInrPerUsdc: number): bigint {
  const fxScaled = BigInt(Math.round(fxRateInrPerUsdc * 10_000));
  if (fxScaled <= 0n) throw new Error("FX rate must be positive");
  return (usdcAtomic * INR_SCALE * fxScaled) / (USDC_SCALE * 10_000n);
}

export function computeFeeBps(amount: bigint, feeBps: number): bigint {
  return (amount * BigInt(feeBps)) / 10_000n;
}

/**
 * Converts on-chain gas cost in wei to INR paisa using pure BigInt arithmetic.
 * gasPaidInrPaisa = (gasPaidWei * 100 * round(inrPerEth * 10_000)) / (1e18 * 10_000)
 */
export function computeGasInrPaisa(gasPaidWei: bigint, inrPerEth: number): bigint {
  if (gasPaidWei < 0n) {
    throw new Error("Gas wei amount cannot be negative");
  }
  const rateScaled = BigInt(Math.round(inrPerEth * 10_000));
  if (rateScaled <= 0n) {
    throw new Error("INR per ETH rate must be positive");
  }
  if (gasPaidWei === 0n) return 0n;
  return (gasPaidWei * INR_SCALE * rateScaled) / (WEI_PER_ETH * 10_000n);
}

/**
 * BigInt JSON serializer patch (for API responses and X-Ray payloads).
 */
export function jsonSafe<T>(value: T): unknown {
  return JSON.parse(
    JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v))
  );
}
