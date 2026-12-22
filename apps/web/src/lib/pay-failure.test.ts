import { describe, expect, it } from "vitest";
import { payFailure } from "./pay-failure";

describe("what a failed app payment means", () => {
  it.each([
    ["Failed to build route: no path found", "found no route to this app's node"],
    ["Insufficient balance: max outbound liquidity 10", "does not hold enough"],
    ["InvoiceExpired: invoice is expired", "has expired"],
    ["TemporaryChannelFailure", "nothing left your wallet. (TemporaryChannelFailure)"],
    [null, "Nothing left your wallet."],
  ])("%s", (raw, says) => expect(payFailure(raw)).toContain(says));
});
