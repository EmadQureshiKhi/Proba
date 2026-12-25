/**
 * Campaign editor state: a reducer plus validation that mirrors the server's schema and policy checker,
 * so builders see "This step is not allowed on Proba" on the field before they submit.
 */
import {
  FEE_RATE,
  MIN_FEE_USD,
  PLAY_DAYS,
  STEP_RULES,
  TEMPLATES,
  checkEventPolicy,
  checkStepPolicy,
  isPlayRun,
  maxCampaignDays,
  playLinkProblem,
  stepTerms,
  templateStepsFor,
  type BuilderCampaignDto,
  type CampaignDto,
  type CreateCampaignBody,
  type Network,
  type StepDto,
  type StepKind,
  type TemplateId,
} from "@proba/shared";
import { customErrors, customFrom, customFromStep, newCustom, toCustomStep, type DraftCustom } from "./customDraft";
import { RULES } from "./network";

export interface DraftStep {
  key: string;
  kind: StepKind;
  title: string;
  instructions: string;
  priceUsd: string;
  maxPerTester: string;
  /** Set exactly on custom steps. */
  custom?: DraftCustom;
  /** Payment steps on an app's own node: the app writes the tester's one-time code into its invoice. */
  paymentCode: boolean;
}

export interface Draft {
  template: TemplateId;
  title: string;
  appUrl: string;
  appNodePubkey: string;
  testers: string;
  demoClock: boolean;
  /** Only the custom template lets the builder choose. */
  durationDays: string;
  /** On the public list, or only by its link. */
  listed: boolean;
  tags: string[];
  /** Approved steps a new tester must have. */
  minApproved: number;
  steps: DraftStep[];
  /** A Play pass has other steps on the demo clock: the ones it had on the other clock, for switching back. */
  otherClock?: DraftStep[];
}

/** Who can find it and join it: no part of what the budget pays for. */
export type DraftListing = Pick<Draft, "listed" | "tags" | "minApproved">;

/** What the draft cannot tell by itself. */
export interface DraftContext {
  /** The app's node is Proba's own sample shop, whose invoices always name the claim. */
  sampleShop: boolean;
}

export type DraftAction =
  | { type: "field"; field: "title" | "appUrl" | "appNodePubkey" | "testers" | "durationDays"; value: string }
  | { type: "demoClock"; value: boolean }
  | { type: "listing"; patch: Partial<DraftListing> }
  | { type: "step"; key: string; patch: Partial<Omit<DraftStep, "key" | "kind">> }
  | { type: "custom"; key: string; patch: Partial<DraftCustom> }
  | { type: "customize"; key: string }
  | { type: "removeStep"; key: string }
  | { type: "moveStep"; key: string; dir: -1 | 1 }
  | { type: "addStep"; kind: StepKind }
  | { type: "load"; draft: Draft };

let seq = 0;
const nextKey = () => `s${++seq}`;

export function draftFromTemplate(id: TemplateId, rules: Network = RULES): Draft {
  const t = TEMPLATES[id];
  return {
    template: id,
    title: "",
    appUrl: "",
    appNodePubkey: "",
    testers: String(t.testers),
    demoClock: false,
    durationDays: String(t.durationDays),
    listed: true,
    tags: id === "play_pass" ? ["Google Play", "Android"] : [],
    minApproved: 0,
    steps: id === "custom" ? [newStep("custom")] : templateSteps(id, rules),
  };
}

const templateSteps = (id: TemplateId, rules: Network, demo = false): DraftStep[] =>
  templateStepsFor(id, rules, demo).map((s) => ({
    key: nextKey(),
    kind: s.kind,
    title: s.title,
    instructions: s.instructions,
    priceUsd: String(s.priceUsd),
    maxPerTester: String(s.maxPerTester),
    paymentCode: true,
    ...(s.custom ? { custom: customFromStep(stepTerms(s, { sampleShop: false })) } : {}),
  }));

export function draftFromCampaign(c: CampaignDto & Pick<BuilderCampaignDto, "listed">): Draft {
  return {
    template: c.template,
    title: c.title,
    appUrl: c.appUrl,
    appNodePubkey: c.appNodePubkey ?? "",
    testers: String(c.testerCap),
    demoClock: c.demo,
    durationDays: String(c.durationDays ?? TEMPLATES[c.template].durationDays),
    listed: Boolean(c.listed),
    tags: c.tags?.map((t) => t.label) ?? [],
    minApproved: c.minApproved ?? 0,
    steps: c.steps.map(stepFromDto),
  };
}

function stepFromDto(s: StepDto): DraftStep {
  const pay = s.kind === "make_payment" ? s.proofs?.[0] : undefined;
  return {
    key: nextKey(),
    kind: s.kind,
    title: s.title,
    instructions: s.instructions,
    priceUsd: String(s.priceUsd),
    maxPerTester: String(s.maxPerTester),
    paymentCode: pay?.type === "payment" ? pay.requireCode : true,
    ...(s.kind === "custom" ? { custom: customFromStep(s) } : {}),
  };
}

