/** Kysely table types for migrations/*.sql. int8 is parsed to bigint, numeric stays string. */
import type { ColumnType, Generated, Selectable } from "kysely";
import type { CampaignReportReason, ProblemKind, ProofCheck, ProofConfig, StepDevice, StepKind, TagGroup, TemplateId } from "@proba/shared";

type Timestamp = ColumnType<Date, Date | string | undefined, Date | string>;
type NullableTimestamp = ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
type Int8 = ColumnType<bigint, bigint | number | string, bigint | number | string>;
type Numeric = ColumnType<string, string | number, string | number>;
type Json<T = Record<string, unknown>> = ColumnType<T, T | string | undefined, T | string>;

export type AccountRole = "builder" | "tester" | "operator";
export type CampaignStatus = "draft" | "funding" | "live" | "closing" | "closed";
export type TrancheStatus = "requested" | "received" | "settling" | "settled" | "cancelled" | "expired" | "failed";
export type ClaimStatus = "active" | "submitted" | "released" | "expired";
export type SubmissionStatus = "pending_review" | "approved" | "rejected" | "appealed";
export type DecidedBy = "builder" | "automatic" | "timeout" | "operator" | "reproduction";
export type PayoutStatus =
  | "needs_invoice" | "ready" | "sending" | "waiting_payee" | "needs_capacity"
  | "paid" | "failed_final" | "superseded" | "frozen";
export type PayoutKindDb = "base" | "bonus" | "repro_fee" | "refund" | "probe";

export interface AccountTable {
  id: Generated<string>;
  role: AccountRole;
  display_name: string;
  country_declared: string | null;
  created_at: Generated<Date>;
}

export interface PasskeyTable {
  id: Generated<string>;
  account_id: string;
  credential_id: string;
  public_key: Buffer;
  sign_count: ColumnType<bigint, bigint | number | undefined, bigint | number>;
  transports: Generated<string[]>;
  prf_salt: Buffer;
  created_at: Generated<Date>;
  last_used_at: Date | null;
}

export interface WebauthnChallengeTable {
  id: Generated<string>;
  challenge: string;
  purpose: "register" | "login";
  data: Json;
  expires_at: Timestamp;
}

export interface SessionTable {
  token_hash: string;
  account_id: string;
  created_at: Generated<Date>;
  expires_at: Timestamp;
}

export interface FiberNodeTable {
  id: Generated<string>;
  account_id: string;
  pubkey: string;
  ckb_address: string;
  network: Generated<string>;
  custodial: Generated<boolean>;
  last_seen_online: NullableTimestamp;
  /** The wallet's page said goodbye (closed or reloaded); no payment starts to it until its next presence. */
  away_at: NullableTimestamp;
  created_at: Generated<Date>;
  retired_at: NullableTimestamp;
  active_device: string | null;
  active_device_seen: NullableTimestamp;
  recovery_requested_at: NullableTimestamp;
}

export interface ChannelBackupTable {
  id: Generated<string>;
  node_id: string;
  channel_id: string;
  ciphertext: string;
  iv: string;
  version: Generated<number>;
  created_at: Generated<Date>;
}

export interface ClosedChannelTable {
  channel_id: string;
  node_id: string;
  shannons: Int8;
  held_shannons: ColumnType<bigint, bigint | undefined, bigint>;
  held_until: NullableTimestamp;
  reason: "found" | "restore" | "forfeit";
  claim_tx_hash: ColumnType<string | null, string | null | undefined, string | null>;
  claimed_at: NullableTimestamp;
  created_at: Generated<Date>;
}

export interface SponsorshipTable {
  id: Generated<string>;
  node_id: string;
  account_id: string;
  amount_shannons: Int8;
  tx_hash: string | null;
  status: "pending" | "sent" | "committed" | "failed" | "closed";
  ip: string | null;
  error: string | null;
  created_at: Generated<Date>;
  /** 027: paid from the tester's own earnings (mainnet rules). */
  earned: Generated<boolean>;
}

export interface ChannelTable {
  id: Generated<string>;
  node_id: string;
  channel_id: string;
  state: string;
  hub_local_shannons: Int8;
  hub_remote_shannons: Int8;
  updated_at: Generated<Date>;
}

