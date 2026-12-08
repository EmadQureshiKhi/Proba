import { REFERENCE_CKB_USD_RATE } from "@proba/shared";

/**
 * The rate for amounts no campaign froze a rate for, such as wallet balances: the server's rate of the day once the
 * wallet has fetched it, the reference rate until then.
 */
let rate = REFERENCE_CKB_USD_RATE;

export function displayRate(): number {
  return rate;
}

export function setDisplayRate(r: number | undefined): void {
  if (typeof r === "number" && r > 0 && Number.isFinite(r)) rate = r;
}

/** The effective rate of a set of amounts each priced at its own rate: total dollars over total shannons. */
export function blendedRate(items: Array<{ shannons: bigint; rate: number }>): number {
  let ckb = 0;
  let usd = 0;
  for (const i of items) {
    const c = Number(i.shannons) / 1e8;
    ckb += c;
    usd += c * i.rate;
  }
  return ckb > 0 ? usd / ckb : displayRate();
}
