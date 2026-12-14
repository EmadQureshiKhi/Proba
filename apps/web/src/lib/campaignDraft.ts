/**
 * Campaign editor state: a reducer plus validation that mirrors the server's schema and policy checker,
 * so builders see "This step is not allowed on Proba" on the field before they submit.
 */
import {
  FEE_RATE,
  MIN_FEE_USD,
  TEMPLATES,
  checkStepPolicy,
  type CampaignDto,
  type CreateCampaignBody,
  type StepKind,
  type TemplateId,
} from "@proba/shared";

export interface DraftStep {
  key: string;
  kind: StepKind;
  title: string;
  instructions: string;
  priceUsd: string;
  maxPerTester: string;
}

export interface Draft {
  template: TemplateId;
  title: string;
  appUrl: string;
  appNodePubkey: string;
  testers: string;
  demoClock: boolean;
  steps: DraftStep[];
}

export type DraftAction =
  | { type: "field"; field: "title" | "appUrl" | "appNodePubkey" | "testers"; value: string }
  | { type: "demoClock"; value: boolean }
  | { type: "step"; key: string; patch: Partial<Omit<DraftStep, "key" | "kind">> }
  | { type: "removeStep"; key: string }
  | { type: "moveStep"; key: string; dir: -1 | 1 }
  | { type: "addStep"; kind: StepKind }
  | { type: "load"; draft: Draft };

let seq = 0;
const nextKey = () => `s${++seq}`;

export function draftFromTemplate(id: TemplateId): Draft {
  const t = TEMPLATES[id];
  return {
    template: id,
    title: "",
    appUrl: "",
    appNodePubkey: "",
    testers: String(t.testers),
    demoClock: false,
    steps: t.steps.map((s) => ({ key: nextKey(), kind: s.kind, title: s.title, instructions: s.instructions, priceUsd: String(s.priceUsd), maxPerTester: String(s.maxPerTester) })),
  };
}

export function draftFromCampaign(c: CampaignDto): Draft {
  return {
    template: c.template,
    title: c.title,
    appUrl: c.appUrl,
    appNodePubkey: c.appNodePubkey ?? "",
    testers: String(c.testerCap),
    demoClock: c.demo,
    steps: c.steps.map((s) => ({ key: nextKey(), kind: s.kind, title: s.title, instructions: s.instructions, priceUsd: String(s.priceUsd), maxPerTester: String(s.maxPerTester) })),
  };
}

const DEFAULT_STEP: Record<StepKind, { title: string; instructions: string; priceUsd: number; maxPerTester: number }> = {
  first_run: { title: "First run", instructions: "Start the recording on your session code, open the app, and complete sign-up or the first screen. Keep the URL bar visible.", priceUsd: 1, maxPerTester: 1 },
  make_payment: { title: "Make a payment", instructions: "Pay the app's test invoice from your Proba wallet. The step verifies itself from the payment proof.", priceUsd: 1, maxPerTester: 1 },
  daily_open: { title: "Daily open", instructions: "Open the closed-test app once today. Each day's open is attested on the device.", priceUsd: 0.12, maxPerTester: 14 },
  bug_report: { title: "Reproducible bug", instructions: "Find a bug, write the steps, expected and actual result, and attach a recording of 60 seconds or less.", priceUsd: 3, maxPerTester: 5 },
  think_aloud: { title: "Think-aloud", instructions: "Record 5 to 10 minutes using the app and say what you expect, what confuses you and what you like.", priceUsd: 1, maxPerTester: 1 },
  reproduction: { title: "Reproduce a bug", instructions: "Follow another tester's steps and record whether the bug happens for you.", priceUsd: 0.5, maxPerTester: 5 },
};

export function draftReducer(state: Draft, a: DraftAction): Draft {
  switch (a.type) {
    case "load":
      return a.draft;
    case "field":
      return { ...state, [a.field]: a.value };
    case "demoClock":
      return { ...state, demoClock: a.value };
    case "step":
      return { ...state, steps: state.steps.map((s) => (s.key === a.key ? { ...s, ...a.patch } : s)) };
    case "removeStep":
      return state.steps.length <= 1 ? state : { ...state, steps: state.steps.filter((s) => s.key !== a.key) };
    case "moveStep": {
      const i = state.steps.findIndex((s) => s.key === a.key);
      const j = i + a.dir;
      if (i < 0 || j < 0 || j >= state.steps.length) return state;
      const steps = [...state.steps];
      [steps[i], steps[j]] = [steps[j]!, steps[i]!];
      return { ...state, steps };
    }
    case "addStep": {
      if (state.steps.length >= 12) return state;
      const d = DEFAULT_STEP[a.kind];
      return { ...state, steps: [...state.steps, { key: nextKey(), kind: a.kind, title: d.title, instructions: d.instructions, priceUsd: String(d.priceUsd), maxPerTester: String(d.maxPerTester) }] };
    }
  }
}

