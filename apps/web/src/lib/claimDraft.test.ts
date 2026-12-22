import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearClaimDraft, loadClaimDraft, saveClaimDraft } from "./claimDraft";
import type { Uploaded } from "./recorderMachine";

/** localStorage as a page sees it: its keys are the object's own. */
function storage() {
  const o = {} as Record<string, string>;
  for (const [name, value] of Object.entries({ getItem: (k: string) => o[k] ?? null, setItem: (k: string, v: string) => void (o[k] = v), removeItem: (k: string) => void delete o[k] })) Object.defineProperty(o, name, { value });
  return o;
}
beforeEach(() => vi.stubGlobal("localStorage", storage()));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const claim = { id: "c1", startedAt: "2027-01-01T00:00:00Z" };

describe("what a tester has done on a step", () => {
  it("stays with the claim while its time changes, as in a pause", () => {
    saveClaimDraft(claim, { p1: { text: "4,250" } });
    expect(loadClaimDraft({ ...claim })).toEqual({ p1: { text: "4,250" } });
  });

  it("loses its files when the step is started again, not what was typed or paid", () => {
    const upload = { uploadId: "u1" } as Uploaded;
    saveClaimDraft(claim, { p1: { upload }, p2: { pictures: [upload] }, p3: { text: "4,250" } });
    expect(loadClaimDraft({ ...claim, startedAt: "2027-01-02T00:00:00Z" })).toEqual({ p1: {}, p2: {}, p3: { text: "4,250" } });
  });

  it("is forgotten when the step is handed in, and when nobody came back to it", () => {
    saveClaimDraft(claim, { p1: { text: "4,250" } });
    clearClaimDraft(claim.id);
    expect(loadClaimDraft(claim)).toEqual({});

    vi.useFakeTimers({ now: new Date("2027-01-01T00:00:00Z") });
    saveClaimDraft(claim, { p1: { text: "4,250" } });
    // A three-day pause and a day of late work later it is still there.
    vi.setSystemTime(new Date("2027-01-05T06:00:00Z"));
    expect(loadClaimDraft(claim)).toEqual({ p1: { text: "4,250" } });
    vi.setSystemTime(new Date("2027-01-09T00:00:00Z"));
    clearClaimDraft("c2");
    expect(loadClaimDraft(claim)).toEqual({});
  });
});
