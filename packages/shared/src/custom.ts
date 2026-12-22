/**
 * Custom steps: the builder writes what to do, what counts as done and which proofs to hand in (1 to 3, all
 * required), and chooses who checks them. The same proof list describes a payment step for an app with its own node.
 * Built-in steps keep their own rules (STEP_RULES); a step without a proof list behaves exactly as it always has.
 */
import { z } from "zod";
import { EventName, type ConfirmationDto } from "./app-confirm.js";
import { sha256Hex } from "./invoice.js";
import { STEP_RULES, type StepKind } from "./steps.js";

export const PROOF_TYPES = ["recording", "screenshot", "text", "link", "payment", "confirm"] as const;
export type ProofType = (typeof PROOF_TYPES)[number];

export const TEXT_FORMATS = ["free", "number", "email", "pattern", "list", "codes"] as const;
export type TextFormat = (typeof TEXT_FORMATS)[number];

export const MAX_PROOFS = 3;
/** Longest recording a step may ask for. */
export const MAX_RECORDING_S = 600;
/** Most pictures one proof may ask for. */
export const MAX_SCREENSHOTS = 6;
/** Largest recording. */
export const MAX_RECORDING_BYTES = 250 * 1024 * 1024;
/** Two programs rarely agree on a video's length to the tenth of a second, so this much either way is forgiven. */
export const LENGTH_SLACK_S = 1;
/** A single-use code shorter than this could be guessed. */
export const MIN_CODE_LENGTH = 6;
/** What Proba's own sample shop charges, so a step on it cannot ask for more. */
export const SAMPLE_SHOP_CKB = 10;
/** Wrong answers a tester may send for one claim, so a checked answer cannot be found by trying. */
export const MAX_WRONG_ANSWERS = 5;

const Id = z.string().regex(/^p[1-9]$/);
/** What the tester is asked to hand in, in the builder's words. */
const Label = z.string().trim().min(3, "Say what the tester hands in, in a few words.").max(120);

const RecordingProof = z.object({
  id: Id,
  type: z.literal("recording"),
  label: Label,
  minS: z.number().int().min(5).max(MAX_RECORDING_S),
  maxS: z.number().int().min(10).max(MAX_RECORDING_S),
  /** The tester talks while recording. */
  voice: z.boolean().default(false),
});
const ScreenshotProof = z.object({
  id: Id,
  type: z.literal("screenshot"),
  label: Label,
  /** How many pictures, screenshots or photos. */
  min: z.number().int().min(1).max(MAX_SCREENSHOTS),
  max: z.number().int().min(1).max(MAX_SCREENSHOTS),
  /** The tester's one-time code has to be visible in at least one of them. */
  showCode: z.boolean().default(true),
});
const TextProof = z.object({
  id: Id,
  type: z.literal("text"),
  label: Label,
  format: z.enum(TEXT_FORMATS),
  /** pattern: A is a letter, 9 a digit, * either; every other character stands for itself. */
  mask: z.string().trim().min(2).max(40).optional(),
  /** list: accepted answers. codes: single-use codes the builder hands out inside the app. Never sent to testers. */
  answers: z.array(z.string().trim().min(1).max(80)).min(1).max(5000).optional(),
});
const LinkProof = z.object({
  id: Id,
  type: z.literal("link"),
  label: Label,
  /** The link must be on this site (or a subdomain of it). */
  host: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/, "Write a site name such as example.com.")
    .max(100)
    .optional(),
});
const PaymentProof = z.object({
  id: Id,
  type: z.literal("payment"),
  label: Label,
  /** The app writes the tester's one-time code into its invoice, which proves this tester made this payment. */
  requireCode: z.boolean(),
  minCkb: z.number().min(0).max(1_000_000).optional(),
});
const ConfirmProof = z.object({
  id: Id,
  type: z.literal("confirm"),
  label: Label,
  /** What the app's server calls it when it tells Proba. */
  event: EventName,
});

export const ProofConfig = z.discriminatedUnion("type", [RecordingProof, ScreenshotProof, TextProof, LinkProof, PaymentProof, ConfirmProof]);
export type ProofConfig = z.infer<typeof ProofConfig>;
export type ProofOf<T extends ProofType> = Extract<ProofConfig, { type: T }>;