function newStep(kind: StepKind): DraftStep {
  const d = DEFAULT_STEP[kind];
  return { key: nextKey(), kind, title: d.title, instructions: d.instructions, priceUsd: String(d.priceUsd), maxPerTester: String(d.maxPerTester), paymentCode: true, ...(kind === "custom" ? { custom: newCustom() } : {}) };
}

const DEFAULT_STEP: Record<StepKind, { title: string; instructions: string; priceUsd: number; maxPerTester: number }> = {
  first_run: { title: "First run", instructions: "Start the recording on your session code, open the app, and complete sign-up or the first screen. Keep the URL bar visible.", priceUsd: 1, maxPerTester: 1 },
  make_payment: { title: "Make a payment", instructions: "Pay the app's test invoice from your Proba wallet. The step verifies itself from the payment proof.", priceUsd: 1, maxPerTester: 1 },
  daily_open: { title: "Daily open", instructions: "Open the closed-test app once today. Each day's open is attested on the device.", priceUsd: 0.12, maxPerTester: 14 },
  bug_report: { title: "Reproducible bug", instructions: "Find a bug, write the steps, expected and actual result, and attach a recording of 60 seconds or less.", priceUsd: 3, maxPerTester: 5 },
  think_aloud: { title: "Think-aloud", instructions: "Record 5 to 10 minutes using the app and say what you expect, what confuses you and what you like.", priceUsd: 1, maxPerTester: 1 },
  reproduction: { title: "Reproduce a bug", instructions: "Follow another tester's steps and record whether the bug happens for you.", priceUsd: 0.5, maxPerTester: 5 },
  custom: { title: "", instructions: "", priceUsd: 1, maxPerTester: 1 },
};

export function draftReducer(state: Draft, a: DraftAction): Draft {
  switch (a.type) {
    case "load":
      return a.draft;
    case "field":
      return { ...state, [a.field]: a.value };
    case "demoClock":
      if (state.template !== "play_pass" || a.value === state.demoClock) return { ...state, demoClock: a.value };
      return { ...state, demoClock: a.value, steps: state.otherClock ?? templateSteps("play_pass", RULES, a.value), otherClock: state.steps };
    case "listing":
      return { ...state, ...a.patch };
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
    case "custom":
      return { ...state, steps: state.steps.map((s) => (s.key === a.key && s.custom ? { ...s, custom: { ...s.custom, ...a.patch } } : s)) };
    case "customize":
      return { ...state, steps: state.steps.map((s) => (s.key === a.key && !s.custom ? { ...s, kind: "custom", custom: customFrom(s.kind) } : s)) };
    case "addStep":
      return state.steps.length >= 12 ? state : { ...state, steps: [...state.steps, newStep(a.kind)] };
  }
}

export type DraftErrors = Record<string, string>;

const PUBKEY_RE = /^(0x)?(02|03)[0-9a-f]{64}$/;

function num(v: string): number {
  return v.trim() === "" ? Number.NaN : Number(v);
}

export function needsAppNode(d: Draft): boolean {
  return d.steps.some((s) => s.kind === "make_payment" || s.custom?.proofs.some((p) => p.type === "payment"));
}

/** The longest this draft may run: its days, its longest review and a day of grace have to fit in one hold. */
export function maxDays(d: Draft): number {
  return maxCampaignDays(
    d.steps
      .filter((s) => d.template === "custom" || s.custom)
      .map((s) => (s.custom ? (s.custom.review === "automatic" ? null : s.custom.reviewWindowS) : STEP_RULES[s.kind].autoApproveAfterS)),
  );
}

