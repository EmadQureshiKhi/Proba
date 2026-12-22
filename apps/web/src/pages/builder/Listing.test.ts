import type { BuilderCampaignDto } from "@proba/shared";
import { describe, expect, it } from "vitest";
import { offListReason, tagIdeas, withTyped } from "./Listing";

const campaign = (over: object = {}) =>
  ({
    listed: true,
    pause: null,
    testerCap: 5,
    counts: { testers: 2, idle: 0 },
    budget: { availableShannons: "500" },
    steps: [
      { kind: "first_run", payoutShannons: "400" },
      { kind: "reproduction", payoutShannons: "100" },
    ],
    ...over,
  }) as unknown as BuilderCampaignDto;

describe("tag suggestions", () => {
  it("offers a first few, and then what matches the letters typed, under any name", () => {
    expect(tagIdeas("", [])).toContain("CKB");
    expect(tagIdeas("", ["nervos"])).not.toContain("CKB");
    expect(tagIdeas("nerv", [])).toEqual(["CKB", "Fiber"]);
    expect(tagIdeas("play", [])).toContain("Google Play");
    expect(tagIdeas("zzz", [])).toEqual([]);
  });
});

describe("a tag typed and not added yet", () => {
  it("is saved with the others, once, or says why it cannot be", () => {
    expect(withTyped(["CKB"], "  ")).toEqual({ tags: ["CKB"], problem: null });
    expect(withTyped(["CKB"], "yoga")).toEqual({ tags: ["CKB", "yoga"], problem: null });
    expect(withTyped(["CKB"], "nervos")).toEqual({ tags: ["CKB"], problem: null });
    expect(withTyped(["CKB"], "5 star review")).toMatchObject({ tags: ["CKB"], problem: expect.stringMatching(/not a tag Proba allows/) as string });
  });
});

describe("why a listed campaign is not shown", () => {
  it("is shown with a place free and money for a step a new tester can start", () => {
    expect(offListReason(campaign())).toBeNull();
    // A reproduction needs somebody's bug first, so its lower price does not count.
    expect(offListReason(campaign({ budget: { availableShannons: "300" } }))).toMatch(/Add a tranche/);
  });
  it("names the reason: paused or full, and counts an unused place as free", () => {
    expect(offListReason(campaign({ pause: { at: "2026-12-22T00:00:00Z", note: null, until: null } }))).toMatch(/paused/);
    expect(offListReason(campaign({ counts: { testers: 5, idle: 0 } }))).toMatch(/Every place is taken/);
    expect(offListReason(campaign({ counts: { testers: 5, idle: 1 } }))).toBeNull();
  });
});
