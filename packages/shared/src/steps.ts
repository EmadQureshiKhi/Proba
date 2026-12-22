/**
 * Step kinds and their verification rules: evidence, reviewer, dispute rule and timeout.
 * Every subjective step has all four, as Fiber's "Pay for a Verified Result" pattern requires.
 */
export const STEP_KINDS = ["first_run", "make_payment", "daily_open", "bug_report", "think_aloud", "reproduction", "custom"] as const;
export type StepKind = (typeof STEP_KINDS)[number];

/** automatic_then_builder: Proba refuses what fails a check, and the builder decides the rest. */
export type Reviewer = "builder" | "automatic" | "builder_plus_reproduction" | "automatic_then_builder";
/** builder_flag_24h is kept only so steps stored before 16 Dec 2026 still parse; it behaves as "none". */
export type DisputeRule = "none" | "builder_flag_24h" | "one_appeal_reproduction" | "one_appeal_operator";
export type EvidenceType = "recording" | "payment_proof" | "integrity_token" | "bug_report" | "reproduction" | "custom";

export interface StepRule {
  kind: StepKind;
  label: string;
  evidence: EvidenceType;
  reviewer: Reviewer;
  dispute: DisputeRule;
  /** Seconds after submission before the step auto-approves; null means no auto-approval. */
  autoApproveAfterS: number | null;
  recording?: { minS: number; maxS: number };
  /** Plain-language rule shown to testers and on the public report. */
  summary: string;
}

const HOUR = 3600;

export const STEP_RULES: Record<StepKind, StepRule> = {
  first_run: {
    kind: "first_run",
    label: "First run",
    evidence: "recording",
    reviewer: "builder",
    dispute: "none",
    autoApproveAfterS: 48 * HOUR,
    recording: { minS: 60, maxS: 120 },
    summary: "A 60 to 120 second recording that opens on your session code and shows the URL bar. The builder reviews it; if they do not decide within 48 hours it is approved automatically.",
  },
  make_payment: {
    kind: "make_payment",
    label: "Make a payment",
    evidence: "payment_proof",
    reviewer: "automatic",
    dispute: "none",
    autoApproveAfterS: null,
    summary: "Pay the app's invoice from your Proba wallet. The preimage you receive proves the payment, so the step verifies itself.",
  },
  daily_open: {
    kind: "daily_open",
    label: "Daily open",
    evidence: "integrity_token",
    reviewer: "automatic",
    dispute: "none",
    autoApproveAfterS: null,
    summary: "Open the closed-test app once a day. A device attestation for that day verifies it automatically and pays at once, so there is nothing to appeal. Runs in demo mode in this release.",
  },
  bug_report: {
    kind: "bug_report",
    label: "Reproducible bug",
    evidence: "bug_report",
    reviewer: "builder_plus_reproduction",
    dispute: "one_appeal_reproduction",
    autoApproveAfterS: 72 * HOUR,
    recording: { minS: 3, maxS: 60 },
    summary: "Title, steps, expected and actual result, device and browser, plus a recording of 60 seconds or less. The builder decides, a second tester can reproduce it for a fee, one appeal is decided by that reproduction, and base pay is released after 72 hours if the builder does not decide.",
  },
  think_aloud: {
    kind: "think_aloud",
    label: "Think-aloud session",
    evidence: "recording",
    reviewer: "builder",
    dispute: "one_appeal_operator",
    autoApproveAfterS: 48 * HOUR,
    recording: { minS: 300, maxS: 600 },
    summary: "A 5 to 10 minute recording of you using the app while saying what you think. The builder rates it, one appeal goes to the Proba operator, and it is approved automatically after 48 hours.",
  },
  reproduction: {
    kind: "reproduction",
    label: "Reproduce a reported bug",
    evidence: "reproduction",
    reviewer: "builder",
    dispute: "none",
    autoApproveAfterS: 72 * HOUR,
    recording: { minS: 3, maxS: 60 },
    summary: "Follow another tester's bug steps and record whether it reproduces. Your result decides any appeal on that bug.",
  },
  // The builder writes this one: its proofs, reviewer and times are stored with each step (custom.ts).
  custom: {
    kind: "custom",
    label: "Custom step",
    evidence: "custom",
    reviewer: "builder",
    dispute: "one_appeal_operator",
    autoApproveAfterS: 48 * HOUR,
    summary: "The builder writes what to do, what counts as done and which proofs to hand in, up to three. The step says who checks it; if the builder does not decide in time it is paid, and one appeal goes to the Proba operator.",
  },
};

export const REJECT_REASONS = {
  duplicate_evidence: "Duplicate evidence",
  app_not_shown: "App not shown",
  url_or_code_not_visible: "URL bar or session code not visible",
  step_not_completed: "Step not completed",
  too_short_or_cut: "Too short or cut",
  wrong_device: "Wrong device or platform",
  not_reproducible: "Not reproducible",
  duplicate_bug: "Duplicate of a known bug",
  out_of_scope: "Out of scope",
  low_effort: "Low effort",
  policy_breach: "Policy breach",
} as const;
export type RejectReason = keyof typeof REJECT_REASONS;
export const REJECT_REASON_CODES = Object.keys(REJECT_REASONS) as RejectReason[];

/** Operator appeals are decided within 48 hours; an undecided appeal resolves for the tester. */
export const APPEAL_WINDOW_S = 48 * HOUR;
/** How long after a rejection its money and place stay set aside for an appeal. */
export const APPEAL_FILE_S = 24 * HOUR;
/** A claimed step stays reserved this long before its reservation is released. */
export const CLAIM_WINDOW_S = 2 * HOUR;
