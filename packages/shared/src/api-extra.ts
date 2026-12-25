/**
 * Additions to the API contract in api.ts: DTOs the campaign, tester, review and ops routes return
 * beyond the base contract, and the exact evidence-hash formulas the server checks, so the web app
 * computes the same bytes.
 */
import { z } from "zod";
import type { ClaimDto, PublicCampaignDto, StepDto, SubmissionDto, TaskFeedDto } from "./api.js";
import { payoutDescription, sha256Hex } from "./invoice.js";
import type { OwnProblemDto } from "./running.js";
import type { LostPlaceDto } from "./limits.js";
import type { PlayPlaceDto } from "./play.js";

// ---------- Evidence hashes ----------

const utf8 = (s: string) => new TextEncoder().encode(s);

/**
 * The canonical form of a make_payment proof: the invoice trimmed, the preimage lower-case hex with a 0x prefix.
 * Every encoding of one proof normalises to the same value, so it hashes to one evidence hash.
 */
export function normalisePaymentProof(proof: { invoice: string; preimage: string }): { invoice: string; preimage: string } {
  return { invoice: proof.invoice.trim(), preimage: `0x${proof.preimage.trim().replace(/^0x/i, "").toLowerCase()}` };
}

/**
 * Evidence hash of a make_payment step: SHA-256 of the UTF-8 JSON `{"invoice":"<invoice>","preimage":"<0x...>"}`
 * of the normalised proof (normalisePaymentProof), with exactly those two keys in that order and no whitespace.
 */
export function paymentProofEvidenceSha256(proof: { invoice: string; preimage: string }): Promise<string> {
  const p = normalisePaymentProof(proof);
  return sha256Hex(utf8(JSON.stringify({ invoice: p.invoice, preimage: p.preimage })));
}

/** Evidence hash of a daily_open step: SHA-256 of the UTF-8 attestation token string from /attest. */
export function attestationEvidenceSha256(token: string): Promise<string> {
  return sha256Hex(utf8(token));
}

/**
 * Evidence hash bound into a Play pass completion bonus: SHA-256 of the UTF-8 string of the approved
 * daily evidence hashes in day order (d1 first), joined with ",".
 */
export function dailyBonusEvidenceSha256(dayHashes: string[]): Promise<string> {
  return sha256Hex(utf8(dayHashes.join(",")));
}

/** Description a step payout invoice must carry. refId is the CLAIM id, known to the client before it submits. */
export function stepPayoutDescription(campaignId: string, claimId: string, evidenceSha256: string): string {
  return payoutDescription({ kind: "base", campaignId, refId: claimId, evidenceSha256 });
}

// ---------- Bodies ----------

/** reproduction steps: the form submitted with the recording. */
export const ReproductionForm = z.object({
  reproduced: z.boolean(),
  notes: z.string().trim().max(2000).default(""),
});
export type ReproductionForm = z.infer<typeof ReproductionForm>;

/** first_run and think_aloud steps: an optional note for the builder. */
export const RecordingForm = z.object({ note: z.string().trim().max(1000).optional() });

/** POST /api/ops/appeals/:id/decide */
export const DecideAppealBody = z.object({
  decision: z.enum(["uphold", "overturn"]),
  note: z.string().trim().max(500).optional(),
});
export type DecideAppealBody = z.infer<typeof DecideAppealBody>;

// ---------- Responses ----------

/** A submission as its builder, its tester or an operator sees it. */
export interface SubmissionDetailDto extends SubmissionDto {
  decisionNote: string | null;
  /** reproduction submissions: the bug submission reproduced. */
  reproducesSubmissionId: string | null;
}

/** A bug another tester may reproduce. Text only: the reporter's recording stays private. */
export interface ReproductionTargetDto {
  submissionId: string;
  title: string;
  steps: string;
  expected: string;
  actual: string;
  device: string;
  /** True when this reproduction decides an appeal. */
  decidesAppeal: boolean;
}

type FeedStep = TaskFeedDto["campaigns"][number]["steps"][number];
/** "no_target": no bug is open for reproduction right now. "no_tries": every try at a checked answer is used up. */
export type TaskBlockedReason = NonNullable<FeedStep["blocked"]> | "no_target";