export interface CampaignTable {
  id: Generated<string>;
  slug: string;
  builder_id: string;
  template: TemplateId;
  title: string;
  app_url: string;
  app_node_pubkey: string | null;
  status: Generated<CampaignStatus>;
  ckb_usd_rate: Numeric;
  tester_cap: number;
  clock_speed: Generated<number>;
  demo: Generated<boolean>;
  policy_attested_at: NullableTimestamp;
  tranche_count: Generated<number>;
  tranche_shannons: ColumnType<bigint, bigint | number | string | undefined, bigint | number | string>;
  hold_ms: ColumnType<bigint, bigint | number | string | undefined, bigint | number | string>;
  closes_at: NullableTimestamp;
  published_at: NullableTimestamp;
  closed_at: NullableTimestamp;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
  /** 010: set when the closer commits to finalize; appeals are refused after it. */
  finalizing_at: NullableTimestamp;
  /** 027: closed by its schedule or by a pause that lasted too long, not by its builder. */
  ended_itself_at: NullableTimestamp;
  /** Set when the builder deleted it before publishing; a deleted campaign is gone from every read. */
  deleted_at: NullableTimestamp;
  /** 020: days the campaign runs, for the custom template; null means the template's own. */
  duration_days: number | null;
  /** 022: the key the app signs its confirmations with, sealed; null until the builder asks for it. */
  app_key_sealed: Buffer | null;
  app_key_made_at: NullableTimestamp;
  /** Event name to the time a signed test for it arrived. */
  app_tests: Json<Record<string, string>>;
  /** The app's last calls, newest first. */
  app_calls: Json<AppCall[]>;
  /** 023: ends by itself at closes_at. */
  auto_end: Generated<boolean>;
  paused_at: NullableTimestamp;
  pause_note: string | null;
  /** 025: on the public list while it is live and can take a tester. */
  listed: Generated<boolean>;
  hidden_at: NullableTimestamp;
  hidden_note: string | null;
  stopped_at: NullableTimestamp;
  /** 030: approved steps a new tester must have. */
  min_approved: Generated<number>;
  /** One of Proba's own practice campaigns, and which. */
  standing_key: string | null;
  /** 032: first put on the public list. */
  listed_at: Date | null;
  stopped_note: string | null;
}

/** 023: one pause of a campaign; open while ended_at is null. */
export interface CampaignPauseTable {
  id: Generated<string>;
  campaign_id: string;
  started_at: Timestamp;
  ended_at: NullableTimestamp;
}

/** 023: a tester saying the app does not work. */
export interface AppProblemTable {
  id: Generated<string>;
  campaign_id: string;
  step_def_id: string;
  tester_id: string;
  kind: ProblemKind;
  note: string;
  created_at: Generated<Date>;
  resolved_at: NullableTimestamp;
  answer: string | null;
}

/** 031: a moment the builder marked in a recording. */
export interface RecordingMarkTable {
  id: Generated<string>;
  campaign_id: string;
  submission_id: string;
  upload_id: string;
  at_s: string;
  note: string;
  created_at: Generated<Date>;
}
export type RecordingMark = Selectable<RecordingMarkTable>;

/** 032: a tester who wants to hear about new campaigns, and the filters they had chosen. */
export interface MarketWatchTable {
  account_id: string;
  filters: ColumnType<unknown, string, string>;
  created_at: Date;
}

/** 023: a browser that asked for reminders. */
export interface PushSubscriptionTable {
  id: Generated<string>;
  account_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  created_at: Generated<Date>;
  last_ok_at: NullableTimestamp;
  failures: Generated<number>;
  /** The first failure since the last success. */
  failing_since: NullableTimestamp;
}

export interface ReminderTable {
  account_id: string;
  kind: string;
  ref: string;
  sent_at: Timestamp;
}

export interface AppCall {
  at: string;
  ok: boolean;
  /** What came of it, as a word for the program and a sentence for the builder. */
  result: string;
  message: string;
  code: string | null;
  event: string | null;
}

export interface AppConfirmationTable {
  id: Generated<string>;
  campaign_id: string;
  enrollment_id: string;
  step_def_id: string;
  /** Null while the tester has not started the step yet. */
  claim_id: string | null;
  code: string;
  event: string;
  note: string | null;
  signature: string;
  signed_at: Date;
  created_at: Generated<Date>;
}

export interface StepDefTable {
  id: Generated<string>;
  campaign_id: string;
  position: number;
  kind: StepKind;
  title: string;
  instructions: string;
  builder_price_usd: Numeric;
  tester_payout_shannons: Int8;
  reviewer: string;
  dispute_rule: string;
  timeout_s: number | null;
  max_per_tester: Generated<number>;
  min_duration_s: number | null;
  max_duration_s: number | null;
  /** 020: the proofs to hand in; null for a built-in step with its built-in rules. */
  proofs: Json<ProofConfig[] | null> | null;
  done_rule: string | null;
  claim_window_s: number | null;
  device: Generated<StepDevice>;
  daily: Generated<boolean>;
}

