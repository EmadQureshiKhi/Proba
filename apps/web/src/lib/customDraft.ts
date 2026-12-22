/**
 * A custom step while it is being written: every field as typed, so nothing is lost when the builder tries another kind
 * of proof. toCustomStep turns it into the shape the server stores; customErrors says what is still wrong, per field.
 */
import {
  CustomStep,
  MAX_PROOFS,
  customProblems,
  type ProofConfig,
  type ProofType,
  type ReviewMode,
  type StepDevice,
  type StepDto,
  type StepKind,
  type TextFormat,
} from "@proba/shared";

export interface DraftProof {
  id: string;
  type: ProofType;
  label: string;
  minS: string;
  maxS: string;
  voice: boolean;
  /** Pictures: how many. */
  min: string;
  max: string;
  showCode: boolean;
  format: TextFormat;
  mask: string;
  /** One accepted answer or code per line. */
  answers: string;
  host: string;
  requireCode: boolean;
  minCkb: string;
  /** What the app calls it when it confirms. */
  event: string;
}

export interface DraftCustom {
  doneRule: string;
  proofs: DraftProof[];
  review: ReviewMode;
  claimWindowS: number;
  reviewWindowS: number;
  device: StepDevice;
  daily: boolean;
}

export const DEFAULT_LABEL: Record<ProofType, string> = {
  recording: "A recording of you doing the step",
  screenshot: "A screenshot of the finished step",
  text: "Your answer",
  link: "The link to your result",
  payment: "Your payment in the app",
  confirm: "The app sees that you finished",
};

export function newProof(id: string, type: ProofType, patch: Partial<DraftProof> = {}): DraftProof {
  return { id, type, label: DEFAULT_LABEL[type], minS: "30", maxS: "180", voice: false, min: "1", max: "3", showCode: true, format: "free", mask: "", answers: "", host: "", requireCode: true, minCkb: "", event: "", ...patch };
}

export function newCustom(patch: Partial<DraftCustom> = {}): DraftCustom {
  return { doneRule: "", proofs: [newProof("p1", "recording")], review: "builder", claimWindowS: 7200, reviewWindowS: 172_800, device: "any", daily: false, ...patch };
}

/** The first free id: ids stay with their proof when another one is removed. */
export function addProof(c: DraftCustom, type: ProofType): DraftCustom {
  if (c.proofs.length >= MAX_PROOFS) return c;
  const id = ["p1", "p2", "p3"].find((x) => !c.proofs.some((p) => p.id === x))!;
  return { ...c, proofs: [...c.proofs, newProof(id, type)] };
}

/** A starting point that asks for what the built-in step asks for, which the builder can then change. */
export function customFrom(kind: StepKind): DraftCustom {
  switch (kind) {
    case "first_run":
      return newCustom({ doneRule: "The recording shows the app opening and the first screen or sign-up finished.", proofs: [newProof("p1", "recording", { minS: "60", maxS: "120" })] });
    case "think_aloud":
      return newCustom({ doneRule: "The tester uses the app and says what they expect, what confuses them and what they like.", proofs: [newProof("p1", "recording", { minS: "300", maxS: "600", voice: true })] });
    case "bug_report":
      return newCustom({
        doneRule: "The bug is real, new, and the steps are clear enough to follow.",
        proofs: [newProof("p1", "recording", { label: "A recording of the bug", minS: "5", maxS: "60" }), newProof("p2", "text", { label: "What you did, what you expected and what happened" })],
        reviewWindowS: 259_200,
      });
    case "make_payment":
      return newCustom({ doneRule: "The payment reached the app.", proofs: [newProof("p1", "payment")], review: "automatic" });
    case "daily_open":
      return newCustom({ doneRule: "The app is opened and used once that day.", proofs: [newProof("p1", "recording", { minS: "10", maxS: "60" })], daily: true });
    default:
      return newCustom();
  }
}

export function customFromStep(s: Pick<StepDto, "doneRule" | "proofs" | "reviewer" | "claimWindowS" | "timeoutS" | "device" | "daily">): DraftCustom {
  return {
    doneRule: s.doneRule ?? "",
    proofs: (s.proofs ?? []).map((p) =>
      newProof(p.id, p.type, {
        label: p.label,
        ...(p.type === "recording" ? { minS: String(p.minS), maxS: String(p.maxS), voice: p.voice } : {}),
        ...(p.type === "screenshot" ? { min: String(p.min), max: String(p.max), showCode: p.showCode } : {}),
        ...(p.type === "text" ? { format: p.format, mask: p.mask ?? "", answers: (p.answers ?? []).join("\n") } : {}),
        ...(p.type === "link" ? { host: p.host ?? "" } : {}),
        ...(p.type === "payment" ? { requireCode: p.requireCode, minCkb: p.minCkb ? String(p.minCkb) : "" } : {}),
        ...(p.type === "confirm" ? { event: p.event } : {}),
      }),
    ),
    review: s.reviewer === "automatic" ? "automatic" : s.reviewer === "automatic_then_builder" ? "both" : "builder",
    claimWindowS: s.claimWindowS ?? 7200,
    reviewWindowS: s.timeoutS ?? 43_200,
    device: s.device ?? "any",
    daily: s.daily ?? false,
  };
}