export interface TaskFeedStepDto {
  step: StepDto;
  /** Approved occurrences. */
  completed: number;
  /** Occurrences this tester may still claim. */
  remaining: number;
  activeClaim: ClaimDto | null;
  blocked: TaskBlockedReason | null;
  nextOccurrenceKey: string | null;
  /** With "try_later": when the step can be started again. */
  availableAt?: string | null;
  /** How often it can still be started without handing it in, before a day's wait. */
  startsLeft?: number;
  /** reproduction steps only: bugs open for reproduction. */
  targets: ReproductionTargetDto[] | null;
  /** The last try, whose time ran out: finished work can still be handed in for the builder to look at. */
  /** until is null once the campaign is ending: it counts only while something else is still open there. */
  late: { claim: ClaimDto; until: string | null } | null;
  /** What this tester told the builder about the app, on this step. */
  problem: OwnProblemDto | null;
}

/** GET /api/me/tasks */
export interface TaskFeedDetailDto {
  campaigns: Array<{ campaign: PublicCampaignDto; steps: TaskFeedStepDto[]; /** A Google Play run: where this tester stands. */ play?: PlayPlaceDto | null }>;
  /** Places that went to somebody else in the past week. */
  lost?: LostPlaceDto[];
}

/** POST /api/campaigns/:id/enroll */
export interface EnrollmentDto {
  id: string;
  campaignId: string;
  status: "active" | "released" | "removed";
  createdAt: string;
}

/** POST /api/claims/:id/attest - SIMULATED Play Integrity attestation for a daily_open claim. */
export interface AttestationDto {
  token: string;
  /** SHA-256 of the token: the evidence hash to submit and bind into the payout invoice. */
  evidenceSha256: string;
  day: number;
  simulated: true;
}

/** POST /api/claims/:id/payment-invoice - the app invoice a make_payment claim pays. */
export interface PaymentInvoiceDto {
  invoice: string;
  amountShannons: string;
  /** The app node is Proba's own labelled sample merchant. */
  sampleMerchant?: boolean;
}

/** POST /api/claims/:id/payment-check: is this the right invoice (and preimage), asked before submitting. */
export const PaymentCheckBody = z.object({ invoice: z.string().trim().min(1).max(10_000), preimage: z.string().trim().max(100).optional() });
export interface PaymentCheckDto {
  amountShannons: string | null;
  paymentHash: string;
  expiresAt: string | null;
  /** The invoice can no longer be paid. A payment made before then still counts. */
  expired: boolean;
  /** A preimage was sent and it matches: the payment is proven. */
  paid: boolean;
}

/** GET /api/app-nodes/:pubkey: what a payment step can do with this node, for the campaign editor. */
export interface AppNodeDto {
  pubkey: string;
  /** Proba's own sample shop: the invoice arrives in the step by itself. */
  sampleMerchant: boolean;
  /** Announced on this network's public graph; null when the hub could not say. */
  announced: boolean | null;
  name: string | null;
  publicChannels: number;
  /** The hub has a ready channel with it, so testers can reach it whatever the graph says. */
  hubChannel: boolean;
}

/** GET /api/ops/evidence?sha256= - one stored or deleted recording with this hash (duplicates share a hash). */
export interface OpsEvidenceDto {
  uploadId: string;
  sha256: string;
  /** A screenshot or photo rather than a recording. */
  picture: boolean;
  campaignId: string;
  campaignTitle: string;
  stepTitle: string;
  stepKind: StepDto["kind"];
  /** The pseudonym the campaign's public report shows, e.g. "Tester 3f9a". */
  tester: string;
  uploadedAt: string;
  /** Null when the upload was never submitted. */
  submissionId: string | null;
  submittedAt: string | null;
  submissionStatus: SubmissionDto["status"] | null;
  /** True while a reviewer still needs the recording (in review or under an open appeal). */
  underReview: boolean;
  deletedAt: string | null;
  deletedReason: "request" | "retention" | "orphan" | null;
}

/** DELETE /api/me/submissions/:id/recording */
export interface DeleteRecordingDto {
  deleted: boolean;
  submission: SubmissionDetailDto;
}

/** GET /api/ops/appeals */
export interface OpsAppealDto {
  id: string;
  status: "open" | "upheld" | "overturned" | "expired_for_tester";
  route: "reproduction" | "operator";
  note: string;
  /** The operator's note to the tester, set when deciding. */
  decisionNote: string | null;
  dueAt: string;
  createdAt: string;
  resolvedAt: string | null;
  campaignId: string;
  campaignTitle: string;
  submission: SubmissionDetailDto;
}