/** automatic: Proba checks the proofs and pays. builder: the builder decides. both: Proba refuses what fails a check, the builder decides the rest. */
export const REVIEW_MODES = ["automatic", "builder", "both"] as const;
export type ReviewMode = (typeof REVIEW_MODES)[number];
export const DEVICES = ["any", "phone", "desktop"] as const;
export type StepDevice = (typeof DEVICES)[number];

const HOUR = 3600;
/** How long a claimed step stays reserved, in campaign time. */
export const CLAIM_WINDOWS_S = [HOUR / 2, HOUR, 2 * HOUR, 6 * HOUR, 12 * HOUR, 24 * HOUR] as const;
/** How long the builder has to decide before the step is paid. */
export const REVIEW_WINDOWS_S = [12 * HOUR, 24 * HOUR, 48 * HOUR, 72 * HOUR] as const;

const oneOf = (values: readonly number[]) => z.number().int().refine((v) => values.includes(v), "Pick one of the offered times.");

export const CustomStep = z.object({
  /** What counts as done, in the builder's words: testers read it before starting and the reviewer judges by it. */
  doneRule: z.string().trim().min(5, "Say what counts as done.").max(500),
  proofs: z.array(ProofConfig).min(1, "Ask for at least one proof.").max(MAX_PROOFS),
  review: z.enum(REVIEW_MODES),
  claimWindowS: oneOf(CLAIM_WINDOWS_S),
  reviewWindowS: oneOf(REVIEW_WINDOWS_S),
  device: z.enum(DEVICES).default("any"),
  /** Once a day: "times per tester" counts days. */
  daily: z.boolean().default(false),
});
export type CustomStep = z.infer<typeof CustomStep>;

export const PROOF_LABELS: Record<ProofType, string> = {
  recording: "Screen recording",
  screenshot: "Screenshots or photos",
  text: "Written answer",
  link: "Link",
  payment: "Payment in the app",
  confirm: "Your app confirms it",
};
/** The same names as testers and readers of a campaign see them. */
export const PROOF_NAMES: Record<ProofType, string> = { ...PROOF_LABELS, confirm: "Confirmed by the app" };
export const TEXT_FORMAT_LABELS: Record<TextFormat, string> = {
  free: "Any text",
  number: "A number",
  email: "An email or account name",
  pattern: "A fixed pattern",
  list: "One of the answers you list",
  codes: "A single-use code from your list",
};
export const REVIEW_LABELS: Record<ReviewMode, string> = {
  automatic: "Automatic: Proba checks it and pays",
  builder: "You review each one",
  both: "Both: Proba checks first, you review what passed",
};
export const DEVICE_LABELS: Record<StepDevice, string> = { any: "Any device", phone: "Phones only", desktop: "Computers only" };

/** Step rows store the reviewer as text, beside the built-in ones. */
export function reviewerOf(mode: ReviewMode): string {
  return mode === "both" ? "automatic_then_builder" : mode;
}
export function reviewModeOf(reviewer: string): ReviewMode {
  return reviewer === "automatic_then_builder" ? "both" : reviewer === "automatic" ? "automatic" : "builder";
}

/**
 * Whether a machine can tell a true proof from a false one, with no person looking. A payment counts only when it is
 * tied to this tester: by the code in the app's invoice, or because Proba's own sample shop issued it for the claim. An
 * app's confirmation is signed and names the tester's code.
 */
export function machineCheckable(p: ProofConfig, sampleShop: boolean): boolean {
  if (p.type === "payment") return p.requireCode || sampleShop;
  return p.type === "confirm" || (p.type === "text" && p.format === "codes");
}

export interface CustomProblem {
  /** Dotted path inside the custom step, e.g. "proofs.0.mask". */
  field: string;
  message: string;
}

/** The person recording needs time around the recording itself: opening the app, retrying, uploading. */
const HANDS_ON_MARGIN_S = 10 * 60;

