import { CreateCampaignBody, stepTerms } from "@proba/shared";
import { describe, expect, it } from "vitest";
import { draftFromCampaign, draftFromTemplate, draftReducer, draftToBody, hasPolicyErrors, maxDays, needsAppNode, validateDraft, type Draft } from "./campaignDraft";
import { addProof, canBeAutomatic, customErrors, customFrom, eventName, newCustom, newProof, toCustomStep, type DraftCustom } from "./customDraft";

const ctx = { testers: 10, times: 1, hasAppNode: true, sampleShop: false };
const done = (patch: Partial<DraftCustom> = {}) => newCustom({ doneRule: "The score screen is visible.", ...patch });

function own(custom: DraftCustom = done()): Draft {
  const d = draftFromTemplate("custom");
  const s = d.steps[0]!;
  return { ...d, title: "Lantern levels", appUrl: "https://lantern.example", steps: [{ ...s, title: "Finish level one", instructions: "Play level one to the end.", custom }] };
}
const key = (d: Draft) => d.steps[0]!.key;

describe("custom step draft", () => {
  it("starts from scratch with one empty step and says what is missing", () => {
    const d = draftFromTemplate("custom");
    expect(d.steps).toHaveLength(1);
    const e = validateDraft(d);
    expect(e[`steps.${key(d)}.title`]).toBeDefined();
    expect(e[`steps.${key(d)}.custom.doneRule`]).toMatch(/what counts as done/i);
  });

  it("builds a body the server's own schema accepts", () => {
    const d = own();
    expect(validateDraft(d)).toEqual({});
    const r = CreateCampaignBody.safeParse(draftToBody(d));
    expect(r.success).toBe(true);
    expect(draftToBody(d)).toMatchObject({ template: "custom", durationDays: 4, steps: [{ kind: "custom", custom: { review: "builder", proofs: [{ id: "p1", type: "recording" }] } }] });
  });

  it("keeps what was typed when the kind of proof changes, but sends only what the kind uses", () => {
    const p = newProof("p1", "text", { mask: "AAA-999", host: "example.com", answers: "a\nb" });
    expect(toCustomStep(done({ proofs: [p] })).proofs[0]).toEqual({ id: "p1", type: "text", label: "Your answer", format: "free" });
    expect(toCustomStep(done({ proofs: [{ ...p, format: "pattern" }] })).proofs[0]).toMatchObject({ mask: "AAA-999" });
    expect(toCustomStep(done({ proofs: [{ ...p, format: "list" }] })).proofs[0]).toMatchObject({ answers: ["a", "b"] });
    expect(toCustomStep(done({ proofs: [{ ...p, type: "link" }] })).proofs[0]).toMatchObject({ host: "example.com" });
  });

  it("takes a pasted address as the site a link has to be on", () => {
    const link = (host: string) => toCustomStep(done({ proofs: [newProof("p1", "link", { host })] })).proofs[0];
    expect(link("https://www.Example.com/users/me?x=1")).toMatchObject({ host: "example.com" });
    expect(link("example.com/")).toMatchObject({ host: "example.com" });
    expect(link("  ")).not.toHaveProperty("host");
    expect(customErrors(done({ proofs: [newProof("p1", "link", { host: "not a site" })] }), ctx)["proofs.0.host"]).toBeDefined();
  });

  it("marks the field that is wrong", () => {
    const at = (c: DraftCustom, x = ctx) => customErrors(c, x);
    expect(at(done({ proofs: [newProof("p1", "recording", { minS: "", maxS: "60" })] }))["proofs.0.minS"]).toBe("Between 5 and 600 seconds.");
    expect(at(done({ proofs: [newProof("p1", "recording", { minS: "60", maxS: "60" })] }))["proofs.0.maxS"]).toMatch(/at least 5 seconds/);
    expect(at(done({ proofs: [newProof("p1", "recording", { minS: "1.5" })] }))["proofs.0.minS"]).toBeDefined();
    expect(at(done({ proofs: [newProof("p1", "text", { label: " " })] }))["proofs.0.label"]).toMatch(/what the tester hands in/i);
    expect(at(done({ proofs: [newProof("p1", "text", { format: "pattern" })] }))["proofs.0.mask"]).toMatch(/pattern/);
    expect(at(done({ proofs: [newProof("p1", "text", { format: "codes", answers: "ABCDEF1\nABCDEF2" })] }))["proofs.0.answers"]).toMatch(/needs 10 codes/);
    expect(at(done({ proofs: [newProof("p1", "payment", { minCkb: "abc" })] }))["proofs.0.minCkb"]).toMatch(/number of CKB/);
    expect(at(done({ proofs: [newProof("p1", "payment", { minCkb: "50" })] }), { ...ctx, sampleShop: true })["proofs.0.minCkb"]).toMatch(/sample shop/);
    expect(at(done({ proofs: [newProof("p1", "recording", { minS: "500", maxS: "600" })], claimWindowS: 1800 }))).toEqual({});
    expect(at(done({ proofs: [newProof("p1", "recording", { minS: "600", maxS: "600" })], claimWindowS: 1800 }))["proofs.0.maxS"]).toBeDefined();
  });

  it("offers automatic only for proofs a machine can check", () => {
    const payment = newProof("p1", "payment");
    expect(canBeAutomatic([payment], false)).toBe(true);
    expect(canBeAutomatic([{ ...payment, requireCode: false }], false)).toBe(false);
    expect(canBeAutomatic([{ ...payment, requireCode: false }], true)).toBe(true);
    expect(canBeAutomatic([payment, newProof("p2", "link")], false)).toBe(false);
    expect(canBeAutomatic([newProof("p1", "text", { format: "codes" })], false)).toBe(true);
    expect(canBeAutomatic([newProof("p1", "text", { format: "list" })], false)).toBe(false);
    expect(canBeAutomatic([newProof("p1", "confirm"), payment], false)).toBe(true);
    expect(canBeAutomatic([newProof("p1", "confirm"), newProof("p2", "text")], false)).toBe(false);
    expect(canBeAutomatic([], false)).toBe(false);
  });

  it("names what the app confirms, once per step and once per campaign", () => {
    expect(eventName("Level 3 done!")).toBe("level_3_done");
    const confirm = (event: string, id = "p1") => newProof(id, "confirm", { event });
    expect(customErrors(done({ proofs: [confirm("")] }), ctx)["proofs.0.event"]).toMatch(/short name/);
    expect(customErrors(done({ proofs: [confirm("_x")] }), ctx)["proofs.0.event"]).toBeDefined();
    expect(customErrors(done({ proofs: [confirm("a"), confirm("b", "p2")] }), ctx).proofs).toMatch(/one thing per step/);
    expect(toCustomStep(done({ proofs: [confirm("level_3")] })).proofs[0]).toEqual({ id: "p1", type: "confirm", label: "The app sees that you finished", event: "level_3" });

    const one = own(done({ proofs: [confirm("level_3")], review: "automatic" }));
    expect(validateDraft(one)).toEqual({});
    const two: Draft = { ...one, steps: [one.steps[0]!, { ...one.steps[0]!, key: "other" }] };
    expect(validateDraft(two)["steps.other.custom.proofs.0.event"]).toMatch(/already waits for level_3/);
    expect(hasPolicyErrors(validateDraft(own(done({ proofs: [confirm("left_a_review")] }))))).toBe(true);
    // Words that only look like it are fine.
    for (const ok of ["previewed", "generated", "operated", "started"]) expect(validateDraft(own(done({ proofs: [confirm(ok)] }))), ok).toEqual({});
  });

  it("gives a new proof the first free id, and stops at three", () => {
    let c = addProof(addProof(done(), "link"), "text");
    expect(c.proofs.map((p) => p.id)).toEqual(["p1", "p2", "p3"]);
    expect(addProof(c, "text").proofs).toHaveLength(3);
    c = { ...c, proofs: c.proofs.filter((p) => p.id !== "p2") };
    expect(addProof(c, "payment").proofs.map((p) => p.id)).toEqual(["p1", "p3", "p2"]);
  });

  it("turns every built-in step into a custom one that is valid as it stands", () => {
    for (const kind of ["first_run", "think_aloud", "bug_report", "make_payment", "daily_open"] as const) {
      expect(customErrors(customFrom(kind), { ...ctx, times: 3 }), kind).toEqual({});
    }
    let d = draftFromTemplate("validation_pack");
    const pay = d.steps.find((s) => s.kind === "make_payment")!;
    d = draftReducer(d, { type: "customize", key: pay.key });
    const now = d.steps.find((s) => s.key === pay.key)!;
    expect(now).toMatchObject({ kind: "custom", title: pay.title, priceUsd: pay.priceUsd, custom: { review: "automatic" } });
    expect(needsAppNode(d)).toBe(true);
  });

  it("round-trips through a stored campaign without a change", () => {
    const d = own(
      done({
        proofs: [newProof("p1", "payment", { minCkb: "12.5" }), newProof("p3", "text", { format: "codes", answers: Array.from({ length: 20 }, (_, i) => `CODE-${100 + i}`).join("\n") }), newProof("p2", "recording", { minS: "20", maxS: "90", voice: true })],
        review: "both",
        device: "phone",
        daily: true,
        reviewWindowS: 86_400,
        claimWindowS: 21_600,
      }),
    );
    const body = draftToBody({ ...d, appNodePubkey: `02${"ab".repeat(32)}`, durationDays: "3" });
    const stored = {
      ...body,
      testerCap: body.testers,
      demo: body.demoClock,
      steps: body.steps!.map((s, i) => ({ id: String(i), position: i, ...s, payoutShannons: "1", ...stepTerms(s, { sampleShop: false }) })),
    };
    expect(draftToBody(draftFromCampaign(stored as never))).toEqual(body);
  });

  it("keeps a payment step's code choice, and only sends it for payment steps", () => {
    let d = { ...draftFromTemplate("validation_pack"), title: "Shop", appUrl: "https://shop.example", appNodePubkey: `02${"ab".repeat(32)}` };
    const pay = d.steps.find((s) => s.kind === "make_payment")!;
    d = draftReducer(d, { type: "step", key: pay.key, patch: { paymentCode: false } });
    const body = draftToBody(d);
    expect(body.steps!.map((s) => s.paymentCode)).toEqual(body.steps!.map((s) => (s.kind === "make_payment" ? false : undefined)));
  });

  it("limits the days to what one hold can cover", () => {
    const review = (reviewWindowS: number, r: DraftCustom["review"] = "builder") => own(done({ reviewWindowS, review: r }));
    expect(maxDays(review(12 * 3600))).toBe(6);
    expect(maxDays(review(48 * 3600))).toBe(5);
    expect(maxDays(review(72 * 3600))).toBe(4);
    expect(maxDays({ ...review(72 * 3600, "automatic") })).toBe(7);
    const d = review(72 * 3600);
    expect(validateDraft({ ...d, durationDays: "5" }).durationDays).toMatch(/between 1 and 4 days/);
    expect(validateDraft({ ...d, durationDays: "4" }).durationDays).toBeUndefined();
    for (const bad of ["0", "2.5", "", "x"]) expect(validateDraft({ ...d, durationDays: bad }).durationDays, bad).toBeDefined();
  });

  it("counts days for a daily step against the campaign's own days", () => {
    const d = own(done({ daily: true }));
    const many = draftReducer(d, { type: "step", key: key(d), patch: { maxPerTester: "5" } });
    expect(validateDraft(many)[`steps.${key(d)}.maxPerTester`]).toMatch(/runs for 4 days/);
    expect(validateDraft(draftReducer(d, { type: "step", key: key(d), patch: { maxPerTester: "4" } }))).toEqual({});
  });

  it("holds the done rule and every proof to the policy", () => {
    const rule = own(done({ doneRule: "A five star rating on the store page." }));
    expect(validateDraft(rule)[`steps.${key(rule)}.custom.doneRule`]).toMatch(/^This step is not allowed on Proba/);
    const ask = own(done({ proofs: [newProof("p1", "text", { label: "Your seed phrase" })] }));
    const e = validateDraft(ask);
    expect(e[`steps.${key(ask)}.custom.proofs.0.label`]).toMatch(/^Proba never lets a step ask/);
    expect(hasPolicyErrors(e)).toBe(true);
  });
});
