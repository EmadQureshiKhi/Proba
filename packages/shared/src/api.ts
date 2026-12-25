/**
 * Proba HTTP API contract, shared by the server (which validates requests with these schemas) and the web app.
 * Amounts cross the wire as decimal strings of shannons; times as ISO strings.
 * Every error response is { error: { code, message, details? } } with a stable `code`.
 */
import { z } from "zod";
import { STEP_KINDS, REJECT_REASON_CODES } from "./steps.js";
import { CustomStep, MAX_RECORDING_BYTES, SubmittedProof, type ProofConfig, type StepDevice } from "./custom.js";
import type { ConfirmationDto } from "./app-confirm.js";
import { TEMPLATE_IDS } from "./templates.js";
import type { Network } from "./network.js";
import { MinApproved, type PlaceDto } from "./limits.js";
import type { TagDto } from "./tags.js";

// ---------- Auth (passkeys) ----------
export const RegisterOptionsBody = z.object({
  displayName: z.string().trim().min(1).max(60),
  role: z.enum(["builder", "tester"]),
  country: z.string().length(2).toUpperCase().optional(),
  /** A one-time operator invite token: the new account becomes an operator. */
  invite: z.string().regex(/^[A-Za-z0-9_-]{32,64}$/).optional(),
});
export type RegisterOptionsBody = z.infer<typeof RegisterOptionsBody>;
/** Response: { options: PublicKeyCredentialCreationOptionsJSON, prfSalt: base64url } */
export const RegisterVerifyBody = z.object({ response: z.record(z.string(), z.unknown()) });
/** Response: { options: PublicKeyCredentialRequestOptionsJSON, prfSalt: base64url } */
/** `unlock`: ask only for the signed-in account's own passkeys, so its wallet never opens with another account's. */
export const LoginOptionsBody = z.object({ unlock: z.boolean().optional() });
export const LoginVerifyBody = z.object({ response: z.record(z.string(), z.unknown()) });

export interface MeDto {
  account: { id: string; role: "builder" | "tester" | "operator"; displayName: string; country: string | null };
  node: { pubkey: string; ckbAddress: string; custodial: boolean } | null;
}

// ---------- Wallet ----------
export interface ChannelDto {
  online: boolean;
  channels: Array<{ channelId: string; state: string; receivableShannons: string; spendableShannons: string; pendingTlcs: number }>;
  /** The last channel closed because this browser lost its data (past 30 days), and the wallet's side left in it. */
  abandoned?: { since: string; strandedShannons: string } | null;
  /** Closed channels whose balance the wallet collects on chain. */
  restoring?: { since: string; channels: ClosedChannelDto[] } | null;
  /** The last cash-out in the past 30 days: the channel balance sent, reserve included, and the address. */
  cashOut?: { at: string; to: string; shannons: string } | null;
}
export interface ClosedChannelDto {
  channelId: string;
  /** The wallet's side, reserve included; what really came back once it is claimed. */
  shannons: string;
  /** Also this wallet's, but locked in payments when it closed (a builder's tranches): what is not spent comes back too. */
  heldShannons: string;
  /** When the last payment that was under way ends. Fiber keeps the balance until then; null when there was none. */
  heldUntil: string | null;
  closeTxHash: string | null;
  claimTxHash: string | null;
}
export interface PayoutDto {
  id: string;
  kind: "base" | "bonus" | "repro_fee" | "refund" | "probe";
  status: "needs_invoice" | "ready" | "sending" | "waiting_payee" | "needs_capacity" | "paid" | "failed_final" | "superseded" | "frozen";
  amountShannons: string;
  paymentHash: string | null;
  preimage: string | null;
  description: string | null;
  campaignId: string | null;
  submissionId: string | null;
  approvedAt: string;
  firstSentAt: string | null;
  paidAt: string | null;
  attempts: number;
  lastError: string | null;
  /** It was on its way when the payee's channel closed: the hub takes it back after Fiber's delay and pays it again. */
  onClosedChannel?: boolean;
  feeShannons: string | null;
  /** Mainnet rules: the part paid on chain as the payee's wallet deposit (the rest goes over Fiber). */
  depositShannons?: string;
  depositTxHash?: string | null;
  /** The paying campaign's frozen CKB/USD rate, so the receipt shows the dollars the step was priced at. */
  ckbUsdRate?: number | null;
}
/** GET /api/me/invoice-requests: payouts waiting for this account's node to issue an invoice. */
export interface InvoiceRequestDto {
  payoutId: string;
  amountShannons: string;
  /** Exact description the invoice must carry. */
  description: string;
  kind: PayoutDto["kind"];
}
export const AttachInvoiceBody = z.object({ invoice: z.string().min(10) });