const lines = (v: string) =>
  v
    .split(/\r?\n/)
    .map((x) => x.trim())
    .filter(Boolean);

function toProof(p: DraftProof): Record<string, unknown> {
  const base = { id: p.id, type: p.type, label: p.label.trim() };
  switch (p.type) {
    case "recording":
      return { ...base, minS: num(p.minS), maxS: num(p.maxS), voice: p.voice };
    case "screenshot":
      return { ...base, min: num(p.min), max: num(p.max), showCode: p.showCode };
    case "text":
      return {
        ...base,
        format: p.format,
        ...(p.format === "pattern" && p.mask.trim() ? { mask: p.mask.trim() } : {}),
        ...((p.format === "list" || p.format === "codes") && lines(p.answers).length ? { answers: lines(p.answers) } : {}),
      };
    case "link":
      return { ...base, ...(p.host.trim() ? { host: siteName(p.host) } : {}) };
    case "payment":
      return { ...base, requireCode: p.requireCode, ...(p.minCkb.trim() ? { minCkb: num(p.minCkb) } : {}) };
    case "confirm":
      return { ...base, event: p.event.trim() };
  }
}

/** "https://www.example.com/path" is what people paste; the site is what counts. */
function siteName(v: string): string {
  const s = v.trim().toLowerCase();
  try {
    return new URL(/^https?:\/\//.test(s) ? s : `https://${s}`).hostname.replace(/^www\./, "");
  } catch {
    return s;
  }
}

function num(v: string): number {
  return v.trim() === "" ? Number.NaN : Number(v);
}

const shape = (c: DraftCustom) => ({ ...c, doneRule: c.doneRule.trim(), proofs: c.proofs.map(toProof) });

/** What the server stores. Call it on a draft without errors. */
export function toCustomStep(c: DraftCustom): CustomStep {
  return shape(c) as unknown as CustomStep;
}

export interface CustomContext {
  testers: number;
  times: number;
  hasAppNode: boolean;
  sampleShop: boolean;
}

const LENGTH = "Between 5 and 600 seconds.";
/** Plain words for the shape errors a builder can cause; the rest cannot be reached from the form. */
const SHAPE: Record<string, string> = {
  minS: LENGTH,
  maxS: LENGTH,
  min: "Between 1 and 6.",
  max: "Between 1 and 6.",
  minCkb: "Write a number of CKB, or leave it empty.",
  mask: "Between 2 and 40 characters.",
  event: "Give it a short name of letters, digits, dots, dashes or underscores, for example level_3.",
  answers: "Up to 5,000 entries of 80 characters each.",
};

/** "Level 3 done" becomes level_3_done while it is typed. */
export const eventName = (v: string): string =>
  v
    .toLowerCase()
    .replace(/\s+/g, "_")
    .replace(/[^a-z0-9_.-]/g, "")
    .slice(0, 40);

/** Problems keyed like "proofs.0.mask", in the words the form shows. */
export function customErrors(c: DraftCustom, ctx: CustomContext): Record<string, string> {
  const out: Record<string, string> = {};
  const parsed = CustomStep.safeParse(shape(c));
  if (!parsed.success) {
    for (const i of parsed.error.issues) {
      const [a, b, field] = i.path.map(String);
      const key = a === "proofs" && b !== undefined && field ? `proofs.${b}.${field}` : (a ?? "proofs");
      out[key] ??= (field && SHAPE[field]) || i.message;
    }
    return out;
  }
  for (const p of customProblems(parsed.data, ctx)) out[p.field] ??= p.message;
  return out;
}

/** Whether Proba could check every proof by itself, so "Automatic" can be offered. */
export function canBeAutomatic(proofs: DraftProof[], sampleShop: boolean): boolean {
  return proofs.length > 0 && proofs.every((p) => p.type === "confirm" || (p.type === "payment" ? p.requireCode || sampleShop : p.type === "text" && p.format === "codes"));
}

export function proofConfigs(c: DraftCustom): ProofConfig[] | null {
  const r = CustomStep.shape.proofs.safeParse(c.proofs.map(toProof));
  return r.success ? r.data : null;
}
