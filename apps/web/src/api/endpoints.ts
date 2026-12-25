/**
 * One typed function per Proba API endpoint. Screens import these, never raw paths.
 * Shapes come from @proba/shared (the contract the server validates against).
 */
import type {
  ApproveManyDto,
  AppKeyDto,
  AppLinkDto,
  AppProblemDto,
  AttestationDto,
  BuilderCampaignDto,
  CampaignTesterDto,
  MarketDto,
  MarketFilters,
  MarketWatchDto,
  OperatorCampaignBody,
  OperatorTagBody,
  OpsCampaignsDto,
  FindingsDto,
  MarkBody,
  MarkDto,
  OpsTagDto,
  ReportCampaignBody,
  DeleteRecordingDto,
  EnrollmentDto,
  TaskFeedDetailDto,
  ChannelDto,
  ClaimDto,
  CreateCampaignBody,
  InvoiceRequestDto,
  MeDto,
  AppNodeDto,
  OpsAppealDto,
  PaymentCheckDto,
  OpsEvidenceDto,
  OpsOverviewDto,
  PayoutDto,
  PlayRunDto,
  PublicCampaignDto,
  PushKeyDto,
  PushSubscribeBody,
  RegisterOptionsBody,
  ReportProblemBody,
  ReportDto,
  StatsDto,
  StepInput,
  SubmissionDetailDto,
  SubmissionDto,
  SubmitClaimBody,
  TrackRecordDto,
  TrancheDto,
} from "@proba/shared";
import { api, type HubInfo } from "./client";

const enc = encodeURIComponent;

// ---------- Auth ----------
export interface PasskeyOptionsResponse {
  options: Record<string, unknown>;
  prfSalt: string;
}
export const auth = {
  registerOptions: (body: RegisterOptionsBody) => api<PasskeyOptionsResponse>("/api/auth/register/options", { body }),
  registerVerify: (response: Record<string, unknown>) => api<MeDto>("/api/auth/register/verify", { body: { response } }),
  loginOptions: () => api<PasskeyOptionsResponse>("/api/auth/login/options", { body: {} }),
  loginVerify: (response: Record<string, unknown>) => api<MeDto>("/api/auth/login/verify", { body: { response } }),
  logout: () => api<{ ok: true }>("/api/auth/logout", { method: "POST", body: {} }),
};

// ---------- Me and wallet ----------
export interface SponsorshipDto {
  status: string;
  txHash: string | null;
  amountShannons: string;
  error: string | null;
}
export const me = {
  get: () => api<MeDto>("/api/me"),
  registerNode: (pubkey: string, ckbAddress: string) =>
    api<{ pubkey: string; ckbAddress: string; replaced: boolean }>("/api/me/node", { body: { pubkey, ckbAddress } }),
  requestSponsor: () => api<{ txHash: string | null; status: string; amountShannons: string }>("/api/me/sponsor", { method: "POST", body: {} }),
  sponsor: () => api<{ sponsorship: SponsorshipDto | null }>("/api/me/sponsor"),
  channel: () => api<ChannelDto>("/api/me/channel"),
  presence: () => api<{ woke: number; closedChannels?: string[]; payoutsWaiting?: boolean }>("/api/me/presence", { method: "POST", body: {} }),
  payouts: () => api<{ payouts: PayoutDto[] }>("/api/me/payouts"),
  invoiceRequests: () => api<{ requests: InvoiceRequestDto[] }>("/api/me/invoice-requests"),
  attachPayoutInvoice: (payoutId: string, invoice: string) => api<{ ok: true }>(`/api/payouts/${enc(payoutId)}/invoice`, { body: { invoice } }),
  submissions: () => api<{ submissions: SubmissionDto[] }>("/api/me/submissions"),
  /** Delete the tester's own recording once its step is decided; the evidence hash stays on the report. */
  deleteRecording: (submissionId: string) => api<DeleteRecordingDto>(`/api/me/submissions/${enc(submissionId)}/recording`, { method: "DELETE" }),
  /** Labelled custodial fallback wallet: Proba holds this balance. */
  custodial: () => api<{ custodial: true; balanceShannons: string; entries: Array<Record<string, unknown>> }>("/api/me/custodial"),
  tasks: () => api<TaskFeedDetailDto>("/api/me/tasks"),
  /** What builders see about this tester's earlier steps. */
  record: () => api<TrackRecordDto>("/api/me/record"),
};