// ---------- Campaigns (builder) ----------
export const StepInput = z.object({
  kind: z.enum(STEP_KINDS),
  title: z.string().trim().min(1).max(80),
  instructions: z.string().trim().min(1).max(2000),
  priceUsd: z.number().min(0.01).max(100),
  maxPerTester: z.number().int().min(1).max(60),
  /** Only and always with kind "custom". */
  custom: CustomStep.optional(),
  /**
   * make_payment for an app with its own node: true when the app writes the tester's one-time code into its invoices, so
   * the payment verifies itself; false sends each payment to the builder's review.
   */
  paymentCode: z.boolean().optional(),
});
export type StepInput = z.infer<typeof StepInput>;

export const CreateCampaignBody = z.object({
  template: z.enum(TEMPLATE_IDS),
  title: z.string().trim().min(3).max(100),
  appUrl: z.string().url().max(500),
  /** Fiber node of the app under test, required for make_payment steps. */
  appNodePubkey: z.string().regex(/^(0x)?(02|03)[0-9a-f]{64}$/).optional(),
  testers: z.number().int().min(1).max(500),
  /** Omit to use the template's default steps. */
  steps: z.array(StepInput).min(1, "Add at least one step.").max(12, "A campaign has at most 12 steps.").optional(),
  /** Labelled demo clock: timeouts run fast. */
  demoClock: z.boolean().default(false),
  /** How many days the campaign runs. Only for the custom template; the others have their own. */
  durationDays: z.number().int().min(1).max(14).optional(),
  /** On the public list while it is live and has a place free; otherwise only its link leads to it. */
  listed: z.boolean().optional(),
  /** What testers search for, as the builder wrote it. At most MAX_TAGS different ones. */
  tags: z.array(z.string().max(60)).max(20).optional(),
  /** Only testers with this many approved steps can join. 0: everybody. */
  minApproved: MinApproved.optional(),
});
export type CreateCampaignBody = z.infer<typeof CreateCampaignBody>;
export const UpdateCampaignBody = CreateCampaignBody.partial().omit({ template: true });

export const RequestTranchesBody = z.object({ count: z.number().int().min(1).max(10).default(3) });
export const PublishCampaignBody = z.object({
  /** Builder attests no step rewards a rating, review or public install. */
  policyAttested: z.literal(true),
});

export interface StepDto {
  id: string;
  position: number;
  kind: (typeof STEP_KINDS)[number];
  title: string;
  instructions: string;
  priceUsd: number;
  payoutShannons: string;
  maxPerTester: number;
  reviewer: string;
  disputeRule: string;
  timeoutS: number | null;
  minDurationS: number | null;
  maxDurationS: number | null;
  /** The proofs to hand in, for custom steps and payments to an app's own node; null for every other built-in step. */
  proofs?: ProofConfig[] | null;
  /** Custom steps: what counts as done, in the builder's words. */
  doneRule?: string | null;
  /** How long a claim stays reserved, in campaign time; null means the standard 2 hours. */
  claimWindowS?: number | null;
  device?: StepDevice;
  /** Custom steps done once a day. */
  daily?: boolean;
}

