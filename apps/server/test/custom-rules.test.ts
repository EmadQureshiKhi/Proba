/** The rules of custom steps and the policy line, as pure functions: what a builder may ask, and how answers are read. */
import { describe, expect, it } from "vitest";
import {
  CustomStep,
  answerProblem,
  checkStepPolicy,
  customEvidenceSha256,
  customProblems,
  linkProblem,
  machineCheckable,
  maskExample,
  matchesMask,
  mentionsCode,
  publicProofs,
  withClaimCode,
  type ProofConfig,
} from "@proba/shared";

const base = { doneRule: "The order page is shown.", review: "builder", claimWindowS: 7200, reviewWindowS: 172_800 } as const;
const step = (proofs: unknown[], patch: Record<string, unknown> = {}) => CustomStep.parse({ ...base, proofs, ...patch });
const text = (patch: Record<string, unknown> = {}) => ({ id: "p1", type: "text", label: "Your order number", format: "free", ...patch });
const ctx = { testers: 2, times: 1, hasAppNode: false, sampleShop: false };
const problems = (c: CustomStep, over: Partial<typeof ctx> = {}) => customProblems(c, { ...ctx, ...over }).map((p) => p.field);

describe("what a custom step may ask", () => {
  it("takes one to three proofs and refuses other shapes", () => {
    expect(() => step([])).toThrow();
    expect(() => step([1, 2, 3, 4].map((n) => text({ id: `p${n}` })))).toThrow();
    expect(() => step([text({ type: "video" })])).toThrow();
    expect(() => step([text()], { claimWindowS: 100 })).toThrow();
    expect(problems(step([text(), text()]))).toEqual(["proofs"]);
    expect(problems(step([text(), text({ id: "p2" })]))).toEqual([]);
  });

  it("only lets Proba decide alone where a machine can tell true from false", () => {
    const pay = (requireCode: boolean): ProofConfig => ({ id: "p1", type: "payment", label: "Pay for one play", requireCode });
    expect(problems(step([text()], { review: "automatic" }))).toEqual(["review"]);
    expect(problems(step([pay(false)], { review: "automatic" }), { hasAppNode: true })).toEqual(["review"]);
    expect(problems(step([pay(true)], { review: "automatic" }), { hasAppNode: true })).toEqual([]);
    expect(machineCheckable(pay(false), true)).toBe(true);
    expect(problems(step([text({ format: "codes", answers: ["AAAA11", "BBBB22"] })], { review: "automatic" }))).toEqual([]);
    expect(problems(step([text({ format: "list", answers: ["red"] })], { review: "automatic" }))).toEqual(["review"]);
  });

  it("needs a node for a payment, a pattern for a pattern, and enough unguessable codes", () => {
    expect(problems(step([{ id: "p1", type: "payment", label: "Pay once", requireCode: true }]))).toEqual(["proofs.0.type"]);
    expect(problems(step([text({ format: "pattern" })]))).toEqual(["proofs.0.mask"]);
    expect(problems(step([text({ format: "pattern", mask: "---" })]))).toEqual(["proofs.0.mask"]);
    expect(problems(step([text({ format: "codes" })]))).toEqual(["proofs.0.answers"]);
    expect(problems(step([text({ format: "codes", answers: ["AAAA11"] })]))).toEqual(["proofs.0.answers"]);
    expect(problems(step([text({ format: "codes", answers: ["AAAA11", "aaaa11 "] })]))).toEqual(["proofs.0.answers"]);
    expect(problems(step([text({ format: "codes", answers: ["A1", "B2"] })]))).toEqual(["proofs.0.answers"]);
  });

  it("gives a recording enough time", () => {
    const rec = { id: "p1", type: "recording", label: "A recording", minS: 600, maxS: 600 };
    expect(problems(step([rec]))).toEqual(["proofs.0.maxS"]);
    const two = [{ ...rec, minS: 590, maxS: 600 }, { ...rec, id: "p2", minS: 590, maxS: 600 }, { ...rec, id: "p3", minS: 590, maxS: 600 }];
    expect(problems(step(two, { claimWindowS: 1800 }))).toEqual(["claimWindowS"]);
    expect(problems(step(two))).toEqual([]);
  });
});