/** Browser notifications. */
export const push = {
  key: () => api<PushKeyDto>("/api/push/key"),
  subscribe: (body: PushSubscribeBody) => api<void>("/api/me/push", { body }),
  unsubscribe: (endpoint: string) => api<void>("/api/me/push", { method: "DELETE", body: { endpoint } }),
  test: () => api<void>("/api/me/push/test", { method: "POST", body: {} }),
};

export const hub = {
  info: () => api<HubInfo>("/api/hub"),
};

/** The public list of open campaigns. `query` is the filters as they stand in the address. */
export const market = {
  list: (query: string) => api<MarketDto>(`/api/market${query ? `?${query}` : ""}`),
};

/** A tester's wish to hear about new campaigns that match. */
export const marketWatch = {
  get: () => api<MarketWatchDto>("/api/me/market-watch"),
  set: (filters: MarketFilters) => api<MarketWatchDto>("/api/me/market-watch", { method: "PUT", body: filters }),
  stop: () => api<MarketWatchDto>("/api/me/market-watch", { method: "DELETE" }),
};

// ---------- Builder ----------
export type UpdateCampaignInput = Partial<Omit<CreateCampaignBody, "template">> & { steps?: StepInput[] };

export const campaigns = {
  /** The signed-in builder's campaigns, newest first. */
  mine: () => api<{ campaigns: BuilderCampaignDto[] }>("/api/campaigns"),
  create: (body: CreateCampaignBody) => api<BuilderCampaignDto>("/api/campaigns", { body }),
  get: (id: string) => api<BuilderCampaignDto>(`/api/campaigns/${enc(id)}`),
  update: (id: string, body: UpdateCampaignInput) => api<BuilderCampaignDto>(`/api/campaigns/${enc(id)}`, { method: "PATCH", body }),
  /** What a payment step can do with an app's node: Proba's sample shop, reachable, or unknown to the network. */
  appNode: (pubkey: string) => api<AppNodeDto>(`/api/app-nodes/${enc(pubkey)}`),
  /** Where the app's server sends its confirmations, what it has tested, and its last calls. */
  appLink: (id: string) => api<AppLinkDto>(`/api/campaigns/${enc(id)}/app-link`),
  /** The key those messages are signed with, made on first use. `replace` stops the old one at once. */
  appKey: (id: string, replace: boolean) => api<AppKeyDto>(`/api/campaigns/${enc(id)}/app-key`, { body: { replace } }),
  requestTranches: (id: string, count: number) => api<{ tranches: TrancheDto[] }>(`/api/campaigns/${enc(id)}/tranches`, { body: { count } }),
  /** Ask the hub to look at tranche holds now (call right after the wallet paid one); returns every tranche. */
  checkTranches: (id: string) => api<{ tranches: TrancheDto[] }>(`/api/campaigns/${enc(id)}/tranches/check`, { method: "POST", body: {} }),
  /** Before publishing: cancel every hold (the money returns to the wallet at once) and make the campaign a draft again. */
  unfund: (id: string) => api<BuilderCampaignDto>(`/api/campaigns/${enc(id)}/unfund`, { method: "POST", body: {} }),
  /** Delete a campaign that was never published; its holds are cancelled first. */
  remove: (id: string) => api<{ deleted: true }>(`/api/campaigns/${enc(id)}`, { method: "DELETE" }),
  publish: (id: string) => api<BuilderCampaignDto>(`/api/campaigns/${enc(id)}/publish`, { body: { policyAttested: true } }),
  reviewQueue: (id: string) => api<{ submissions: SubmissionDto[] }>(`/api/campaigns/${enc(id)}/review-queue`),
  /** Bugs, answers, notes and marked moments, newest first. */
  findings: (id: string) => api<FindingsDto>(`/api/campaigns/${enc(id)}/findings`),
  /** Moments this builder marked in the campaign's recordings. */
  marks: (id: string) => api<{ marks: MarkDto[] }>(`/api/campaigns/${enc(id)}/marks`),
  close: (id: string) => api<BuilderCampaignDto>(`/api/campaigns/${enc(id)}/close`, { body: {} }),
  /** Stop new testers and steps; running steps keep their time. Again: only the words testers read change. */
  pause: (id: string, note: string) => api<BuilderCampaignDto>(`/api/campaigns/${enc(id)}/pause`, { body: { note } }),
  resume: (id: string) => api<BuilderCampaignDto>(`/api/campaigns/${enc(id)}/resume`, { body: {} }),
  /** What testers said about the app, newest first. */
  problems: (id: string) => api<{ problems: AppProblemDto[] }>(`/api/campaigns/${enc(id)}/problems`),
  /** Tell everybody who reported one that it works again. */
  resolveProblems: (id: string, note: string) => api<{ resolved: number }>(`/api/campaigns/${enc(id)}/problems/resolve`, { body: { note } }),
  /** Everybody who joined, with their record and what looks odd; latest activity first. */
  testers: (id: string) => api<{ testers: CampaignTesterDto[] }>(`/api/campaigns/${enc(id)}/testers`),
  /** No new steps for this tester in any campaign of this builder; what they handed in is still decided and paid. */
  blockTester: (id: string, testerId: string, note: string) => api<void>(`/api/campaigns/${enc(id)}/testers/${enc(testerId)}/block`, { body: { note } }),
  unblockTester: (id: string, testerId: string) => api<void>(`/api/campaigns/${enc(id)}/testers/${enc(testerId)}/block`, { method: "DELETE" }),
  /** A Google Play run: where each tester stands, their Google accounts, and what the budget covers. */
  play: (id: string) => api<PlayRunDto>(`/api/campaigns/${enc(id)}/play`),
  /** These accounts are on the test's list now; `added: false` takes it back. */
  playAdded: (id: string, testers: Array<{ testerId: string; emailAt: string }>, added = true) => api<PlayRunDto>(`/api/campaigns/${enc(id)}/play/added`, { body: { testers, added } }),
  /** Approve several submissions at once; what was decided in the meantime is skipped. */
  approveMany: (id: string, submissionIds: string[]) => api<ApproveManyDto>(`/api/campaigns/${enc(id)}/approve`, { body: { submissionIds } }),
  report: (id: string) => api<ReportDto>(`/api/campaigns/${enc(id)}/report`),
  reportUrl: (id: string, format: "csv" | "json") => `/api/campaigns/${enc(id)}/report?format=${format}`,
};

