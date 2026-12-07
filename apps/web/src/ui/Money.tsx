/**
 * Every amount shows dollars and the CKB that actually moves (testnet or mainnet, per build). Dollars are
 * computed at the campaign's frozen CKB/USD rate; amounts outside a campaign use the rate of the day.
 */
import { displayRate } from "../lib/rate";
import { ckbForUsd, fmtCkb, fmtUsd, usdOf, type Shannons } from "../lib/format";
import { UNIT } from "../lib/network";

type Size = "md" | "lg" | "xl";

export function Money({
  shannons,
  rate = displayRate(),
  size = "md",
  inline = false,
  sign,
  className,
}: {
  shannons: Shannons;
  rate?: number;
  size?: Size;
  inline?: boolean;
  sign?: "+" | "-";
  className?: string;
}) {
  const usd = usdOf(shannons, rate);
  const cls = ["money", inline ? "money-inline" : "", size !== "md" ? `money-${size}` : "", className ?? ""].filter(Boolean).join(" ");
  return (
    <span className={cls}>
      <span className="money-usd">
        {sign ?? ""}
        {fmtUsd(usd)}
      </span>
      <span className="money-ckb">{fmtCkb(shannons)} {UNIT}</span>
    </span>
  );
}

/** A dollar price with its CKB equivalent at the frozen rate (for prices that are not yet shannons). */
export function UsdPrice({ usd, rate = displayRate(), inline = false, size = "md" }: { usd: number; rate?: number; inline?: boolean; size?: Size }) {
  const cls = ["money", inline ? "money-inline" : "", size !== "md" ? `money-${size}` : ""].filter(Boolean).join(" ");
  return (
    <span className={cls}>
      <span className="money-usd">{fmtUsd(usd)}</span>
      <span className="money-ckb">{ckbForUsd(usd, rate)} {UNIT}</span>
    </span>
  );
}