export interface TrancheTable {
  id: Generated<string>;
  campaign_id: string;
  idx: number;
  amount_shannons: Int8;
  payment_hash: string;
  preimage_enc: Buffer;
  invoice: string | null;
  final_expiry_delta_ms: Int8;
  tlc_expiry_limit_ms: Int8;
  hold_ms: Int8;
  status: Generated<TrancheStatus>;
  tlc_expiry_at: NullableTimestamp;
  settle_deadline_at: NullableTimestamp;
  /** The builder's channel closed with this hold in it: it can still be collected, on chain. */
  channel_closed_at: NullableTimestamp;
  received_at: NullableTimestamp;
  settle_requested_at: NullableTimestamp;
  settled_at: NullableTimestamp;
  cancelled_at: NullableTimestamp;
  last_error: string | null;
  created_at: Generated<Date>;
}

export interface EnrollmentTable {
  id: Generated<string>;
  campaign_id: string;
  tester_id: string;
  status: Generated<"active" | "released" | "removed">;
  ip_country: string | null;
  /** Kept until 30 days after the campaign closed. */
  ip: string | null;
  created_at: Generated<Date>;
  /** 024: when this place was taken, or taken again. */
  active_since: Generated<Date>;
  /** 024: when it went to somebody else. */
  released_at: NullableTimestamp;
  /** 033, Google Play runs: when the tester gave their Google account, and when the builder said it is on the test's list. */
  email_at: NullableTimestamp;
  added_at: NullableTimestamp;
}

/** 033: a tester's Google account for a Play run, sealed. */
export interface TesterEmailTable {
  enrollment_id: string;
  campaign_id: string;
  sealed: Buffer;
  /** A keyed hash of the account, so one cannot fill two places. */
  lookup: string;
}

/** 024: a browser an account was used in, by the hash of its cookie. */
export interface AccountDeviceTable {
  account_id: string;
  device_hash: string;
  first_seen: Generated<Date>;
  last_seen: Generated<Date>;
}

/** 024: a tester this builder takes no new steps from. */
export interface TesterBlockTable {
  builder_id: string;
  tester_id: string;
  note: string | null;
  created_at: Generated<Date>;
}

export interface ClaimTable {
  id: Generated<string>;
  enrollment_id: string;
  step_def_id: string;
  occurrence_key: string;
  reserved_shannons: Int8;
  session_code: string;
  status: Generated<ClaimStatus>;
  expires_at: Timestamp;
  created_at: Generated<Date>;
  /** 020: wrong answers sent to a checked question. */
  wrong_answers: Generated<number>;
  /** 023: while the campaign is paused, the time this claim had left. */
  frozen_left_ms: number | null;
  /** 023: when this try began; starting an expired claim again is a new try. */
  started_at: Generated<Date>;
  /** 024: tries in a row that were not handed in, this one included. */
  starts: Generated<number>;
}

export interface EvidenceUploadTable {
  id: Generated<string>;
  claim_id: string;
  sha256: string;
  object_key: string | null;
  bytes: Int8;
  mime: string;
  duration_s: Numeric | null;
  created_at: Generated<Date>;
  deleted_at: NullableTimestamp;
  /** 013: why the file was deleted; null while it is stored (and for some deletions before 013). */
  deleted_reason: ColumnType<EvidenceDeletedReason | null, EvidenceDeletedReason | null | undefined, EvidenceDeletedReason | null>;
  /** 020: the proof of a custom step this file answers. */
  proof_id: string | null;
  /** 020: the submission that used it. */
  submission_id: string | null;
  /** 021: the copy made for browsers that cannot play the file as handed in; remux and convert are waiting for it. */
  copy_state: Generated<"none" | "remux" | "convert" | "ready" | "failed">;
  copy_mime: string | null;
  copy_tries: Generated<number>;
  width: number | null;
  height: number | null;
  look: Buffer | null;
}