/** Everything a custom step must satisfy beyond its shape. `times` is how often one tester may do it. */
export function customProblems(c: CustomStep, ctx: { testers: number; times: number; hasAppNode: boolean; sampleShop: boolean }): CustomProblem[] {
  const out: CustomProblem[] = [];
  const add = (field: string, message: string) => out.push({ field, message });
  const ids = new Set(c.proofs.map((p) => p.id));
  if (ids.size !== c.proofs.length) add("proofs", "Two proofs share an id.");
  let recorded = 0;
  c.proofs.forEach((p, i) => {
    const at = (k: string) => `proofs.${i}.${k}`;
    if (p.type === "recording") {
      recorded += p.minS;
      if (p.maxS < p.minS + 5) add(at("maxS"), "The longest recording must be at least 5 seconds above the shortest.");
    }
    if (p.type === "screenshot" && p.max < p.min) add(at("max"), "The most cannot be below the least.");
    if (p.type === "payment" && !ctx.hasAppNode) add(at("type"), "A payment proof needs your app's Fiber node public key.");
    if (p.type === "payment" && ctx.sampleShop && (p.minCkb ?? 0) > SAMPLE_SHOP_CKB) add(at("minCkb"), `Proba's sample shop charges ${SAMPLE_SHOP_CKB} CKB, so ask for that or less.`);
    if (p.type === "text") {
      if (p.format === "pattern" && !p.mask) add(at("mask"), "Write the pattern, for example AAA-9999.");
      if (p.format === "pattern" && p.mask && !/[A9*]/.test(p.mask)) add(at("mask"), "Use A for a letter, 9 for a digit or * for either.");
      if ((p.format === "list" || p.format === "codes") && !p.answers?.length) add(at("answers"), p.format === "codes" ? "Paste your codes, one per line." : "Write the accepted answers, one per line.");
      if (p.answers?.length) {
        const norm = p.answers.map(normaliseAnswer);
        if (new Set(norm).size !== norm.length) add(at("answers"), "The same entry is in the list twice.");
        if (p.format === "codes") {
          if (norm.some((a) => a.length < MIN_CODE_LENGTH)) add(at("answers"), `Each code needs at least ${MIN_CODE_LENGTH} characters, so nobody can guess one.`);
          const need = ctx.testers * ctx.times;
          if (norm.length < need) add(at("answers"), `This needs ${need} codes, one per tester and time. You have ${norm.length}.`);
        }
      }
    }
  });
  if (c.proofs.filter((p) => p.type === "payment").length > 1) add("proofs", "One payment proof per step is enough: ask for a second payment as its own step.");
  if (c.proofs.filter((p) => p.type === "confirm").length > 1) add("proofs", "Your app confirms one thing per step: make the second one a step of its own.");
  if (recorded && c.claimWindowS < recorded + HANDS_ON_MARGIN_S) add("claimWindowS", "Give testers more time: the recording alone nearly fills it.");
  if (c.review === "automatic") {
    const byHand = c.proofs.find((p) => !machineCheckable(p, ctx.sampleShop));
    if (byHand) add("review", `Proba cannot check "${byHand.label}" by itself. Review it yourself, or use proofs a machine can check: a message from your app, a payment with the tester's code, or single-use codes.`);
  }
  return out;
}

// ---------- What a step's row stores ----------

/** A payment without the tester's code goes to the builder, who has this long to decide. */
const PAYMENT_REVIEW_S = 48 * HOUR;

export interface StepTerms {
  reviewer: string;
  disputeRule: string;
  timeoutS: number | null;
  minDurationS: number | null;
  maxDurationS: number | null;
  proofs: ProofConfig[] | null;
  doneRule: string | null;
  claimWindowS: number | null;
  device: StepDevice;
  daily: boolean;
}

/** Proofs, reviewer, times and appeal of a step as the builder set it up. */
export function stepTerms(s: { kind: StepKind; custom?: CustomStep; paymentCode?: boolean }, ctx: { sampleShop: boolean }): StepTerms {
  const c = s.custom;
  if (c) {
    const automatic = c.review === "automatic";
    return {
      reviewer: reviewerOf(c.review),
      // Whatever a person rejects can be appealed once.
      disputeRule: automatic ? "none" : "one_appeal_operator",
      timeoutS: automatic ? null : c.reviewWindowS,
      minDurationS: null,
      maxDurationS: null,
      proofs: c.proofs,
      doneRule: c.doneRule,
      claimWindowS: c.claimWindowS,
      device: c.device,
      daily: c.daily,
    };
  }
  const rule = STEP_RULES[s.kind];
  const builtIn: StepTerms = {
    reviewer: rule.reviewer,
    disputeRule: rule.dispute,
    timeoutS: rule.autoApproveAfterS,
    minDurationS: rule.recording?.minS ?? null,
    maxDurationS: rule.recording?.maxS ?? null,
    proofs: null,
    doneRule: null,
    claimWindowS: null,
    device: "any",
    daily: false,
  };
  if (s.kind !== "make_payment" || ctx.sampleShop) return builtIn;
  // An app with its own node: a payment proves this tester paid only when the app wrote their code into the invoice.
  const requireCode = s.paymentCode ?? true;
  const proofs: ProofConfig[] = [{ id: "p1", type: "payment", label: "Payment in the app", requireCode }];
  return requireCode ? { ...builtIn, proofs } : { ...builtIn, proofs, reviewer: reviewerOf("both"), disputeRule: "one_appeal_operator", timeoutS: PAYMENT_REVIEW_S };
}