export interface TrancheDto {
  id: string;
  idx: number;
  amountShannons: string;
  /** settling: the hub settled it but the builder's wallet has not yet completed the transfer (offline). */
  status: "requested" | "received" | "settling" | "settled" | "cancelled" | "expired" | "failed";
  invoice: string | null;
  paymentHash: string;
  tlcExpiryAt: string | null;
  settleDeadlineAt: string | null;
  /** The builder's channel closed with this hold in it. Testers are paid from it all the same; the rest comes back on chain. */
  channelClosed?: boolean;
  /** Exact parameters the builder's browser node must pass to send_payment for this tranche. */
  sendParams: { invoice: string; tlc_expiry_limit: string } | null;
}

export interface BudgetDto {
  /** Locked in Received holds (not sent to anyone yet). */
  lockedShannons: string;
  /** Settled to the hub to cover payouts already made. */
  settledShannons: string;
  /** Paid to testers. */
  paidShannons: string;
  /** Reserved for claimed steps and submissions awaiting review. */
  reservedShannons: string;
  /** Returned to the builder: cancelled holds plus refunds paid. */
  returnedShannons: string;
  /** The builder's refund of the unused remainder, queued after close and not paid yet. */
  refundingShannons: string;
  /** Free to reserve for new claims. */
  availableShannons: string;
}

export interface CampaignDto {
  id: string;
  slug: string;
  template: (typeof TEMPLATE_IDS)[number];
  title: string;
  appUrl: string;
  appNodePubkey: string | null;
  status: "draft" | "funding" | "live" | "closing" | "closed";
  ckbUsdRate: number;
  testerCap: number;
  clockSpeed: number;
  demo: boolean;
  /** The app under test is Proba's own labelled sample merchant. */
  sampleMerchant?: boolean;
  /** One of Proba's own practice campaigns. */
  practice?: boolean;
  /** Campaign days from publishing to its planned end. */
  durationDays?: number;
  /** When it ends by itself. Null when only its builder ends it: demo clock, or published before this rule. */
  closesAt?: string | null;
  /** Set while the builder has it paused: nobody joins or starts a step, and running steps keep their time. */
  pause?: { since: string; note: string | null; endsAt: string } | null;
  tags?: TagDto[];
  /** Approved steps a new tester must have. 0 or absent: everybody can join. */
  minApproved?: number;
  /** Proba closed it, and why. Work handed in is still decided and paid. */
  stopped?: { at: string; note: string } | null;
  steps: StepDto[];
  createdAt: string;
  publishedAt: string | null;
  closedAt: string | null;
}

export interface BuilderCampaignDto extends CampaignDto {
  tranches: TrancheDto[];
  budget: BudgetDto;
  /** idle: testers who handed in nothing for a day; their places are free for others. */
  counts: { testers: number; idle?: number; pendingReview: number; approved: number; rejected: number; paid: number };
  /** The last rejection a tester can still appeal; its money stays set aside, and a closing campaign waits for it. */
  appealsUntil?: string | null;
  /** Events the app has sent no test for yet; a campaign with one cannot be published. */
  untestedEvents?: string[];
  /** Testers saying the app does not work, not answered yet. */
  openProblems?: number;
  /** On the public list while it can take a tester; false: only its link leads to it. */
  listed?: boolean;
  /** An operator took it off the public list, and why. Its link still works. */
  hidden?: { at: string; note: string } | null;
}

