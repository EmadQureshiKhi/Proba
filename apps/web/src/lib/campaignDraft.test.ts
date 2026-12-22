import { CreateCampaignBody } from "@proba/shared";
import { describe, expect, it } from "vitest";
import { draftBudget, draftFromTemplate, draftReducer, draftToBody, hasPolicyErrors, needsAppNode, validateDraft, type Draft } from "./campaignDraft";

function valid(): Draft {
  const d = draftFromTemplate("validation_pack");
  return { ...d, title: "Harbor Pay first run", appUrl: "https://harbor.example", appNodePubkey: `02${"ab".repeat(32)}` };
}

describe("campaign draft", () => {
  it("starts from the template's steps and tester count", () => {
    const d = draftFromTemplate("play_pass");
    expect(d.testers).toBe("14");
    expect(d.steps.map((s) => s.kind)).toEqual(["daily_open"]);
  });

  it("proves each day of a Play pass with a screenshot where real money is paid", () => {
    const d = { ...draftFromTemplate("play_pass", "mainnet"), title: "Tally closed test", appUrl: "https://play.google.com/apps/testing/x" };
    expect(d.steps).toMatchObject([{ kind: "custom", maxPerTester: "14", custom: { daily: true, device: "phone", review: "builder", proofs: [{ type: "screenshot" }] } }]);
    expect(validateDraft(d)).toEqual({});
    expect(CreateCampaignBody.safeParse(draftToBody(d)).success).toBe(true);
    // The other templates are the same everywhere.
    expect(draftFromTemplate("bug_bash", "mainnet").steps.map((s) => s.kind)).toEqual(draftFromTemplate("bug_bash", "testnet").steps.map((s) => s.kind));
  });

  it("accepts a complete draft and builds the API body", () => {
    const d = valid();
    expect(validateDraft(d)).toEqual({});
    const body = draftToBody(d);
    expect(body).toMatchObject({ template: "validation_pack", testers: 10, demoClock: false });
    expect(body.steps?.[0]).toMatchObject({ kind: "first_run", priceUsd: 1, maxPerTester: 1 });
  });

  it("needs an app node only when a payment step is present", () => {
    let d = { ...valid(), appNodePubkey: "" };
    expect(needsAppNode(d)).toBe(true);
    expect(validateDraft(d).appNodePubkey).toBeDefined();
    const pay = d.steps.find((s) => s.kind === "make_payment")!;
    d = draftReducer(d, { type: "removeStep", key: pay.key });
    expect(needsAppNode(d)).toBe(false);
    expect(validateDraft(d).appNodePubkey).toBeUndefined();
    expect(draftToBody(d).appNodePubkey).toBeUndefined();
  });

  it("flags fields with plain messages", () => {
    const d: Draft = { ...valid(), title: "x", appUrl: "notaurl", testers: "0" };
    const e = validateDraft(d);
    expect(e.title).toMatch(/at least 3/);
    expect(e.appUrl).toMatch(/https/);
    expect(e.testers).toMatch(/1 and 500/);
  });

  it("blocks steps that reward reviews, ratings or public installs, per field", () => {
    let d = valid();
    const k = d.steps[0]!.key;
    d = draftReducer(d, { type: "step", key: k, patch: { instructions: "Then leave a 5-star review on Google Play." } });
    const e = validateDraft(d);
    expect(e[`steps.${k}.instructions`]).toMatch(/^This step is not allowed on Proba/);
    expect(e[`steps.${k}.title`]).toBeUndefined();
    expect(hasPolicyErrors(e)).toBe(true);
  });

  it("allows installing from a closed-test opt-in link", () => {
    let d = valid();
    const k = d.steps[0]!.key;
    d = draftReducer(d, { type: "step", key: k, patch: { instructions: "Install from the closed test opt-in link on Google Play, then open it." } });
    expect(validateDraft(d)[`steps.${k}.instructions`]).toBeUndefined();
  });

  it("validates price and repetitions", () => {
    let d = valid();
    const k = d.steps[0]!.key;
    d = draftReducer(d, { type: "step", key: k, patch: { priceUsd: "0", maxPerTester: "61" } });
    const e = validateDraft(d);
    expect(e[`steps.${k}.priceUsd`]).toBeDefined();
    expect(e[`steps.${k}.maxPerTester`]).toBeDefined();
  });

  it("adds, moves and removes steps, never below one or above twelve", () => {
    let d = draftFromTemplate("bug_bash");
    const [a, b] = d.steps;
    d = draftReducer(d, { type: "moveStep", key: b!.key, dir: -1 });
    expect(d.steps[0]!.key).toBe(b!.key);
    d = draftReducer(d, { type: "moveStep", key: b!.key, dir: -1 });
    expect(d.steps[0]!.key).toBe(b!.key);
    d = draftReducer(d, { type: "removeStep", key: a!.key });
    d = draftReducer(d, { type: "removeStep", key: b!.key });
    expect(d.steps).toHaveLength(1);
    for (let i = 0; i < 20; i++) d = draftReducer(d, { type: "addStep", kind: "think_aloud" });
    expect(d.steps).toHaveLength(12);
  });

  it("computes the budget with the 20% fee and the $5 minimum", () => {
    expect(draftBudget(valid())).toEqual({ perTesterUsd: 3, payoutsUsd: 30, feeUsd: 6, totalUsd: 36 });
    const small = { ...valid(), testers: "1" };
    expect(draftBudget(small)).toMatchObject({ payoutsUsd: 3, feeUsd: 5, totalUsd: 8 });
    const play = draftFromTemplate("play_pass");
    expect(draftBudget(play).perTesterUsd).toBeCloseTo(0.12 * 14 + 0.5);
  });
});