/** A locked budget is held for 8 days at most: the campaign's days, the longest review and a day of grace must fit. */
export const MAX_HELD_DAYS = 8;
export function maxCampaignDays(reviewWindowsS: Array<number | null>): number {
  const reviewDays = Math.max(0, ...reviewWindowsS.map((s) => (s ?? 0) / 86_400));
  return Math.floor(MAX_HELD_DAYS - 1 - reviewDays);
}

// ---------- Answers ----------

/** Case and surrounding space never decide an answer. */
export function normaliseAnswer(v: string): string {
  return v.trim().replace(/\s+/g, " ").toLowerCase();
}

/** The mask is matched character by character: a builder's own regular expression could hang the server. */
export function matchesMask(mask: string, value: string): boolean {
  const m = [...mask.trim()];
  const v = [...value.trim()];
  if (m.length !== v.length) return false;
  return m.every((c, i) => {
    const x = v[i]!;
    if (c === "A") return /^[A-Za-z]$/.test(x);
    if (c === "9") return /^[0-9]$/.test(x);
    if (c === "*") return /^[A-Za-z0-9]$/.test(x);
    return c.toLowerCase() === x.toLowerCase();
  });
}

/** http(s) address with a real host name and no sign-in details inside; null when it is not one. */
export function parseLink(value: string): URL | null {
  const v = value.trim();
  if (v.length > 1000) return null;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  if (u.username || u.password || !/\.[a-z]{2,}$/i.test(u.hostname)) return null;
  return u;
}

/** Why an answer does not fit, or null. `list` and `codes` are checked only where the answers are known (the server). */
export function answerProblem(p: Pick<ProofOf<"text">, "format" | "mask" | "answers">, value: string): string | null {
  const v = value.trim();
  if (!v) return "Write your answer.";
  if (v.length > 2000) return "Keep the answer under 2,000 characters.";
  switch (p.format) {
    case "number":
      return /^[+-]?\d{1,3}([ ,]?\d{3})*(\.\d+)?$|^[+-]?\d+(\.\d+)?$/.test(v) ? null : "This answer has to be a number.";
    case "email":
      return /^[^\s]{2,200}$/.test(v) ? null : "Write one email address or account name, without spaces.";
    case "pattern":
      return !p.mask || matchesMask(p.mask, v) ? null : `This answer has to look like ${maskExample(p.mask)}.`;
    case "list":
      return !p.answers || p.answers.some((a) => normaliseAnswer(a) === normaliseAnswer(v)) ? null : "That is not the answer the builder expects.";
    case "codes":
      return !p.answers || p.answers.some((a) => normaliseAnswer(a) === normaliseAnswer(v)) ? null : "That code is not one of this campaign's codes.";
    default:
      return null;
  }
}

/** A readable sample of a mask: AAA-9999 becomes "ABC-1234". */
export function maskExample(mask: string): string {
  let letters = 0;
  let digits = 0;
  return [...mask.trim()].map((c) => (c === "A" ? "ABCDEFGHJK"[letters++ % 10]! : c === "9" ? "1234567890"[digits++ % 10]! : c === "*" ? "x" : c)).join("");
}

export function linkProblem(p: Pick<ProofOf<"link">, "host">, value: string): string | null {
  if (!value.trim()) return "Paste the link.";
  const u = parseLink(value);
  if (!u) return "Paste a full web address that starts with https://.";
  if (p.host && u.hostname !== p.host && !u.hostname.endsWith(`.${p.host}`)) return `The link has to be on ${p.host}.`;
  return null;
}

/** Proof settings as a tester or the public sees them: the accepted answers and codes stay with the builder. */
export function publicProofs(proofs: ProofConfig[]): ProofConfig[] {
  return proofs.map((p) => {
    if (p.type !== "text" || !p.answers) return p;
    const { answers: _secret, ...rest } = p;
    return rest;
  });
}