export interface SubmissionDto {
  id: string;
  campaignId: string;
  campaignTitle?: string;
  stepId: string;
  stepKind: StepDto["kind"];
  stepTitle: string;
  occurrenceKey: string;
  testerId: string;
  testerName: string;
  status: "pending_review" | "approved" | "rejected" | "appealed";
  decidedBy: "builder" | "automatic" | "timeout" | "operator" | "reproduction" | null;
  reasonCode: (typeof REJECT_REASON_CODES)[number] | null;
  /** What the builder wrote to the tester with a rejection. Never public. */
  decisionNote?: string | null;
  evidenceSha256: string;
  /** Null when the step has no recording or the recording was deleted (see evidenceDeleted). */
  evidenceUrl: string | null;
  /** The recording of a built-in step, by which its marked moments are kept. */
  evidenceUploadId?: string | null;
  /** Set once the recording file is deleted; the hash stays on the report and ledger. Reason null: not recorded. */
  evidenceDeleted: { at: string; reason: "request" | "retention" | "orphan" | null } | null;
  /** The file is there, but a copy every browser can play is still being made. */
  evidencePreparing?: boolean;
  durationS: number | null;
  form: Record<string, unknown>;
  sessionCode: string;
  /** Handed in this many seconds after the time ran out: the builder decides, whatever the step's own rule. */
  lateByS?: number | null;
  reviewDueAt: string | null;
  createdAt: string;
  decidedAt: string | null;
  payout: PayoutDto | null;
  /** decisionNote: the operator's note to the tester when deciding an operator-route appeal. */
  appeal: { status: string; dueAt: string; route: string; note: string; decisionNote?: string | null } | null;
  /** Rejected: its money and place are set aside for an appeal until then. */
  appealUntil?: string | null;
  /** Rejected, and an appeal can still be opened: never for evidence seen before, nor once the campaign is closed. */
  canAppeal?: boolean;
  /** Custom steps, and payments to an app's own node: what was handed in and what Proba checked. */
  proofs?: SubmittedProofDto[] | null;
  /** Custom steps: what the builder said counts as done. */
  doneRule?: string | null;
  /** This step's own reviewer, appeal rule and review time, which can differ from its kind's. */
  rules: { reviewer: string; disputeRule: string; timeoutS: number | null };
}

export interface ProofCheck {
  ok: boolean;
  note: string;
}
export interface ProofFileDto {
  uploadId: string;
  /** Null once deleted. */
  url: string | null;
  /** What `url` serves: the copy made for browsers where there is one. `url?original=1` is the file as handed in. */
  mime: string;
  sha256: string;
  durationS: number | null;
  /** Pictures: their size, so the page does not jump while they load. */
  width?: number | null;
  height?: number | null;
  /** A copy every browser can play is still being made. */
  preparing?: boolean;
  deleted: { at: string; reason: "request" | "retention" | "orphan" | null } | null;
}
export interface SubmittedProofDto {
  id: string;
  type: ProofConfig["type"];
  label: string;
  files?: ProofFileDto[];
  /** Written answers and links, exactly as typed. A link was never opened by Proba. */
  text?: string;
  payment?: { invoice: string; preimage: string; paymentHash: string; amountShannons: string | null; description: string | null };
  /** What the app told Proba, and when it signed it. */
  confirm?: { event: string; at: string; note: string | null };
  /** What Proba could check by itself, in plain words. */
  checks: ProofCheck[];
}

export const RejectBody = z.object({ reason: z.enum(REJECT_REASON_CODES as [string, ...string[]]), note: z.string().max(500).optional() });
export const AppealBody = z.object({ note: z.string().trim().min(3).max(1000) });

// ---------- Tester ----------
/** GET /api/c/:slug - public campaign card. */
export interface PublicCampaignDto extends CampaignDto {
  builderName: string;
  /** Places somebody can take now, the ones nobody used for a day included. */
  slotsLeft: number;
  fundedUsd: number;
  enrolled: boolean;
  /** The viewer's place, once they have joined or were blocked. */
  place?: PlaceDto | null;
  /** The viewer's approved steps, where the campaign asks for some. Null when no tester is signed in. */
  viewerApproved?: number | null;
}

export const CreateClaimBody = z.object({
  stepId: z.string().uuid(),
  occurrenceKey: z.string().max(40).optional(),
  /** What the tester is on, for steps meant for phones or computers only. */
  device: z.enum(["phone", "desktop"]).optional(),
});
export interface ClaimDto {
  id: string;
  stepId: string;
  occurrenceKey: string;
  sessionCode: string;
  status: "active" | "submitted" | "released" | "expired";
  /** When this try began: starting an expired step again is a new try of the same claim, without its files. */
  startedAt: string;
  reservedShannons: string;
  expiresAt: string;
  /** Wrong answers sent to a checked question, out of MAX_WRONG_ANSWERS. */
  wrongAnswers?: number;
  /** While the campaign is paused: the seconds this step will have left when it goes on. */
  frozenLeftS?: number | null;
  /** The app's word that this step is done, for steps that ask for it. */
  confirmation?: ConfirmationDto | null;
}