export const submissions = {
  mark: (id: string, body: MarkBody) => api<MarkDto>(`/api/submissions/${enc(id)}/marks`, { body }),
  unmark: (id: string, markId: string) => api<void>(`/api/submissions/${enc(id)}/marks/${enc(markId)}`, { method: "DELETE" }),
  approve: (id: string) => api<SubmissionDto>(`/api/submissions/${enc(id)}/approve`, { body: {} }),
  reject: (id: string, reason: string, note?: string) => api<SubmissionDto>(`/api/submissions/${enc(id)}/reject`, { body: { reason, note } }),
  appeal: (id: string, note: string) => api<SubmissionDto>(`/api/submissions/${enc(id)}/appeal`, { body: { note } }),
};

// ---------- Tester ----------
export interface PaymentInvoiceDto {
  invoice: string;
  amountShannons: string;
  /** True when the payee is Proba's own sample merchant rather than the builder's app node. */
  sampleMerchant?: boolean;
  payeeName?: string;
}

export const tester = {
  campaign: (slug: string) => api<PublicCampaignDto>(`/api/c/${enc(slug)}`),
  /** Tell Proba's operators that something is wrong with a campaign. Works signed out too. */
  reportCampaign: (slug: string, body: ReportCampaignBody) => api<void>(`/api/c/${enc(slug)}/report`, { body }),
  /** The Google account the tester uses on their phone, for a closed test on Google Play. */
  playEmail: (campaignId: string, email: string) => api<void>(`/api/campaigns/${enc(campaignId)}/play/email`, { body: { email } }),
  enroll: (campaignId: string) => api<EnrollmentDto>(`/api/campaigns/${enc(campaignId)}/enroll`, { body: {} }),
  claim: (stepId: string, occurrenceKey: string | undefined, device: "phone" | "desktop") => api<ClaimDto>("/api/claims", { body: { stepId, occurrenceKey, device } }),
  claimById: (claimId: string) => api<ClaimDto>(`/api/claims/${enc(claimId)}`),
  /** Upload path; use uploadEvidence() for progress. */
  evidencePath: (claimId: string) => `/api/claims/${enc(claimId)}/evidence`,
  /** The same for large files, sent in parts. */
  partsPath: (claimId: string) => `/api/claims/${enc(claimId)}/uploads`,
  /** Take back a file that was not submitted yet: it is deleted. */
  withdrawFile: (uploadId: string) => api<void>(`/api/evidence/${enc(uploadId)}`, { method: "DELETE" }),
  submit: (claimId: string, body: SubmitClaimBody) => api<SubmissionDto>(`/api/claims/${enc(claimId)}/submit`, { body }),
  paymentInvoice: (claimId: string) => api<PaymentInvoiceDto>(`/api/claims/${enc(claimId)}/payment-invoice`, { method: "POST", body: {} }),
  /** Is this pasted invoice (and preimage) proof for this step? Refusals say what is wrong. */
  paymentCheck: (claimId: string, invoice: string, preimage?: string) => api<PaymentCheckDto>(`/api/claims/${enc(claimId)}/payment-check`, { body: { invoice, preimage } }),
  /** Tell the builder that the app does not work; saying it again replaces what was said. */
  reportProblem: (claimId: string, body: ReportProblemBody) => api<void>(`/api/claims/${enc(claimId)}/problem`, { body }),
  /** Stop a running step: its pay is free for others at once, and its files are deleted. */
  stop: (claimId: string) => api<ClaimDto>(`/api/claims/${enc(claimId)}/stop`, { method: "POST", body: {} }),
  attest: (claimId: string) => api<AttestationDto>(`/api/claims/${enc(claimId)}/attest`, { body: {} }),
};

