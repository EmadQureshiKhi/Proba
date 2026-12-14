import { describe, expect, it } from "vitest";
import { stepFacts } from "./step-facts";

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
    expect(value(f, "Appeal")).toBe("One appeal to Proba's operator; paid if undecided after 48 h (48 s on the demo clock)");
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
    expect(value(f, "Appeal")).toBe("One appeal, decided by a second tester's reproduction");
  });
});