/** 021: a large file arriving in parts. */
export interface UploadSessionTable {
  id: Generated<string>;
  claim_id: string;
  proof_id: string | null;
  sha256: string;
  bytes: Int8;
  received: ColumnType<bigint, bigint | number | undefined, bigint | number>;
  duration_s: Numeric | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export type EvidenceDeletedReason = "retention" | "request" | "orphan";

export interface SubmissionTable {
  id: Generated<string>;
  claim_id: string;
  campaign_id: string;
  tester_id: string;
  step_def_id: string;
  evidence_sha256: string;
  evidence_upload_id: string | null;
  duration_s: Numeric | null;
  form: Json;
  payment_proof: Json<Record<string, unknown> | null> | null;
  status: SubmissionStatus;
  decided_by: DecidedBy | null;
  reason_code: string | null;
  review_due_at: NullableTimestamp;
  decided_at: NullableTimestamp;
  created_at: Generated<Date>;
  payout_invoice: string | null;
  payout_payment_hash: string | null;
  payout_invoice_expires_at: NullableTimestamp;
  payout_amount_shannons: ColumnType<bigint | null, bigint | number | string | null | undefined, bigint | number | string | null>;
  /** 010: node the payout invoice was validated against. */
  payout_payee_pubkey: string | null;
  /** 010: private reviewer note to the tester. */
  decision_note: string | null;
  /** 020: what was handed in for each proof, and what Proba checked. */
  proofs: Json<StoredProof[] | null> | null;
  /** 023: seconds after the claim's time ran out that it was handed in. */
  late_by_s: number | null;
  /** 027: rejected, and its money and place are set aside until then in case the tester appeals. */
  appeal_until: NullableTimestamp;
}

export interface StoredProof {
  id: string;
  type: ProofConfig["type"];
  label: string;
  uploadIds?: string[];
  text?: string;
  payment?: { invoice: string; preimage: string; paymentHash: string; amountShannons: string | null; description: string | null };
  confirm?: { event: string; at: string; note: string | null };
  checks: ProofCheck[];
}

export interface StepCodeUsedTable {
  step_def_id: string;
  code: string;
  submission_id: string;
  created_at: Generated<Date>;
}

export interface EvidenceHashSeenTable {
  sha256: string;
  first_submission_id: string;
  seen_at: Generated<Date>;
}

export interface AppealTable {
  id: Generated<string>;
  submission_id: string;
  note: Generated<string>;
  route: "reproduction" | "operator";
  status: Generated<"open" | "upheld" | "overturned" | "expired_for_tester">;
  due_at: Timestamp;
  resolved_at: NullableTimestamp;
  decision_note: string | null;
  created_at: Generated<Date>;
}

export interface OperatorInviteTable {
  id: Generated<string>;
  token_sha256: string;
  created_at: Generated<Date>;
  expires_at: Timestamp;
  used_at: NullableTimestamp;
  account_id: string | null;
}

export interface PayoutTable {
  id: Generated<string>;
  campaign_id: string | null;
  submission_id: string | null;
  tranche_id: string | null;
  payee_account_id: string | null;
  payee_pubkey: string;
  kind: PayoutKindDb;
  amount_shannons: Int8;
  /** Mainnet rules: the part of this payout paid on chain as the payee's wallet deposit. */
  deposit_shannons: ColumnType<bigint, bigint | number | string | undefined, bigint | number | string>;
  deposit_sponsorship_id: string | null;
  description: string | null;
  invoice: string | null;
  invoice_expires_at: NullableTimestamp;
  invoice_final_delta_ms: ColumnType<bigint | null, bigint | number | string | null | undefined, bigint | number | string | null>;
  payment_hash: string | null;
  status: PayoutStatus;
  attempts: Generated<number>;
  last_error: string | null;
  next_attempt_at: Generated<Date>;
  preimage: string | null;
  fee_shannons: ColumnType<bigint | null, bigint | number | string | null | undefined, bigint | number | string | null>;
  approved_at: Generated<Date>;
  first_sent_at: NullableTimestamp;
  paid_at: NullableTimestamp;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface PayoutAttemptTable {
  id: Generated<string>;
  payout_id: string;
  payment_hash: string;
  started_at: Generated<Date>;
  /** lost: the hub still calls it under way, but the closing transaction of its channel left it out, so it can never arrive. */
  outcome: "success" | "failed" | "unknown" | "refused" | "lost" | null;
  error: string | null;
  finished_at: NullableTimestamp;
}

export interface LedgerEventTable {
  id: Generated<bigint>;
  campaign_id: string | null;
  seq: number;
  type: string;
  ref_id: string | null;
  data: Json;
  prev_hash: string;
  hash: string;
  created_at: Generated<Date>;
}

export interface OpsAlertTable {
  id: Generated<string>;
  kind: string;
  message: string;
  data: Json;
  resolved_at: NullableTimestamp;
  created_at: Generated<Date>;
}

export interface SystemFlagTable {
  key: string;
  value: Json<unknown>;
  updated_at: Generated<Date>;
}

export interface CustodyEntryTable {
  id: Generated<string>;
  account_id: string;
  kind: "credit" | "debit";
  amount_shannons: Int8;
  fee_shannons: ColumnType<bigint, bigint | number | string | undefined, bigint | number | string>;
  payment_hash: string;
  invoice: string;
  description: string | null;
  preimage: string | null;
  status: "open" | "settled" | "failed";
  error: string | null;
  created_at: Generated<Date>;
  settled_at: NullableTimestamp;
  /** 006: the invoice's expiry; an open credit past it is failed, and so is an open debit the node never heard of. */
  expires_at: NullableTimestamp;
}

/** 006: the payment hash of each make_payment proof, owned by the first submission that recorded it. */
export interface PaymentProofSeenTable {
  payment_hash: string;
  submission_id: string;
  created_at: Generated<Date>;
}

/** 025: a tag in use. merged_into: every use of it is that tag. */
export interface TagTable {
  slug: string;
  label: string;
  category: TagGroup | null;
  merged_into: string | null;
  removed_at: NullableTimestamp;
  created_by: string | null;
  created_at: Generated<Date>;
}

export interface CampaignTagTable {
  campaign_id: string;
  slug: string;
  position: number;
}

/** 025: somebody says a campaign is wrong; one open report per account or visitor. */
export interface CampaignReportTable {
  id: Generated<string>;
  campaign_id: string;
  reporter_id: string | null;
  reporter_key: string;
  reason: CampaignReportReason;
  note: string | null;
  created_at: Timestamp;
  resolved_at: NullableTimestamp;
  resolution: "hidden" | "stopped" | "dismissed" | null;
}

export interface DB {
  account: AccountTable;
  passkey: PasskeyTable;
  webauthn_challenge: WebauthnChallengeTable;
  session: SessionTable;
  fiber_node: FiberNodeTable;
  sponsorship: SponsorshipTable;
  channel_backup: ChannelBackupTable;
  closed_channel: ClosedChannelTable;
  channel: ChannelTable;
  campaign: CampaignTable;
  step_def: StepDefTable;
  tranche: TrancheTable;
  enrollment: EnrollmentTable;
  tester_email: TesterEmailTable;
  claim: ClaimTable;
  evidence_upload: EvidenceUploadTable;
  upload_session: UploadSessionTable;
  app_confirmation: AppConfirmationTable;
  submission: SubmissionTable;
  evidence_hash_seen: EvidenceHashSeenTable;
  step_code_used: StepCodeUsedTable;
  appeal: AppealTable;
  operator_invite: OperatorInviteTable;
  payout: PayoutTable;
  payout_attempt: PayoutAttemptTable;
  ledger_event: LedgerEventTable;
  ops_alert: OpsAlertTable;
  system_flag: SystemFlagTable;
  custody_entry: CustodyEntryTable;
  payment_proof_seen: PaymentProofSeenTable;
  campaign_pause: CampaignPauseTable;
  app_problem: AppProblemTable;
  recording_mark: RecordingMarkTable;
  market_watch: MarketWatchTable;
  push_subscription: PushSubscriptionTable;
  reminder: ReminderTable;
  account_device: AccountDeviceTable;
  tester_block: TesterBlockTable;
  tag: TagTable;
  campaign_tag: CampaignTagTable;
  campaign_report: CampaignReportTable;
}

export type Payout = Selectable<PayoutTable>;
export type Tranche = Selectable<TrancheTable>;
export type Campaign = Selectable<CampaignTable>;
export type StepDef = Selectable<StepDefTable>;
export type Submission = Selectable<SubmissionTable>;
export type Claim = Selectable<ClaimTable>;
export type EvidenceUpload = Selectable<EvidenceUploadTable>;
export type UploadSession = Selectable<UploadSessionTable>;
export type AppConfirmation = Selectable<AppConfirmationTable>;
export type Account = Selectable<AccountTable>;
export type FiberNode = Selectable<FiberNodeTable>;
export type Enrollment = Selectable<EnrollmentTable>;
export type Appeal = Selectable<AppealTable>;
export type PushSubscriptionRow = Selectable<PushSubscriptionTable>;
