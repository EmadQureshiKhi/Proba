import { APPEAL_WINDOW_S, CLAIM_WINDOW_S, DEVICE_LABELS, STEP_RULES, proofSummary, reviewModeOf, type ProofConfig, type StepDto, type SubmissionDto } from "@proba/shared";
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

type FactStep = Pick<StepDto, "kind" | "reviewer" | "disputeRule" | "timeoutS" | "minDurationS" | "maxDurationS" | "proofs" | "claimWindowS" | "device">;

/** "a recording of 30 to 180 seconds, a link and a written answer", with the first letter raised. */
export function proofList(proofs: ProofConfig[]): string {
  return listOf(proofs.map(proofSummary));
}
/** "One, two and three", with a capital only at the start. */
function listOf(items: string[]): string {
  const parts = items.map((v, i) => (i === 0 ? v : v.charAt(0).toLowerCase() + v.slice(1)));
  return parts.length < 2 ? (parts[0] ?? "") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}

/** What the files of a submission are, for sentences about them; null when it has none. */
export function handedInFiles(s: Pick<SubmissionDto, "proofs" | "evidenceUrl" | "evidenceDeleted">): { noun: string; many: boolean; icon: "video" | "image" } | null {
  const files = s.proofs?.flatMap((p) => (p.files ?? []).map(() => p.type)) ?? (s.evidenceUrl || s.evidenceDeleted ? ["recording"] : []);
  if (!files.length) return null;
  const videos = files.filter((t) => t === "recording").length;
  const many = files.length > 1;
  const noun = videos === 0 ? (many ? "pictures" : "picture") : videos === files.length ? (many ? "recordings" : "recording") : "files";
  return { noun, many, icon: videos ? "video" : "image" };
}

/** What a step is, in a word or two beside its title. */
export function stepLabel(step: Pick<StepDto, "kind" | "proofs">): string {
  if (step.kind !== "custom") return STEP_RULES[step.kind].label;
  const names = { recording: "Recording", screenshot: "Screenshots", text: "Answer", link: "Link", payment: "Payment", confirm: "Confirmed by the app" } as const;
  return listOf([...new Set((step.proofs ?? []).map((p) => names[p.type]))]);
}

/** How a step is checked, in one paragraph: the kind's own text, or one built from what the builder chose. */
export function stepSummary(step: FactStep): string {
  if (step.kind !== "custom") {
    if (step.kind === "make_payment" && step.reviewer !== "automatic") {
      return "The app creates a Fiber invoice, the tester pays it, and the preimage proves the payment. The builder then checks that this tester made it. If they do not decide in time it is paid, and one appeal goes to Proba's operator.";
    }
    return STEP_RULES[step.kind].summary;
  }
  const mode = reviewModeOf(step.reviewer);
  const who =
    mode === "automatic"
      ? "Proba checks every proof by itself and pays at once."
      : mode === "both"
        ? "Proba checks what it can on submission and turns away what does not fit; the builder reviews the rest."
        : "The builder reviews what is handed in.";
  const late = step.timeoutS ? ` If the builder does not decide within ${hoursLabel(step.timeoutS)}, it is approved and paid.` : "";
  const appeal = step.disputeRule === "one_appeal_operator" ? " A rejection comes with a reason and can be appealed once to Proba's operator, within a day." : "";
  return `${who}${late}${appeal}`;
}

/** "30 minutes", "1 hour" or "6 hours", for sentences. */
export function windowWords(seconds: number): string {
  if (seconds < 3600) return `${Math.round(seconds / 60)} minutes`;
  const h = Math.round(seconds / 3600);
  return `${h} ${h === 1 ? "hour" : "hours"}`;
}

/** "30 min" or "6 h". */
export function windowLabel(seconds: number): string {
  return seconds < 3600 ? `${Math.round(seconds / 60)} min` : hoursLabel(seconds);
}

/**
 * The four things every step states before anyone starts it: its evidence, who checks it, what happens if
 * nobody decides, and how a rejection can be disputed. Built from the step as stored on the campaign.
 */
export function stepFacts(step: FactStep, clockSpeed: number): StepFact[] {
  const rule = STEP_RULES[step.kind];
  const length = step.minDurationS != null && step.maxDurationS != null ? `, ${rangeLabel(step.minDurationS, step.maxDurationS)}` : "";
  const evidence = step.kind === "custom" && step.proofs
    ? proofList(step.proofs)
    : rule.evidence === "recording"
      ? `Screen recording${length}`
      : rule.evidence === "payment_proof"
        ? "Proof of a payment made in the app"
        : rule.evidence === "integrity_token"
          ? "Device check for that day"
          : rule.evidence === "bug_report"
            ? `Bug report with a recording${step.maxDurationS != null ? ` of ${fmtDuration(step.maxDurationS)} or less` : ""}`
            : `Recording of the reproduction${step.maxDurationS != null ? ` of ${fmtDuration(step.maxDurationS)} or less` : ""}`;
  const checkedBy =
    step.reviewer === "automatic" ? "Verifies itself" : step.reviewer === "automatic_then_builder" ? "Proba first, then the builder" : step.reviewer === "builder_plus_reproduction" ? "The builder, with a second tester's reproduction" : "The builder";
  const ifUndecided =
    step.reviewer === "automatic" ? "Paid as soon as it verifies" : step.timeoutS != null ? `Approved automatically after ${campaignTime(step.timeoutS, clockSpeed)}` : "Waits for the builder";
  const appeal =
    step.disputeRule === "one_appeal_operator"
      ? `One appeal to Proba's operator, within a day; paid if undecided after ${campaignTime(APPEAL_WINDOW_S, clockSpeed)}`
      : step.disputeRule === "one_appeal_reproduction"
        ? "One appeal within a day, decided by a second tester's reproduction"
        : "No appeal";
  return [
    { label: "Evidence", value: evidence },
    { label: "Checked by", value: checkedBy },
    { label: "If nobody decides", value: ifUndecided },
    { label: "Appeal", value: appeal },
    // Only where a step differs from the usual two hours on any device.
    ...(step.claimWindowS != null && step.claimWindowS !== CLAIM_WINDOW_S ? [{ label: "Time to finish", value: `${windowLabel(step.claimWindowS)} from starting it` }] : []),
    ...(step.device && step.device !== "any" ? [{ label: "Device", value: DEVICE_LABELS[step.device] }] : []),
  ];
}
