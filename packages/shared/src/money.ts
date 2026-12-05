/** 1 CKB = 10^8 shannons. All amounts in code are shannons as bigint. */
export const SHANNONS_PER_CKB = 100_000_000n;

export function shannonsToCkb(shannons: bigint, fractionDigits = 2): string {
  const negative = shannons < 0n;
  const abs = negative ? -shannons : shannons;
  const whole = abs / SHANNONS_PER_CKB;
  const frac = (abs % SHANNONS_PER_CKB).toString().padStart(8, "0").slice(0, fractionDigits);
  const wholeStr = whole.toLocaleString("en-US");
  return `${negative ? "-" : ""}${wholeStr}${fractionDigits > 0 ? `.${frac}` : ""}`;
}

/**
 * Convert a dollar price to shannons at a campaign's frozen CKB/USD rate.
 * Rounds down to whole CKB so a tester never receives more than the builder priced.
 */
export function usdToShannons(usd: number, ckbUsdRate: number): bigint {
  if (!(ckbUsdRate > 0)) throw new Error("CKB/USD rate must be positive");
  if (!(usd >= 0)) throw new Error("price must be non-negative");
  const ckb = Math.floor(usd / ckbUsdRate);
  return BigInt(ckb) * SHANNONS_PER_CKB;
}

export function shannonsToUsd(shannons: bigint, ckbUsdRate: number): number {
  return (Number(shannons) / Number(SHANNONS_PER_CKB)) * ckbUsdRate;
}

export function toHex(value: bigint | number): `0x${string}` {
  return `0x${BigInt(value).toString(16)}`;
}

/** Reference rate used when no live rate is available (CoinGecko, 2026-12-12). */
export const REFERENCE_CKB_USD_RATE = 0.00122651;