export type DraftErrors = Record<string, string>;

const PUBKEY_RE = /^(0x)?(02|03)[0-9a-f]{64}$/;

function num(v: string): number {
  return v.trim() === "" ? Number.NaN : Number(v);
}

export function needsAppNode(d: Draft): boolean {
  return d.steps.some((s) => s.kind === "make_payment");
}

/** Field errors keyed like "title", "steps.<key>.priceUsd". Policy errors use the checker's own message. */
export function validateDraft(d: Draft): DraftErrors {
  const e: DraftErrors = {};
  const title = d.title.trim();
  if (title.length < 3) e.title = "Give the campaign a title of at least 3 characters.";
  else if (title.length > 100) e.title = "Keep the title under 100 characters.";
  try {
    const u = new URL(d.appUrl.trim());
    if (u.protocol !== "https:" && u.protocol !== "http:") e.appUrl = "Use a web address that starts with https://.";
  } catch {
    e.appUrl = d.appUrl.trim() ? "That does not look like a web address. Include https://." : "Enter the address testers should open.";
  }
  if (needsAppNode(d)) {
    const pk = d.appNodePubkey.trim().toLowerCase();
    if (!pk) e.appNodePubkey = "A payment step needs your app's Fiber node public key.";
    else if (!PUBKEY_RE.test(pk)) e.appNodePubkey = "A node public key is 66 hex characters starting with 02 or 03.";
  }
  const testers = num(d.testers);
  if (!Number.isInteger(testers) || testers < 1 || testers > 500) e.testers = "Choose between 1 and 500 testers.";
  if (d.steps.length < 1) e.steps = "Add at least one step.";
  for (const s of d.steps) {
    const k = `steps.${s.key}`;
    if (!s.title.trim()) e[`${k}.title`] = "Give the step a title.";
    else if (s.title.trim().length > 80) e[`${k}.title`] = "Keep step titles under 80 characters.";
    if (!s.instructions.trim()) e[`${k}.instructions`] = "Tell testers what to do.";
    else if (s.instructions.trim().length > 2000) e[`${k}.instructions`] = "Keep instructions under 2,000 characters.";
    const price = num(s.priceUsd);
    if (!Number.isFinite(price) || price < 0.01 || price > 100) e[`${k}.priceUsd`] = "Price each step between $0.01 and $100.";
    const max = num(s.maxPerTester);
    if (!Number.isInteger(max) || max < 1 || max > 60) e[`${k}.maxPerTester`] = "Between 1 and 60 times per tester.";
    for (const v of checkStepPolicy({ title: s.title, instructions: s.instructions })) {
      const key = `${k}.${v.field}`;
      e[key] ??= v.message;
    }
  }
  return e;
}

export function hasPolicyErrors(e: DraftErrors): boolean {
  return Object.values(e).some((m) => m.startsWith("This step is not allowed on Proba"));
}

export function draftToBody(d: Draft): CreateCampaignBody {
  return {
    template: d.template,
    title: d.title.trim(),
    appUrl: d.appUrl.trim(),
    appNodePubkey: needsAppNode(d) && d.appNodePubkey.trim() ? d.appNodePubkey.trim().toLowerCase() : undefined,
    testers: Number(d.testers),
    demoClock: d.demoClock,
    steps: d.steps.map((s) => ({ kind: s.kind, title: s.title.trim(), instructions: s.instructions.trim(), priceUsd: Number(s.priceUsd), maxPerTester: Number(s.maxPerTester) })),
  };
}

/** Budget for the draft as entered: payouts at full completion, Proba's fee and the total. */
export function draftBudget(d: Draft): { perTesterUsd: number; payoutsUsd: number; feeUsd: number; totalUsd: number } {
  const testers = Math.max(0, Math.floor(num(d.testers) || 0));
  const perTester = d.steps.reduce((a, s) => {
    const p = num(s.priceUsd);
    const m = num(s.maxPerTester);
    return a + (Number.isFinite(p) && Number.isFinite(m) ? p * m : 0);
  }, 0) + (TEMPLATES[d.template].completionBonusUsd ?? 0);
  const payoutsUsd = round2(perTester * testers);
  const feeUsd = payoutsUsd > 0 ? round2(Math.max(MIN_FEE_USD, payoutsUsd * FEE_RATE)) : 0;
  return { perTesterUsd: round2(perTester), payoutsUsd, feeUsd, totalUsd: round2(payoutsUsd + feeUsd) };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export const STEP_ICON: Record<StepKind, "video" | "zap" | "calendar" | "bug" | "mic" | "repeat"> = {
  first_run: "video",
  make_payment: "zap",
  daily_open: "calendar",
  bug_report: "bug",
  think_aloud: "mic",
  reproduction: "repeat",
};
