import { APPEAL_WINDOW_S, STEP_RULES, type StepDto } from "@proba/shared";
import { fmtDuration, hoursLabel } from "./format";

export interface StepFact {
  label: string;
  value: string;
}

/** Campaign time, with what it takes on a demo campaign's fast clock. */
function campaignTime(seconds: number, clockSpeed: number): string {
  const base = hoursLabel(seconds);
  return clockSpeed > 1 ? `${base} (${fmtDuration(seconds / clockSpeed)} on the demo clock)` : base;
}

/** "1 to 2 min" when both ends are whole minutes, otherwise "30 to 90 s". */
function rangeLabel(minS: number, maxS: number): string {
  return minS % 60 === 0 && maxS % 60 === 0 ? `${minS / 60} to ${maxS / 60} min` : `${minS} to ${maxS} s`;
}

/**
 * The four things every step states before anyone starts it: its evidence, who checks it, what happens if
 * nobody decides, and how a rejection can be disputed. Built from the step as stored on the campaign.
 */
export function stepFacts(step: Pick<StepDto, "kind" | "reviewer" | "disputeRule" | "timeoutS" | "minDurationS" | "maxDurationS">, clockSpeed: number): StepFact[] {
  const rule = STEP_RULES[step.kind];
  const length = step.minDurationS != null && step.maxDurationS != null ? `, ${rangeLabel(step.minDurationS, step.maxDurationS)}` : "";
  const evidence =
    rule.evidence === "recording"
      ? `Screen recording${length}`
      : rule.evidence === "payment_proof"
        ? "Proof of a payment made in the app"
        : rule.evidence === "integrity_token"
          ? "Device check for that day"
          : rule.evidence === "bug_report"
            ? `Bug report with a recording${step.maxDurationS != null ? ` of ${fmtDuration(step.maxDurationS)} or less` : ""}`
            : `Recording of the reproduction${step.maxDurationS != null ? ` of ${fmtDuration(step.maxDurationS)} or less` : ""}`;
  const checkedBy =
    step.reviewer === "automatic" ? "Verifies itself" : step.reviewer === "builder_plus_reproduction" ? "The builder, with a second tester's reproduction" : "The builder";
  const ifUndecided =
    step.reviewer === "automatic" ? "Paid as soon as it verifies" : step.timeoutS != null ? `Approved automatically after ${campaignTime(step.timeoutS, clockSpeed)}` : "Waits for the builder";
  const appeal =
    step.disputeRule === "one_appeal_operator"
      ? `One appeal to Proba's operator; paid if undecided after ${campaignTime(APPEAL_WINDOW_S, clockSpeed)}`
      : step.disputeRule === "one_appeal_reproduction"
        ? "One appeal, decided by a second tester's reproduction"
        : "No appeal";
  return [
    { label: "Evidence", value: evidence },
    { label: "Checked by", value: checkedBy },
    { label: "If nobody decides", value: ifUndecided },
    { label: "Appeal", value: appeal },
  ];
}
