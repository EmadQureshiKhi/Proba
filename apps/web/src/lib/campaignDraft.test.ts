import { CreateCampaignBody } from "@proba/shared";
import { describe, expect, it } from "vitest";
import { draftBudget, draftFromCampaign, draftFromTemplate, draftReducer, draftTerms, draftToBody, hasPolicyErrors, listingChange, needsAppNode, validateDraft, type Draft } from "./campaignDraft";

function valid(): Draft {
  const d = draftFromTemplate("validation_pack");
  return { ...d, title: "Harbor Pay first run", appUrl: "https://harbor.example", appNodePubkey: `02${"ab".repeat(32)}` };
}

describe("campaign draft", () => {
  it("starts from the template's steps and tester count", () => {
    const d = draftFromTemplate("play_pass");
    expect(d.testers).toBe("14");
    expect(d.steps.map((s) => [s.kind, s.maxPerTester])).toEqual([["custom", "1"], ["custom", "14"]]);
  });

  const play = (patch: Partial<Draft> = {}): Draft => ({ ...draftFromTemplate("play_pass"), title: "Tally closed test", appUrl: "https://play.google.com/apps/testing/app.tally.habits", ...patch });

  it("proves each day of a Play run with a screenshot", () => {
    const d = play();
    expect(d.steps[1]).toMatchObject({ kind: "custom", maxPerTester: "14", custom: { daily: true, device: "phone", review: "builder", proofs: [{ type: "screenshot" }, { type: "text" }] } });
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

  it("needs the closed test's own link, and names it when the store page was pasted", () => {
    expect(validateDraft(play({ appUrl: "https://tally.example" })).appUrl).toMatch(/Play Console/);
    expect(validateDraft(play({ appUrl: "https://play.google.com/store/apps/details?id=app.tally.habits" })).appUrl).toContain("https://play.google.com/apps/testing/app.tally.habits");
    // A few seconds long, the demo needs no test at Google.
    expect(validateDraft(draftReducer(play({ appUrl: "https://tally.example" }), { type: "demoClock", value: true }))).toEqual({});
  });

  it("keeps the one daily step at Google's 14 days", () => {
    const [join, daily] = play().steps;
    expect(validateDraft(play({ steps: [join!] })).steps).toMatch(/once a day/);
    expect(validateDraft(play({ steps: [join!, { ...daily!, maxPerTester: "10" }] }))[`steps.${daily!.key}.maxPerTester`]).toMatch(/14 days in a row/);
  });

  it("changes the steps of a Play pass with the clock, and brings the builder's own back", () => {
    const d = play();
    const mine = draftReducer(d, { type: "step", key: d.steps[0]!.key, patch: { title: "Join our test" } });
    const demo = draftReducer(mine, { type: "demoClock", value: true });
    expect(demo.steps.map((s) => s.kind)).toEqual(["daily_open"]);
    expect(validateDraft(demo)).toEqual({});
    expect(draftReducer(demo, { type: "demoClock", value: false }).steps[0]!.title).toBe("Join our test");
  });

  it("asks for the real clock when a step is done once a day", () => {
    const d = play({ template: "custom", durationDays: "14", demoClock: true, steps: [{ ...play().steps[1]!, maxPerTester: "3" }] });
    expect(validateDraft(d).demoClock).toMatch(/real clock/);
    expect(validateDraft({ ...d, demoClock: false }).demoClock).toBeUndefined();
    expect(validateDraft({ ...valid(), demoClock: true })).toEqual({});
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
    expect(draftBudget(play).perTesterUsd).toBeCloseTo(0.5 + 0.12 * 14 + 0.5);
  });

  it("lists a new campaign unless its builder says otherwise, and keeps that apart from the budget's terms", () => {
    const d = valid();
    expect(draftToBody(d)).toMatchObject({ listed: true, tags: [] });
    expect(draftFromTemplate("play_pass").tags).toEqual(["Google Play", "Android"]);
    const quiet = draftReducer(d, { type: "listing", patch: { listed: false, tags: ["CKB"] } });
    expect(draftToBody(quiet)).toMatchObject({ listed: false, tags: ["CKB"] });
    expect(draftTerms(quiet)).toBe(draftTerms(d));
    expect(draftTerms({ ...d, testers: "11" })).not.toBe(draftTerms(d));
    // Only what changed here is sent: another tab may have changed the rest.
    expect(listingChange(d, d)).toBeNull();
    expect(listingChange(d, quiet)).toEqual({ listed: false, tags: ["CKB"] });
    expect(listingChange(d, { ...d, tags: ["CKB"] })).toEqual({ tags: ["CKB"] });
    expect(listingChange(d, { ...d, minApproved: 3 })).toEqual({ minApproved: 3 });
    // Neither does who can join: a locked budget stays as it is.
    expect(draftTerms({ ...d, minApproved: 3 })).toBe(draftTerms(d));
  });

  it("opens a campaign from before the list as link only, with the tags it has", () => {
    const step = { id: "s", position: 0, kind: "first_run", title: "First run", instructions: "Open it.", priceUsd: 1, payoutShannons: "1", maxPerTester: 1 };
    const c = { template: "validation_pack", title: "Harbor", appUrl: "https://harbor.example", appNodePubkey: null, testerCap: 5, demo: false, steps: [step] } as unknown as Parameters<typeof draftFromCampaign>[0];
    expect(draftFromCampaign(c)).toMatchObject({ listed: false, tags: [] });
    expect(draftFromCampaign({ ...c, listed: true, tags: [{ slug: "ckb", label: "CKB" }] })).toMatchObject({ listed: true, tags: ["CKB"] });
  });
});
