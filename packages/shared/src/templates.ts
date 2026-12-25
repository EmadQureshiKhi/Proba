import type { CustomStep } from "./custom.js";
import type { Network } from "./network.js";
import { PLAY_DAYS, PLAY_JOIN_DAYS } from "./play.js";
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
    pitch: "14 testers join your closed test and open your Android app every day for 14 days, with a bonus on day 14. Whoever drops out is replaced, and a day nobody opened the app is never charged.",
    testers: 14,
    // How long new testers can join; each one has their own 14 days from then on.
    durationDays: PLAY_JOIN_DAYS,
    completionBonusUsd: 0.5,
    steps: [
      {
        kind: "custom",
        title: "Join the test and open the app",
        instructions: "On your Android phone, signed in with the Google account you gave: open the test's link and tap \"Become a tester\". Then install the app from the link on that page, open it and look around for a few minutes.",
        priceUsd: 0.5,
        maxPerTester: 1,
        custom: {
          doneRule: "One picture shows the page that says you are a tester, another shows the app open on your phone.",
          proofs: [
            { id: "p1", type: "screenshot", label: "The page that says you are a tester, and the app open", min: 2, max: 3, showCode: false },
            { id: "p2", type: "text", label: "What did you expect the app to do, and what was unclear at first?", format: "free" },
          ],
          review: "builder",
          claimWindowS: 24 * 3600,
          reviewWindowS: 24 * 3600,
          device: "phone",
          daily: false,
        },
      },
      {
        kind: "custom",
        title: "Open the app today",
        instructions: "Open the app, use it for a few minutes and try something you have not tried yet. Take a screenshot while you are at it. Stay in the test, with the app installed, until the campaign closes.",
        priceUsd: 0.12,
        maxPerTester: PLAY_DAYS,
        custom: {
          doneRule: "The screenshot was taken today and shows a screen of the app you used.",
          proofs: [
            { id: "p1", type: "screenshot", label: "The app, open today", min: 1, max: 2, showCode: false },
            { id: "p2", type: "text", label: "What did you do today, and did anything look wrong?", format: "free" },
          ],
          review: "builder",
          claimWindowS: 2 * 3600,
          reviewWindowS: 24 * 3600,
          device: "phone",
          daily: true,
        },
      },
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

/** A Play pass on the demo clock: a day is over in seconds, so each open is attested instead of photographed. */
const DEMO_PLAY_STEPS: TemplateStep[] = [
  { kind: "daily_open", title: "Daily open", instructions: "Install from the closed-test opt-in link once, then open the app every day. Each day's open is attested on the device.", priceUsd: 0.12, maxPerTester: PLAY_DAYS },
];

/** Steps that pay only testnet money, because nothing real proves them. */
export const DEMO_KINDS: StepKind[] = ["daily_open"];

/** A template's steps under the rules of `policy`; `demo` is the demo clock, which only testnet money can use for a Play pass. */
export function templateStepsFor(id: TemplateId, policy: Network, demo = false): TemplateStep[] {
  return id === "play_pass" && demo && policy === "testnet" ? DEMO_PLAY_STEPS : TEMPLATES[id].steps;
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