/** POST /api/claims/:id/evidence - raw body upload; headers: content-type, x-proba-duration-s. */
export interface EvidenceUploadDto {
  uploadId: string;
  /** Hash of the file as stored: a recording exactly as sent, a picture without its location and camera details. */
  sha256: string;
  bytes: number;
  /** As the server measured it. */
  durationS: number | null;
}

/**
 * A large file sent in parts, so a dropped connection costs one part. POST /api/claims/:id/uploads starts one, or finds
 * the unfinished one for the same file; PUT .../uploads/:uploadId?offset=N adds a part; POST .../finish checks the whole.
 */
export const StartUploadBody = z.object({
  bytes: z.number().int().min(1).max(MAX_RECORDING_BYTES, `Recordings are limited to ${MAX_RECORDING_BYTES / 1024 / 1024} MB.`),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  proof: z.string().max(4).optional(),
  durationS: z.number().min(0).max(3600).optional(),
});
export interface UploadPartsDto {
  uploadId: string;
  /** Bytes the server has. The next part starts here. */
  received: number;
  partBytes: number;
}
export const UPLOAD_PART_BYTES = 4 * 1024 * 1024;

export const BugForm = z.object({
  title: z.string().trim().min(3).max(120),
  steps: z.string().trim().min(3).max(3000),
  expected: z.string().trim().min(1).max(1000),
  actual: z.string().trim().min(1).max(1000),
  device: z.string().trim().min(1).max(200),
  severity: z.enum(["low", "medium", "high", "critical"]).default("medium"),
});

export const SubmitClaimBody = z.object({
  uploadId: z.string().uuid().optional(),
  /** Hex SHA-256 of the evidence (recording, or canonical JSON of payment proof / attestation). */
  evidenceSha256: z.string().regex(/^[0-9a-f]{64}$/),
  durationS: z.number().min(0).max(3600).optional(),
  form: z.record(z.string(), z.unknown()).default({}),
  /** Invoice the tester's node issued for this step's payout, description bound to the evidence hash. */
  payoutInvoice: z.string().min(10),
  /**
   * make_payment steps: the app invoice paid and the preimage learned. Any encoding of the preimage (0x or not,
   * either case) is accepted; the server and the evidence hash use the normalised proof (normalisePaymentProof).
   */
  paymentProof: z.object({ invoice: z.string(), preimage: z.string().trim().regex(/^(0x)?[0-9a-f]{64}$/i) }).optional(),
  /** daily_open steps (simulated): the attestation token returned by /attest. */
  attestation: z.string().max(4000).optional(),
  /** custom steps: one entry per proof the step asks for. evidenceSha256 is customEvidenceSha256 of them. */
  proofs: z.array(SubmittedProof).max(3).optional(),
});
export type SubmitClaimBody = z.infer<typeof SubmitClaimBody>;

export interface TaskFeedDto {
  campaigns: Array<{
    campaign: PublicCampaignDto;
    steps: Array<{
      step: StepDto;
      completed: number;
      remaining: number;
      activeClaim: ClaimDto | null;
      /** Why the step cannot be started now, if it cannot. */
      blocked: null | "campaign_full" | "not_live" | "budget" | "done" | "wait_next_day" | "ended" | "no_target" | "no_tries" | "paused" | "blocked" | "too_many_open" | "try_later" | "email" | "not_added" | "earlier" | "earlier_rejected";
      nextOccurrenceKey: string | null;
    }>;
  }>;
}

