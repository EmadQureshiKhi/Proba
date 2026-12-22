import type { ClaimDto, ProofConfig, PublicCampaignDto, StepDto, TaskFeedStepDto } from "@proba/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { saveClaimDraft } from "../../lib/claimDraft";
import { handsInLate } from "./late";

const store = new Map<string, string>();
beforeEach(() => {
  store.clear();
  vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k), key: (i: number) => [...store.keys()][i] ?? null, get length() { return store.size; } });
});
afterEach(() => vi.unstubAllGlobals());

const claim = { id: "c1", startedAt: "2026-12-22T08:00:00Z", expiresAt: "2026-12-22T10:00:00Z" } as ClaimDto;
const feed = (step: Partial<StepDto>, patch: Partial<TaskFeedStepDto> = {}) => ({ step: { kind: "custom", proofs: null, ...step }, activeClaim: null, late: { claim, until: "2026-12-23T10:00:00Z" }, ...patch }) as TaskFeedStepDto;
const shop = { sampleMerchant: true } as PublicCampaignDto;
const app = { sampleMerchant: false } as PublicCampaignDto;
const proofs = (...types: string[]) => types.map((type, i) => ({ id: `p${i + 1}`, type }) as ProofConfig);

describe("handing in after the time ran out", () => {
  it("is offered for finished work, not beside a running try and not once it is over", () => {
    expect(handsInLate(app, feed({ kind: "first_run" }))).toBe(true);
    expect(handsInLate(app, feed({ kind: "first_run" }, { late: null }))).toBe(false);
    expect(handsInLate(app, feed({ kind: "first_run" }, { activeClaim: claim }))).toBe(false);
  });

  it("needs the app's word to be there already", () => {
    expect(handsInLate(app, feed({ proofs: proofs("text", "confirm") }))).toBe(false);
    expect(handsInLate(app, feed({ proofs: proofs("text", "confirm") }, { late: { claim: { ...claim, confirmation: { event: "level_3", at: "2026-12-22T09:00:00Z", signature: "x" } }, until: "2026-12-23T10:00:00Z" } }))).toBe(true);
  });

  it("an app's own invoice can still be pasted; the sample shop's has to be paid already", () => {
    expect(handsInLate(app, feed({ kind: "make_payment" }))).toBe(true);
    expect(handsInLate(shop, feed({ kind: "make_payment" }))).toBe(false);
    saveClaimDraft(claim, { step: { payment: { invoice: "fibt1", preimage: "0x1", paymentHash: "0x2", evidenceSha256: "0x3" } } });
    expect(handsInLate(shop, feed({ kind: "make_payment" }))).toBe(true);
    expect(handsInLate(shop, feed({ proofs: proofs("payment") }))).toBe(false);
  });
});
