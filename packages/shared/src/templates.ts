import type { CustomStep } from "./custom.js";
import type { Network } from "./network.js";
import type { StepKind } from "./steps.js";

export const TEMPLATE_IDS = ["validation_pack", "bug_bash", "play_pass", "custom"] as const;
export type TemplateId = (typeof TEMPLATE_IDS)[number];

export interface TemplateStep {
  kind: StepKind;
  title: string;
  instructions: string;
  priceUsd: number;
  /** How many times one tester may complete it: 1 for once, 14 for a 14-day daily step, N bugs. */
  maxPerTester: number;
  /** Kind "custom": its proofs and rules. */
  custom?: CustomStep;
}

export interface Template {
  id: TemplateId;
  name: string;
  pitch: string;
  testers: number;
  steps: TemplateStep[];
  /** Day-14 style completion bonus paid once per tester who finished every occurrence. */
  completionBonusUsd?: number;
  /** Default for the custom template, where the builder picks the days. */
  durationDays: number;
  fiberAppOnly?: StepKind[];
}

export const TEMPLATES: Record<TemplateId, Template> = {
  validation_pack: {
    id: "validation_pack",
    name: "Validation pack",
    pitch: "10 outside testers each run your first-use flow, pay inside your app and think aloud. For grant milestones and hackathon validation.",
    testers: 10,
    durationDays: 5,
    steps: [
      { kind: "first_run", title: "First run", instructions: "Start the recording on your session code, open the app, and complete sign-up or the first screen. Keep the URL bar visible.", priceUsd: 1, maxPerTester: 1 },
      { kind: "make_payment", title: "Make a payment", instructions: "Pay the app's test invoice from your Proba wallet. The step verifies itself from the payment proof.", priceUsd: 1, maxPerTester: 1 },
      { kind: "think_aloud", title: "Think-aloud", instructions: "Record 5 to 10 minutes using the app and say what you expect, what confuses you and what you like.", priceUsd: 1, maxPerTester: 1 },
    ],
    fiberAppOnly: ["make_payment"],
  },
  bug_bash: {
    id: "bug_bash",
    name: "Bug bash",
    pitch: "Pay per approved, reproducible bug. A second tester reproduces each report for a small fee.",
    testers: 10,
    durationDays: 3,
    steps: [
      { kind: "bug_report", title: "Reproducible bug", instructions: "Find a bug, write the steps, expected and actual result, and attach a recording of 60 seconds or less.", priceUsd: 3, maxPerTester: 5 },
      { kind: "reproduction", title: "Reproduce a bug", instructions: "Follow another tester's steps and record whether the bug happens for you.", priceUsd: 0.5, maxPerTester: 5 },
    ],
  },
  play_pass: {
    id: "play_pass",
    name: "Play 12-tester pass",
    pitch: "14 testers open your closed-test Android app every day for 14 days, paid per verified day, with a day-14 bonus. Unverified days are never charged.",
    testers: 14,
    durationDays: 14,
    completionBonusUsd: 0.5,
    steps: [
      { kind: "daily_open", title: "Daily open", instructions: "Install from the closed-test opt-in link once, then open the app every day. Each day's open is attested on the device.", priceUsd: 0.12, maxPerTester: 14 },
    ],
  },
  custom: {
    id: "custom",
    name: "Custom campaign",
    pitch: "Write your own steps, choose the proof each one needs and who checks it, and set your own prices and days.",
    testers: 10,
    durationDays: 4,
    steps: [],
  },
};

/**
 * The daily open runs on a demo attestation, so it exists only with testnet money. Where real money is paid, each day is
 * proven with a screenshot the builder can look at.
 */
const DAILY_SCREENSHOT: Omit<TemplateStep, "priceUsd" | "maxPerTester"> = {
  kind: "custom",
  title: "Daily open",
  instructions: "Install from the closed-test opt-in link once. Then every day: open the app, use it for a minute, and take a screenshot of what you did.",
  custom: {
    doneRule: "The screenshot was taken today and shows the app open on a screen you used.",
    proofs: [{ id: "p1", type: "screenshot", label: "The app, open today", min: 1, max: 2, showCode: false }],
    review: "builder",
    claimWindowS: 2 * 3600,
    reviewWindowS: 24 * 3600,
    device: "phone",
    daily: true,
  },
};

/** Steps that pay only testnet money, because nothing real proves them. */
export const DEMO_KINDS: StepKind[] = ["daily_open"];

/** A template's steps under the rules of `policy`. */
export function templateStepsFor(id: TemplateId, policy: Network): TemplateStep[] {
  return TEMPLATES[id].steps.map((s) => (policy === "mainnet" && s.kind === "daily_open" ? { ...DAILY_SCREENSHOT, priceUsd: s.priceUsd, maxPerTester: s.maxPerTester } : s));
}

/** Builder price = tester payouts plus Proba's 20% fee, minimum $5 per campaign. */
export const FEE_RATE = 0.2;
export const MIN_FEE_USD = 5;

export function templateBudgetUsd(t: Template, testers = t.testers): { payoutsUsd: number; feeUsd: number; totalUsd: number } {
  const perTester = t.steps.reduce((s, st) => s + st.priceUsd * st.maxPerTester, 0) + (t.completionBonusUsd ?? 0);
  const payoutsUsd = round2(perTester * testers);
  const feeUsd = round2(Math.max(MIN_FEE_USD, payoutsUsd * FEE_RATE));
  return { payoutsUsd, feeUsd, totalUsd: round2(payoutsUsd + feeUsd) };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