// ---------- Ops ----------
export const ops = {
  overview: () => api<OpsOverviewDto>("/api/ops/overview"),
  resolveAlert: (id: string) => api<{ ok: boolean }>(`/api/ops/alerts/${enc(id)}/resolve`, { method: "POST" }),
  /** Operator-route appeals: "open" ones, or "all" of them. */
  appeals: (status: "open" | "all") => api<{ appeals: OpsAppealDto[] }>(`/api/ops/appeals?status=${status}&route=operator`),
  decideAppeal: (id: string, decision: "uphold" | "overturn", note?: string) => api<SubmissionDetailDto>(`/api/ops/appeals/${enc(id)}/decide`, { body: note ? { decision, note } : { decision } }),
  campaigns: () => api<OpsCampaignsDto>("/api/ops/campaigns"),
  /** Take a campaign off the public list, put it back, close it, or find nothing wrong. */
  decideCampaign: (id: string, body: OperatorCampaignBody) => api<OpsCampaignsDto>(`/api/ops/campaigns/${enc(id)}/decide`, { body }),
  /** Tags builders wrote themselves. */
  tags: () => api<{ tags: OpsTagDto[] }>("/api/ops/tags"),
  decideTag: (slug: string, body: OperatorTagBody) => api<{ tags: OpsTagDto[] }>(`/api/ops/tags/${enc(slug)}`, { body }),
  /** Every recording with this evidence hash (404 when none). */
  findEvidence: (sha256: string) => api<{ recordings: OpsEvidenceDto[] }>(`/api/ops/evidence?sha256=${enc(sha256)}`),
  deleteEvidence: (uploadId: string) => api<{ deleted: boolean; recording: OpsEvidenceDto }>(`/api/ops/evidence/${enc(uploadId)}`, { method: "DELETE" }),
};

export const STREAM_PATH = "/api/stream";

// ---------- Public stats ----------
export const stats = {
  /** Live counters for the landing page; the server recomputes them at most once a minute. */
  get: () => api<StatsDto>("/api/stats"),
};