describe("reading answers", () => {
  it("matches patterns one character at a time, never as a regular expression", () => {
    expect(matchesMask("AAA-9999", "abc-1234")).toBe(true);
    expect(matchesMask("AAA-9999", "abc-12345")).toBe(false);
    expect(matchesMask("*.9", "x.1")).toBe(true);
    expect(matchesMask("*.9", "xy1")).toBe(false);
    expect(maskExample("ORD-AA-999")).toBe("ORD-AB-123");
  });

  it("explains what does not fit", () => {
    expect(answerProblem({ format: "number" }, "1,250.50")).toBeNull();
    expect(answerProblem({ format: "number" }, "about 12")).toMatch(/number/);
    expect(answerProblem({ format: "email" }, "nia at example")).toMatch(/without spaces/);
    expect(answerProblem({ format: "pattern", mask: "AA99" }, "7788")).toMatch(/AB12/);
    expect(answerProblem({ format: "list", answers: ["Blue"] }, " blue ")).toBeNull();
    expect(answerProblem({ format: "list", answers: ["Blue"] }, "red")).toMatch(/not the answer/);
    expect(answerProblem({ format: "free" }, "  ")).toMatch(/Write/);
  });

  it("accepts only full web addresses on the asked site", () => {
    expect(linkProblem({}, "https://example.com/a?b=1")).toBeNull();
    for (const bad of ["example.com", "javascript:alert(1)", "https://user:pw@example.com/", "http://localhost:3000", "ftp://example.com", "https://10.0.0.1/x"]) {
      expect(linkProblem({}, bad)).not.toBeNull();
    }
    expect(linkProblem({ host: "example.com" }, "https://shop.example.com/x")).toBeNull();
    expect(linkProblem({ host: "example.com" }, "https://badexample.com/x")).toMatch(/on example.com/);
  });

  it("keeps the accepted answers from testers", () => {
    const [p] = publicProofs([text({ format: "codes", answers: ["AAAA11"] }) as ProofConfig]);
    expect(p).toEqual({ id: "p1", type: "text", label: "Your order number", format: "codes" });
  });

  it("hashes the same answer from two claims differently, whatever order the proofs come in", async () => {
    const a = { id: "p1", type: "text" as const, value: " 42 " };
    const b = { id: "p2", type: "link" as const, value: "https://example.com" };
    expect(await customEvidenceSha256("c1", [a, b])).toBe(await customEvidenceSha256("c1", [b, { ...a, value: "42" }]));
    expect(await customEvidenceSha256("c1", [a])).not.toBe(await customEvidenceSha256("c2", [a]));
  });
});

describe("the one-time code", () => {
  it("joins the app's address without disturbing it", () => {
    expect(withClaimCode("https://app.example/play?lang=en#/start", "K7Q2MX")).toBe("https://app.example/play?lang=en&proba=K7Q2MX#/start");
    expect(withClaimCode("https://app.example?proba=old", "K7Q2MX")).toBe("https://app.example/?proba=K7Q2MX");
  });
  it("counts only as a word of its own", () => {
    expect(mentionsCode("Ownd play, proba:k7q2mx", "K7Q2MX")).toBe(true);
    expect(mentionsCode("K7Q2MX9", "K7Q2MX")).toBe(false);
    expect(mentionsCode("", "K7Q2MX")).toBe(false);
  });
});

describe("the policy line", () => {
  const terms = (instructions: string) => checkStepPolicy({ instructions }).map((v) => v.term);
  it.each([
    "Follow us on X and send the link.",
    "Subscribe to our channel.",
    "Star our repo, then paste your username.",
    "Retweet the launch post.",
    "Like our tweet.",
    "Leave a review.",
    "You left a review on the app store.",
    "You followed us on X.",
    "You rated the app.",
    "Send us your seed phrase.",
    "Paste your wallet private key here.",
    "Upload a photo of your passport.",
    "Share the password you used.",
    "Show your credit card number.",
  ])("refuses: %s", (s) => expect(terms(s)).not.toEqual([]));

  it.each([
    "Follow the steps on the page and start the app.",
    "Create an account with an email and a password.",
    "Record your screen while you set a password and sign in.",
    "Back up the seed phrase the way the app tells you, then lock the wallet.",
    "Show the password reset screen.",
    "Do not show your seed phrase in the recording.",
    "Subscribe to a plan with the test card the app gives you.",
    "Report a bug in the card number field.",
    "Open the star map and zoom in.",
    "You followed the guide to the end.",
  ])("allows: %s", (s) => expect(terms(s)).toEqual([]));

  it("reads a proof's label as the thing being asked for", () => {
    expect(checkStepPolicy({ "steps.0.custom.proofs.0.label": "Your account password" })[0]?.term).toBe("personal secret");
    expect(checkStepPolicy({ "steps.0.custom.proofs.0.label": "Screenshot of the password reset page" })).toEqual([]);
  });
});
