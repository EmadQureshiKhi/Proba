import { describe, expect, it } from "vitest";
import { stepTerms, type CustomStep } from "@proba/shared";
import { stepFacts, stepLabel, stepSummary } from "./step-facts";

const value = (facts: ReturnType<typeof stepFacts>, label: string) => facts.find((f) => f.label === label)?.value;

describe("stepFacts", () => {
  it("states evidence, reviewer, timeout and appeal for a reviewed recording", () => {
    const f = stepFacts({ kind: "first_run", reviewer: "builder", disputeRule: "none", timeoutS: 172_800, minDurationS: 60, maxDurationS: 120 }, 1);
    expect(f.map((x) => x.label)).toEqual(["Evidence", "Checked by", "If nobody decides", "Appeal"]);
    expect(value(f, "Evidence")).toBe("Screen recording, 1 to 2 min");
    expect(value(f, "Checked by")).toBe("The builder");
    expect(value(f, "If nobody decides")).toBe("Approved automatically after 48 h");
    expect(value(f, "Appeal")).toBe("No appeal");
  });

  it("shows what a timeout takes on a demo campaign's fast clock", () => {
    const f = stepFacts({ kind: "think_aloud", reviewer: "builder", disputeRule: "one_appeal_operator", timeoutS: 172_800, minDurationS: 300, maxDurationS: 600 }, 3600);
    expect(value(f, "If nobody decides")).toBe("Approved automatically after 48 h (48 s on the demo clock)");
    expect(value(f, "Appeal")).toBe("One appeal to Proba's operator, within a day; paid if undecided after 48 h (48 s on the demo clock)");
  });

  it("says a self-verifying step pays as soon as it verifies", () => {
    const f = stepFacts({ kind: "make_payment", reviewer: "automatic", disputeRule: "none", timeoutS: null, minDurationS: null, maxDurationS: null }, 1);
    expect(value(f, "Evidence")).toBe("Proof of a payment made in the app");
    expect(value(f, "Checked by")).toBe("Verifies itself");
    expect(value(f, "If nobody decides")).toBe("Paid as soon as it verifies");
  });

  it("names the reproduction appeal on a bug report", () => {
    const f = stepFacts({ kind: "bug_report", reviewer: "builder_plus_reproduction", disputeRule: "one_appeal_reproduction", timeoutS: 259_200, minDurationS: 3, maxDurationS: 60 }, 1);
    expect(value(f, "Evidence")).toBe("Bug report with a recording of 1 min or less");
    expect(value(f, "Appeal")).toBe("One appeal within a day, decided by a second tester's reproduction");
  });

  describe("custom steps", () => {
    const base: CustomStep = {
      doneRule: "The score is visible.",
      proofs: [
        { id: "p1", type: "recording", label: "The level", minS: 30, maxS: 180, voice: true },
        { id: "p2", type: "link", label: "Result page", host: "lantern.example" },
        { id: "p3", type: "text", label: "Score", format: "number" },
      ],
      review: "both",
      claimWindowS: 21_600,
      reviewWindowS: 86_400,
      device: "phone",
      daily: false,
    };
    const step = (patch: Partial<CustomStep> = {}) => ({ kind: "custom" as const, ...stepTerms({ kind: "custom", custom: { ...base, ...patch } }, { sampleShop: false }) });

    it("lists every proof, who checks, and only the unusual times and devices", () => {
      const f = stepFacts(step(), 1);
      expect(value(f, "Evidence")).toBe("A screen recording of 30 seconds to 3 minutes with your voice, a link on lantern.example and a number");
      expect(value(f, "Checked by")).toBe("Proba first, then the builder");
      expect(value(f, "If nobody decides")).toBe("Approved automatically after 24 h");
      expect(value(f, "Appeal")).toMatch(/One appeal to Proba's operator/);
      expect(value(f, "Time to finish")).toBe("6 h from starting it");
      expect(value(f, "Device")).toBe("Phones only");
      const usual = stepFacts(step({ claimWindowS: 7200, device: "any" }), 1).map((x) => x.label);
      expect(usual).toEqual(["Evidence", "Checked by", "If nobody decides", "Appeal"]);
    });

    it("says how it is checked in words that fit the choice", () => {
      expect(stepSummary(step({ review: "automatic" }))).toBe("Proba checks every proof by itself and pays at once.");
      expect(stepSummary(step({ review: "builder" }))).toMatch(/^The builder reviews.*within 24 h.*appealed once/);
      expect(stepSummary(step())).toMatch(/^Proba checks what it can/);
    });

    it("tells a payment the builder reviews from one that verifies itself", () => {
      const pay = (paymentCode: boolean) => ({ kind: "make_payment" as const, ...stepTerms({ kind: "make_payment", paymentCode }, { sampleShop: false }) });
      expect(value(stepFacts(pay(true), 1), "Checked by")).toBe("Verifies itself");
      expect(value(stepFacts(pay(false), 1), "Checked by")).toBe("Proba first, then the builder");
      expect(stepSummary(pay(false))).toMatch(/builder then checks that this tester made it/);
    });

    it("labels a step by its proofs", () => {
      expect(stepLabel(step())).toBe("Recording, link and answer");
    });
  });
});