// ---------- Reports ----------
export interface ReportRowDto {
  submissionId: string;
  stepTitle: string;
  stepKind: string;
  tester: string;
  countryDeclared: string | null;
  countryByIp: string | null;
  status: string;
  reason: string | null;
  /** How an appeal on this submission ended: open, upheld (rejection stands), overturned, or expired_for_tester (undecided in time, so paid). */
  appealOutcome: string | null;
  /** The reason of the rejection that was appealed, kept even when the appeal overturned it. */
  appealedReason: string | null;
  evidenceSha256: string;
  paymentHash: string | null;
  preimage: string | null;
  amountShannons: string | null;
  submittedAt: string;
  decidedAt: string | null;
  paidAt: string | null;
}
export interface ReportDto {
  campaign: CampaignDto & { builderName: string };
  metrics: {
    submitted: number;
    approved: number;
    rejected: number;
    paid: number;
    rejectionsByReason: Record<string, number>;
    medianApprovalToPaySeconds: number | null;
    costPerVerifiedStepUsd: number | null;
    testersByCountry: Record<string, number>;
    trancheSummary: { locked: string; settled: string; returned: string };
    /** Testers who handed in steps from a browser the builder signed in from too. */
    ownBrowserTesters?: number;
  };
  rows: ReportRowDto[];
  ledgerHead: { seq: number; hash: string } | null;
  generatedAt: string;
}

// ---------- Ops ----------
export interface OpsOverviewDto {
  hub: { pubkey: string; peers: number; channels: number; localShannons: string; remoteShannons: string };
  outbox: Record<string, number>;
  alerts: Array<{ id: string; kind: string; message: string; createdAt: string }>;
  tranches: Record<string, number>;
  sponsorPool: { available: number } | null;
  /** The hub's on-chain funds for new channels and how many more it can open; null where not watched. */
  hubFunds: { shannons: string; channelsLeft: number } | null;
  /** The disk that holds testers' files. */
  storage: { freeBytes: number; totalBytes: number; filesBytes: number; files: number; acceptsUploads: boolean } | null;
  /** Operator-route appeals waiting for a decision. */
  openAppeals: number;
  /** Campaigns with a report nobody looked at, and hidden ones their builder changed since. */
  openReports: number;
  /** Browsers of operators that take notifications: with none, an alert is only seen on this page. */
  alertBrowsers: number;
  /** The last look at the public site from outside; null before the first one. */
  siteCheck: SiteCheckDto | null;
  /** The public CKB node the hub works with; null where the hub asks one directly. */
  chain: { node: string | null; ok: boolean } | null;
}

export interface SiteCheckDto {
  at: string;
  checks: Array<{ name: string; ok: boolean; detail: string }>;
}

// ---------- Public stats ----------
/** GET /api/stats: live counters for the landing page, across every campaign on this deployment. */
export interface StatsDto {
  /** Testers with at least one paid step payout. */
  testersPaid: number;
  /** Submissions approved (by the builder, automatically, on timeout or on appeal). */
  stepsApproved: number;
  /** Median seconds from approval to paid over paid step payouts; null before the first one. */
  medianPayoutSeconds: number | null;
  /** Distinct countries among testers with an approved submission: declared, else seen when they joined. */
  countries: number;
  network: Network;
  /** The latest paid steps of published campaigns, newest first (no tester names). */
  recent: StatsPayoutDto[];
  /** Every builder budget held as tranches: locked now, settled to testers, and returned to builders. */
  budget: { lockedShannons: string; settledShannons: string; returnedShannons: string };
}

export interface StatsPayoutDto {
  paidAt: string;
  stepTitle: string;
  /** Null while the campaign runs and only its link leads to it. */
  campaignTitle: string | null;
  /** The campaign's public report, /r/<slug>; null like the title. */
  reportSlug: string | null;
  amountShannons: string;
  /** Approval to paid. */
  seconds: number;
  paymentHash: string | null;
  /** Paid on chain as the tester's first wallet deposit (mainnet), not over Fiber. */
  viaDeposit: boolean;
}