/** Why a recording of this length does not fit, or null. The browser says it before the upload, the server after it. */
export function lengthProblem(seconds: number, rule: { minS: number; maxS: number }): string | null {
  const is = `This recording is ${span(Math.round(seconds))} long.`;
  if (seconds + LENGTH_SLACK_S < rule.minS) return `${is} This step needs at least ${span(rule.minS)}.`;
  if (seconds - LENGTH_SLACK_S > rule.maxS) return `${is} This step takes at most ${span(rule.maxS)}.`;
  return null;
}

// ---------- One-time code ----------

/** The app's address with the tester's one-time code, which the app can read and put into its invoices. */
export function withClaimCode(appUrl: string, code: string): string {
  try {
    const u = new URL(appUrl);
    u.searchParams.set("proba", code);
    return u.toString();
  } catch {
    return appUrl;
  }
}

/** Whether an invoice description carries this code as a word of its own. */
export function mentionsCode(text: string, code: string): boolean {
  return text.toUpperCase().split(/[^A-Z0-9]+/).includes(code.toUpperCase());
}

// ---------- Submission ----------

/** One proof as submitted. Which field is set follows the proof's type. */
export const SubmittedProof = z.object({
  id: Id,
  uploadIds: z.array(z.string().uuid()).max(MAX_SCREENSHOTS).optional(),
  text: z.string().max(2000).optional(),
  payment: z.object({ invoice: z.string().max(10_000), preimage: z.string().trim().regex(/^(0x)?[0-9a-f]{64}$/i, "A preimage is 64 characters, digits and the letters a to f.") }).optional(),
});
export type SubmittedProof = z.infer<typeof SubmittedProof>;

/** One proof reduced to what the evidence hash covers. */
export type EvidencePart =
  | { id: string; type: "recording" | "screenshot"; sha256: string[] }
  | { id: string; type: "text" | "link"; value: string }
  | { id: string; type: "payment"; invoice: string; preimage: string }
  | ({ id: string; type: "confirm" } & ConfirmationDto);

/**
 * Evidence hash of a custom step: SHA-256 of the UTF-8 JSON {"v":1,"claim":"<claim id>","proofs":[...]} with the proofs
 * in id order and each proof's keys in the order below, no whitespace. The claim id makes it unique: two testers may
 * give the same written answer.
 */
export function customEvidenceSha256(claimId: string, parts: EvidencePart[]): Promise<string> {
  const proofs = [...parts]
    .sort((a, b) => (a.id < b.id ? -1 : 1))
    .map((p) => {
      if ("sha256" in p) return { id: p.id, type: p.type, sha256: p.sha256 };
      if (p.type === "payment") return { id: p.id, type: p.type, invoice: p.invoice, preimage: p.preimage };
      if (p.type === "confirm") return { id: p.id, type: p.type, event: p.event, at: p.at, signature: p.signature };
      return { id: p.id, type: p.type, value: p.value.trim() };
    });
  return sha256Hex(new TextEncoder().encode(JSON.stringify({ v: 1, claim: claimId, proofs })));
}

/** One line per proof, as a tester reads it. */
export function proofSummary(p: ProofConfig): string {
  switch (p.type) {
    case "recording":
      return `A screen recording of ${p.maxS < 120 ? `${p.minS} to ${p.maxS} seconds` : `${span(p.minS)} to ${span(p.maxS)}`}${p.voice ? " with your voice" : ""}`;
    case "screenshot":
      return p.max === 1 ? "A screenshot or photo" : p.min === p.max ? `${p.min} screenshots or photos` : `${p.min} to ${p.max} screenshots or photos`;
    case "text":
      return p.format === "codes" ? "A single-use code from the app" : p.format === "number" ? "A number" : p.format === "email" ? "An email or account name" : "A written answer";
    case "link":
      return p.host ? `A link on ${p.host}` : "A link";
    case "payment":
      return p.minCkb ? `Proof of a payment of ${p.minCkb} CKB or more in the app` : "Proof of a payment made in the app";
    case "confirm":
      return "Nothing to hand in: the app tells Proba";
  }
}

export function span(s: number): string {
  return s < 120 ? `${s} seconds` : s % 60 === 0 ? `${s / 60} minutes` : `${Math.floor(s / 60)} min ${s % 60} s`;
}
