import { describe, expect, it } from "vitest";
import { sameWatch, watchWords } from "./marketWatch";

describe("what a tester hears about, in words", () => {
  it("names each filter, and tags by their label", () => {
    expect(watchWords({})).toBe("every new campaign");
    expect(watchWords({ q: " " })).toBe("every new campaign");
    expect(watchWords({ group: "games", device: "phone", min: 2 })).toBe("new campaigns: Games, on a phone, paying $2 or more");
    expect(watchWords({ tag: "ckb,odd", proof: "payment", for: "me", q: "wallet" }, [{ slug: "ckb", label: "CKB" }])).toBe('new campaigns: "wallet", CKB or odd, with a payment, you can join');
  });
  it("knows the same wish written differently", () => {
    expect(sameWatch({ tag: "b,a", q: "Shop " }, { q: "shop", tag: "a,b" })).toBe(true);
    expect(sameWatch({}, { q: "" })).toBe(true);
    expect(sameWatch({ min: 2 }, {})).toBe(false);
  });
});