/** Field errors keyed like "title", "steps.<key>.priceUsd". Policy errors use the checker's own message. */
export function validateDraft(d: Draft, ctx: DraftContext = { sampleShop: false }): DraftErrors {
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
  const play = isPlayRun({ template: d.template, demo: d.demoClock });
  if (play && !e.appUrl) {
    const problem = playLinkProblem(d.appUrl);
    if (problem) e.appUrl = problem;
  }
  if (needsAppNode(d)) {
    const pk = d.appNodePubkey.trim().toLowerCase();
    if (!pk) e.appNodePubkey = "A payment step needs your app's Fiber node public key.";
    else if (!PUBKEY_RE.test(pk)) e.appNodePubkey = "A node public key is 66 hex characters starting with 02 or 03.";
  }
  const testers = num(d.testers);
  if (!Number.isInteger(testers) || testers < 1 || testers > 500) e.testers = "Choose between 1 and 500 testers.";
  if (d.steps.length < 1) e.steps = "Add at least one step.";
  const days = d.template === "custom" ? num(d.durationDays) : TEMPLATES[d.template].durationDays;
  const most = maxDays(d);
  if (d.template === "custom" && (!Number.isInteger(days) || days < 1 || days > most)) {
    e.durationDays = `Choose between 1 and ${most} days. A locked budget is held for 8 days at most, and the time you have to review counts too.`;
  }
  if (d.demoClock && d.steps.some((s) => s.custom?.daily)) e.demoClock = "A step done once a day needs the real clock: on the demo clock a day is over in 24 seconds.";
  const daily = d.steps.filter((s) => s.custom?.daily);
  if (play && daily.length !== 1) e.steps = "A Play run has one step done once a day. Use a custom campaign for anything else.";
  const events = new Set<string>();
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
    if (play && s.custom?.daily && max !== PLAY_DAYS) e[`${k}.maxPerTester`] = `Google counts ${PLAY_DAYS} days in a row, so this step is done ${PLAY_DAYS} times.`;
    for (const v of checkStepPolicy({ title: s.title, instructions: s.instructions })) {
      const key = `${k}.${v.field}`;
      e[key] ??= v.message;
    }
    if (!s.custom) continue;
    const found = customErrors(s.custom, { testers: testers || 1, times: max || 1, hasAppNode: Boolean(d.appNodePubkey.trim()), sampleShop: ctx.sampleShop });
    // The missing node is already asked for in "Your app".
    for (const [field, message] of Object.entries(found)) if (!/^proofs\.\d\.type$/.test(field)) e[`${k}.custom.${field}`] = message;
    if (s.custom.daily && Number.isInteger(max) && Number.isInteger(days) && max > days) e[`${k}.maxPerTester`] = `Once a day, and the campaign runs for ${days} days.`;
    if (d.template !== "custom" && d.template !== "play_pass" && days > most) e[`${k}.custom.reviewWindowS`] = "Too long for this template: a locked budget is held for 8 days at most.";
    s.custom.proofs.forEach((p, i) => {
      if (p.type !== "confirm" || !p.event) return;
      const key = `${k}.custom.proofs.${i}.event`;
      if (events.has(p.event)) e[key] ??= `Another step already waits for ${p.event}. Give this one a name of its own.`;
      events.add(p.event);
      for (const v of checkEventPolicy("event", p.event)) e[key] = v.message;
    });
    const words = { doneRule: s.custom.doneRule, ...Object.fromEntries(s.custom.proofs.map((p, i) => [`proofs.${i}.label`, p.label])) };
    // Policy comes first: it is the one thing no other fix would make right.
    for (const v of checkStepPolicy(words)) e[`${k}.custom.${v.field}`] = v.message;
  }
  return e;
}

/** The messages of the policy checker, shown while the builder types rather than on submit. */
export function isPolicyError(message: string): boolean {
  return message.startsWith("This step is not allowed on Proba") || message.startsWith("Proba never lets a step ask");
}

export function hasPolicyErrors(e: DraftErrors): boolean {
  return Object.values(e).some(isPolicyError);
}

export function draftToBody(d: Draft): CreateCampaignBody {
  return {
    template: d.template,
    title: d.title.trim(),
    appUrl: d.appUrl.trim(),
    appNodePubkey: needsAppNode(d) && d.appNodePubkey.trim() ? d.appNodePubkey.trim().toLowerCase() : undefined,
    testers: Number(d.testers),
    demoClock: d.demoClock,
    listed: d.listed,
    tags: d.tags,
    minApproved: d.minApproved,
    ...(d.template === "custom" ? { durationDays: Number(d.durationDays) } : {}),
    steps: d.steps.map((s) => ({
      kind: s.kind,
      title: s.title.trim(),
      instructions: s.instructions.trim(),
      priceUsd: Number(s.priceUsd),
      maxPerTester: Number(s.maxPerTester),
      ...(s.custom ? { custom: toCustomStep(s.custom) } : {}),
      ...(s.kind === "make_payment" ? { paymentCode: s.paymentCode } : {}),
    })),
  };
}

/** What changed about who can find and join it since the editor opened, or null. */
export function listingChange(from: DraftListing, to: DraftListing): Partial<DraftListing> | null {
  const change = {
    ...(from.listed !== to.listed ? { listed: to.listed } : {}),
    ...(from.tags.join("\n") !== to.tags.join("\n") ? { tags: to.tags } : {}),
    ...(from.minApproved !== to.minApproved ? { minApproved: to.minApproved } : {}),
  };
  return Object.keys(change).length ? change : null;
}

/** The same without who can find it, which is no part of what the budget pays for. */
export function draftTerms(d: Draft): string {
  const { listed: _listed, tags: _tags, minApproved: _min, ...terms } = draftToBody(d);
  return JSON.stringify(terms);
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

export const STEP_ICON: Record<StepKind, "video" | "zap" | "calendar" | "bug" | "mic" | "repeat" | "edit"> = {
  first_run: "video",
  make_payment: "zap",
  daily_open: "calendar",
  bug_report: "bug",
  think_aloud: "mic",
  reproduction: "repeat",
  custom: "edit",
};
