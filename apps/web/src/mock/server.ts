/**
 * In-memory implementation of Proba's API for mock mode. Behaves like the real server closely enough to
 * exercise every screen: tranche holds, review timeouts on the demo clock, the payout outbox, SSE events.
 */
import { NETWORK, RULES } from "../lib/network";
import {
  CreateCampaignBody,
  LATE_REVIEW_S,
  APPEAL_FILE_S,
  LATE_WINDOW_S,
  MarketFilters,
  MarketQuery,
  OperatorCampaignBody,
  OperatorTagBody,
  ReportCampaignBody,
  MAX_OPEN_STEPS,
  MAX_STARTS,
  MAX_WRONG_ANSWERS,
  PAUSE_MAX_S,
  RESUME_MIN_S,
  STEP_RULES,
  TEMPLATES,
  answerProblem,
  appFinishes,
  campaignEvents,
  checkEventPolicy,
  checkStepPolicy,
  confirmProof,
  customEvidenceSha256,
  customProblems,
  UPLOAD_PART_BYTES,
  IMAGE_MIME,
  cleanImage,
  lengthProblem,
  linkProblem,
  normaliseAnswer,
  normalisePaymentProof,
  payoutDescription,
  proofSummary,
  publicProofs,
  shannonsToUsd,
  type AppLinkDto,
  type AppProblemDto,
  type BuilderCampaignDto,
  type CampaignDto,
  type EvidencePart,
  type MeDto,
  type OpsAppealDto,
  type OpsEvidenceDto,
  type OpsOverviewDto,
  type PublicCampaignDto,
  type RegisterOptionsBody,
  type ReportDto,
  type StatsDto,
  type ProofConfig,
  type StepDto,
  type StepInput,
  type SubmissionDto,
  type SubmittedProof,
  type SubmittedProofDto,
  type OwnProblemDto,
  type ReportProblemBody,
  type TaskBlockedReason,
  type TaskFeedDetailDto,
  ApproveManyBody,
  MarkBody,
  PlayAddedBody,
  PlayEmailBody,
  findingsOf,
  isPlayRun,
  templateStepsFor,
  type ApproveManyDto,
  tooFewApproved,
  type FindingsDto,
} from "@proba/shared";
import { publish } from "./bus";
import { decideTag, market, openReports, opsCampaigns, ownTags, pickTags, report, settleReports, tagsOf } from "./market";
import { campaignTesters, isBlocked, join, lostPlaces, makeRoom, placeOf, slotsLeft, tooManyOpen, trackRecord, triesOf } from "./places";
import { PLAY_BLOCKED_WORDS, giveEmail, markAdded, ownPlace, playBlocked, playDay, playRun, runOver } from "./play";
import { sampleClipUrl, samplePicture } from "./clip";
import { IDS, SAMPLE_MERCHANT_PUBKEY, budgetOf, countsOf, getDb, hexToBytes, makeStepFrom, makeTranche, rulesOfStep, save, type MCampaign, type MClaim, type MPayout, type MSubmission } from "./db";
import { fakeInvoice, isoIn, liveRandomHex, liveUuid, sessionCode, sha256HexOf, sleep, slugify } from "./util";

export interface MockConfig {
  latency: [number, number];
  offline: boolean;
  wrongNetwork: boolean;
  holdQueue: boolean;
  payeeOffline: boolean;
  appSilent: boolean;
  push: boolean;
}
export const config: MockConfig = { latency: [140, 380], offline: false, wrongNetwork: false, holdQueue: false, payeeOffline: false, appSilent: false, push: false };

export class MockHttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly details?: unknown) {
    super(message);
  }
}
const bad = (code: string, message: string, details?: unknown) => new MockHttpError(400, code, message, details);
const notFound = (what = "Not found") => new MockHttpError(404, "not_found", what);
const refuse = (status: 400 | 404 | 409, code: string, message: string) => new MockHttpError(status, code, message);
const conflict = (code: string, message: string, details?: unknown) => new MockHttpError(409, code, message, details);

export interface MockRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  body: unknown;
  headers: Record<string, string>;
  blob?: Blob;
}
export interface MockResponse {
  status: number;
  json?: unknown;
  text?: string;
  contentType?: string;
}

type Handler = (req: MockRequest, p: Record<string, string>) => unknown | Promise<unknown>;
const routes: Array<{ method: string; re: RegExp; keys: string[]; handler: Handler }> = [];
function route(method: string, pattern: string, handler: Handler) {
  const keys: string[] = [];
  const re = new RegExp(`^${pattern.replace(/:([a-zA-Z]+)/g, (_, k: string) => (keys.push(k), "([^/]+)"))}$`);
  routes.push({ method, re, keys, handler });
}

export async function handle(req: MockRequest): Promise<MockResponse> {
  const [lo, hi] = config.latency;
  await sleep(lo + Math.random() * (hi - lo));
  if (config.offline) return { status: 503, json: { error: { code: "network", message: "Proba is unreachable." } } };
  // As on the server, an answer never calls a step running whose time is over.
  tickTimeouts();
  for (const r of routes) {
    if (r.method !== req.method) continue;
    const m = r.re.exec(req.path);
    if (!m) continue;
    const params: Record<string, string> = {};
    r.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1]!)));
    try {
      const out = await r.handler(req, params);
      if (out && typeof out === "object" && "__text" in (out as object)) {
        const t = out as { __text: string; contentType: string };
        return { status: 200, text: t.__text, contentType: t.contentType };
      }
      save();
      return { status: 200, json: out ?? {} };
    } catch (err) {
      if (err instanceof MockHttpError) return { status: err.status, json: { error: { code: err.code, message: err.message, details: err.details } } };
      console.error("[mock]", err);
      return { status: 500, json: { error: { code: "internal", message: "Something went wrong on our side." } } };
    }
  }
  return { status: 404, json: { error: { code: "not_found", message: `No mock for ${req.method} ${req.path}` } } };
}

// ---------- Helpers ----------
const db = () => getDb();
function account() {
  const d = db();
  const a = d.accounts.find((x) => x.id === d.sessionId);
  if (!a) throw new MockHttpError(401, "unauthorized", "Sign in to continue.");
  return a;
}
function meDto(): MeDto {
  const a = account();
  return { account: { id: a.id, role: a.role, displayName: a.displayName, country: a.country }, node: a.node };
}
function campaignById(id: string): MCampaign {
  const c = db().campaigns.find((x) => x.id === id);
  if (!c) throw notFound("Campaign not found");
  return c;
}
function ownCampaign(id: string): MCampaign {
  const c = campaignById(id);
  if (c.builderId !== account().id && account().role !== "operator") throw new MockHttpError(403, "forbidden", "This campaign belongs to another builder.");
  return c;
}
function baseDto(c: MCampaign): CampaignDto {
  return {
    id: c.id,
    slug: c.slug,
    template: c.template,
    title: c.title,
    appUrl: c.appUrl,
    appNodePubkey: c.appNodePubkey,
    sampleMerchant: c.appNodePubkey === SAMPLE_MERCHANT_PUBKEY,
    practice: Boolean(c.practice),
    status: c.status,
    ckbUsdRate: c.ckbUsdRate,
    testerCap: c.testerCap,
    clockSpeed: c.clockSpeed,
    demo: c.demo,
    steps: c.steps,
    ...(c.durationDays ? { durationDays: c.durationDays } : {}),
    createdAt: c.createdAt,
    publishedAt: c.publishedAt,
    closedAt: c.closedAt,
    closesAt: c.closesAt ?? null,
    pause: c.status === "live" ? (c.pause ?? null) : null,
    tags: tagsOf(c),
    minApproved: c.minApproved ?? 0,
    stopped: c.stopped ?? null,
  };
}
function builderDto(c: MCampaign): BuilderCampaignDto {
  return { ...baseDto(c), tranches: c.tranches, budget: budgetOf(c), counts: countsOf(c), untestedEvents: untested(c), listed: Boolean(c.listed), hidden: c.hidden ?? null, openProblems: (c.problems ?? []).filter((x) => !x.resolvedAt).length, appealsUntil: appealsUntil(c) };
}
const appealsUntil = (c: MCampaign): string | null => db().submissions.flatMap((s) => (s.campaignId === c.id && s.appealUntil ? [s.appealUntil] : [])).sort().at(-1) ?? null;
const untested = (c: MCampaign): string[] => campaignEvents(c.steps).flatMap((e) => (c.app?.tests[e.event] ? [] : [e.event]));
function publicDto(c: MCampaign): PublicCampaignDto {
  const me = db().accounts.find((a) => a.id === db().sessionId);
  const b = budgetOf(c);
  return {
    ...baseDto(c),
    steps: c.steps.map(publicStep),
    builderName: c.builderName,
    slotsLeft: slotsLeft(c),
    fundedUsd: shannonsToUsd(BigInt(b.lockedShannons) + BigInt(b.settledShannons), c.ckbUsdRate),
    enrolled: me ? c.enrolled.includes(me.id) : false,
    place: me?.role === "tester" ? placeOf(c, me.id) : null,
    viewerApproved: c.minApproved && me?.role === "tester" ? trackRecord(me.id).approved : null,
  };
}
/** Accepted answers and codes stay with the builder. */
function publicStep(s: StepDto): StepDto {
  return s.proofs ? { ...s, proofs: publicProofs(s.proofs) } : s;
}
function withPayout(s: MSubmission): SubmissionDto {
  const p = db().payouts.find((x) => x.submissionId === s.id && x.kind === "base") ?? null;
  const { claimId: _c, countryDeclared: _d, countryByIp: _i, ...dto } = s;
  const rule = s.rules.disputeRule;
  const c = campaignById(s.campaignId);
  const canAppeal = s.status === "rejected" && s.decidedBy !== "automatic" && rule !== "none" && !s.appeal && c.status !== "closed" && !(rule === "one_appeal_operator" && s.evidenceDeleted);
  return { ...dto, campaignTitle: c.title, payout: p ? stripPayout(p) : null, canAppeal };
}
function stripPayout(p: MPayout) {
  const { payeeAccountId: _p, ...dto } = p;
  return dto;
}
function stepOf(stepId: string): { c: MCampaign; step: StepDto } {
  for (const c of db().campaigns) {
    const step = c.steps.find((s) => s.id === stepId);
    if (step) return { c, step };
  }
  throw notFound("Step not found");
}
function totalPayoutBudget(c: MCampaign): bigint {
  const perTester = c.steps.reduce((a, s) => a + BigInt(s.payoutShannons) * BigInt(s.maxPerTester), 0n);
  const bonus = c.template === "play_pass" && TEMPLATES.play_pass.completionBonusUsd ? BigInt(Math.floor(TEMPLATES.play_pass.completionBonusUsd / c.ckbUsdRate)) * 100_000_000n : 0n;
  return (perTester + bonus) * BigInt(c.testerCap);
}
function emitCampaign(c: MCampaign) {
  publish({ type: "campaign.updated", campaignId: c.id });
}

// ---------- Payout outbox (mock) ----------
export function processPayout(p: MPayout, opts: { delayMs?: number } = {}): void {
  const run = async () => {
    await sleep(opts.delayMs ?? 250);
    p.status = "sending";
    p.firstSentAt ??= new Date().toISOString();
    p.attempts += 1;
    save();
    publish({ type: "payout.updated", payoutId: p.id, campaignId: p.campaignId, payeeAccountId: p.payeeAccountId, status: p.status });
    await sleep(350 + Math.random() * 700);
    if (config.payeeOffline && p.kind !== "refund") {
      p.status = "waiting_payee";
      p.lastError = "payee offline";
      save();
      publish({ type: "payout.waiting", payoutId: p.id, campaignId: p.campaignId, payeeAccountId: p.payeeAccountId, status: p.status });
      return;
    }
    const preimage = `0x${liveRandomHex(32)}`;
    p.preimage = preimage;
    p.paymentHash = `0x${await sha256HexOf(hexToBytes(preimage))}`;
    p.status = "paid";
    p.paidAt = new Date().toISOString();
    p.feeShannons = "0";
    p.lastError = null;
    save();
    publish({ type: "payout.paid", payoutId: p.id, campaignId: p.campaignId, payeeAccountId: p.payeeAccountId, status: "paid" });
    if (p.campaignId) settleIfCovered(campaignById(p.campaignId));
  };
  void run();
}

function settleIfCovered(c: MCampaign) {
  const b = budgetOf(c);
  if (BigInt(b.paidShannons) > BigInt(b.settledShannons)) {
    const next = c.tranches.find((t) => t.status === "received");
    if (next) {
      next.status = "settled";
      save();
      publish({ type: "tranche.settled", campaignId: c.id, trancheId: next.id });
    }
  }
}

function createPayout(s: MSubmission, c: MCampaign): MPayout {
  const step = c.steps.find((x) => x.id === s.stepId)!;
  const p: MPayout = {
    id: liveUuid(),
    kind: "base",
    status: "ready",
    amountShannons: step.payoutShannons,
    paymentHash: null,
    preimage: null,
    description: payoutDescription({ kind: "base", campaignId: c.id, refId: s.claimId, evidenceSha256: s.evidenceSha256 }),
    campaignId: c.id,
    submissionId: s.id,
    approvedAt: new Date().toISOString(),
    firstSentAt: null,
    paidAt: null,
    attempts: 0,
    lastError: null,
    feeShannons: null,
    payeeAccountId: s.testerId,
  };
  db().payouts.push(p);
  return p;
}

function decide(s: MSubmission, c: MCampaign, status: "approved" | "rejected", by: NonNullable<SubmissionDto["decidedBy"]>, reason: SubmissionDto["reasonCode"] = null) {
  s.status = status;
  s.decidedBy = by;
  s.reasonCode = reason;
  s.decidedAt = new Date().toISOString();
  s.reviewDueAt = null;
  s.appealUntil = status === "rejected" && by !== "automatic" && !s.appeal && s.rules.disputeRule !== "none" ? isoIn(Math.max(600, APPEAL_FILE_S / c.clockSpeed)) : null;
  // As on the server: approving an appealed submission overturns the rejection; rejecting it upholds it.
  if (s.appeal) s.appeal = { ...s.appeal, status: status === "approved" ? "overturned" : "upheld" };
  if (status === "approved") processPayout(createPayout(s, c));
  save();
  publish({ type: "submission.decided", campaignId: c.id, submissionId: s.id, testerId: s.testerId, status });
}

/** Review timeouts: auto-approve anything past its due time (the demo clock makes 48 h pass in 48 s). */
export function tickTimeouts(): void {
  const now = Date.now();
  let changed = false;
  for (const cl of db().claims) {
    if (cl.status !== "active" || cl.frozenLeftS != null || Date.parse(cl.expiresAt) > now) continue;
    cl.status = "expired";
    changed = true;
  }
  if (changed) save();
  for (const s of db().submissions) {
    if (s.appealUntil && Date.parse(s.appealUntil) <= now) {
      s.appealUntil = null;
    }
    if (s.status !== "pending_review" || !s.reviewDueAt) continue;
    if (Date.parse(s.reviewDueAt) <= now) decide(s, campaignById(s.campaignId), "approved", "timeout");
  }
  // One that waited for an appeal ends when the time for it is over, or when the appeal is decided.
  for (const c of db().campaigns) {
    if (c.status === "closing" && !appealsUntil(c) && !db().submissions.some((s) => s.campaignId === c.id && s.status === "appealed")) closeCampaign(c);
  }
}

/** The fake wallet calls this when it pays an invoice, so tranche holds and app payments behave. */
export async function onInvoicePaid(invoice: string): Promise<{ kind: "tranche" | "app" | "other"; preimage?: string; paymentHash?: string }> {
  for (const c of db().campaigns) {
    const t = c.tranches.find((x) => x.invoice === invoice);
    if (t) {
      setTimeout(() => {
        if (t.status !== "requested") return;
        t.status = "received";
        t.tlcExpiryAt = isoIn(8 * 24 * 3600);
        t.settleDeadlineAt = isoIn(8 * 24 * 3600 - 6 * 3600);
        t.sendParams = null;
        save();
        publish({ type: "tranche.received", campaignId: c.id, trancheId: t.id });
      }, 700 + Math.random() * 600);
      return { kind: "tranche", paymentHash: t.paymentHash };
    }
  }
  const app = db().appInvoices[invoice];
  if (app) return { kind: "app", preimage: app.preimage, paymentHash: app.paymentHash };
  return { kind: "other" };
}

/** Presence: a payee came online, so queued payouts go out (after a short pause so "queued" is visible). */
export function wakePayee(accountId: string): number {
  if (config.holdQueue) return 0;
  const queued = db().payouts.filter((p) => p.payeeAccountId === accountId && p.status === "waiting_payee");
  queued.forEach((p) => processPayout(p, { delayMs: 6000 }));
  return queued.length;
}

// ---------- Auth (used by mock passkeys) ----------
export function registerAccount(input: RegisterOptionsBody): MeDto {
  const d = db();
  const id = liveUuid();
  d.accounts.push({ id, role: input.role, displayName: input.displayName.trim(), country: input.country?.toUpperCase() ?? null, node: null });
  d.sessionId = id;
  save();
  return meDto();
}
export function signInAs(accountId: string): MeDto {
  db().sessionId = accountId;
  save();
  return meDto();
}

// ---------- Routes: me and wallet ----------
route("GET", "/api/me", () => meDto());
route("POST", "/api/auth/logout", () => {
  db().sessionId = null;
  return { ok: true };
});
route("GET", "/api/hub", () => ({ pubkey: `02${"9c1e".repeat(16)}`, peerId: "QmProbaHubMock", wsAddr: "/dns4/hub.proba.example/tcp/443/wss", network: NETWORK, rules: RULES, channelFunding: RULES === "mainnet" ? { tester: "20000000000", builder: null } : { tester: "50000000000", builder: "480000000000" }, custodial: RULES !== "mainnet", ckbRpcUrl: "https://testnet.ckb.dev", lab: false, fundsNewChannels: true }));
// The landing page's live counters: fixed, plausible totals for a deployment a few weeks in.
route("GET", "/api/stats", (): StatsDto => {
  const now = Date.now();
  const recent = [
    ["First run", "Harbor Pay: first run and checkout", 1.2, 100_000_000],
    ["Make a payment", "Harbor Pay: first run and checkout", 0.9, 100_000_000],
    ["Daily open", "Tally habit tracker: Play closed test", 1.1, 12_000_000],
    ["Think-aloud", "Harbor Pay: first run and checkout", 1.4, 100_000_000],
    ["First run", "Kettle beta: first run", 1.6, 50_000_000],
  ] as const;
  return {
    testersPaid: 38,
    stepsApproved: 214,
    medianPayoutSeconds: 1.4,
    countries: 6,
    network: NETWORK,
    recent: recent.map(([stepTitle, campaignTitle, seconds, ckb], i) => ({
      paidAt: new Date(now - (i + 1) * 7 * 60_000).toISOString(),
      stepTitle,
      campaignTitle,
      reportSlug: "harbor-pay-k3m9",
      amountShannons: String(BigInt(ckb) * 815n / 100n),
      seconds,
      paymentHash: `0x${(i + 1).toString(16).padStart(2, "0").repeat(32)}`,
      viaDeposit: false,
    })),
    budget: { lockedShannons: "4083000000000", settledShannons: "1753500000000", returnedShannons: "326100000000" },
  };
});
route("POST", "/api/me/node", (req) => {
  const a = account();
  const body = req.body as { pubkey: string; ckbAddress: string };
  const replaced = Boolean(a.node && a.node.pubkey.replace(/^0x/, "") !== body.pubkey.replace(/^0x/, ""));
  a.node = { pubkey: body.pubkey.replace(/^0x/, ""), ckbAddress: body.ckbAddress, custodial: false };
  return { pubkey: a.node.pubkey, ckbAddress: a.node.ckbAddress, replaced };
});
route("POST", "/api/me/sponsor", () => ({ txHash: `0x${liveRandomHex(32)}`, status: "sent", amountShannons: "60000000000" }));
route("GET", "/api/me/sponsor", () => ({ sponsorship: { status: "confirmed", txHash: `0x${"7b2f".repeat(16)}`, amountShannons: "60000000000", error: null } }));
route("GET", "/api/me/channel", () => ({
  online: true,
  channels: [{ channelId: `0x${"a41c".repeat(16)}`, state: "ChannelReady", receivableShannons: "590000000000", spendableShannons: "40000000000", pendingTlcs: 0 }],
}));
route("POST", "/api/me/presence", () => ({ woke: wakePayee(account().id), closedChannels: [], payoutsWaiting: false }));
route("GET", "/api/me/payouts", () => {
  const a = account();
  const payouts = db()
    .payouts.filter((p) => p.payeeAccountId === a.id)
    .sort((x, y) => Date.parse(y.approvedAt) - Date.parse(x.approvedAt))
    .map(stripPayout);
  return { payouts };
});
route("GET", "/api/me/invoice-requests", () => {
  const a = account();
  return {
    requests: db()
      .payouts.filter((p) => p.payeeAccountId === a.id && (p.status === "needs_invoice" || p.status === "superseded"))
      .map((p) => ({ payoutId: p.id, amountShannons: p.amountShannons, description: p.description ?? "", kind: p.kind })),
  };
});
route("POST", "/api/payouts/:id/invoice", (req, p) => {
  const a = account();
  const payout = db().payouts.find((x) => x.id === p.id && x.payeeAccountId === a.id);
  if (!payout) throw notFound("Payout not found");
  const inv = (req.body as { invoice?: string }).invoice ?? "";
  if (!inv.startsWith("fibt")) throw bad("wrong_network", "This invoice is for another network.");
  payout.status = "ready";
  processPayout(payout);
  return { ok: true };
});
route("GET", "/api/me/submissions", async () => {
  const a = account();
  const list = db()
    .submissions.filter((s) => s.testerId === a.id)
    .sort((x, y) => Date.parse(y.createdAt) - Date.parse(x.createdAt))
    .map(withPayout);
  return { submissions: await resolveAll(list) };
});

/** The last try, whose time ran out, while the builder still takes it: as on the server, not for daily steps. */
function lateClaim(c: MCampaign, step: StepDto, testerId: string): MClaim | null {
  if (step.kind === "daily_open" || step.daily || (c.status !== "live" && c.status !== "closing") || BigInt(budgetOf(c).availableShannons) < BigInt(step.payoutShannons)) return null;
  const mine = db().claims.filter((cl) => cl.stepId === step.id && cl.testerId === testerId);
  if (mine.some((cl) => cl.status === "active")) return null;
  return mine.find((cl) => cl.status === "expired" && Date.now() < Date.parse(cl.expiresAt) + LATE_WINDOW_S * 1000) ?? null;
}
/** As on the server: null once the campaign ends as soon as nothing is open in it. */
function lateEnd(c: MCampaign, expiresAt: string): string | null {
  const end = c.closesAt ? Date.parse(c.closesAt) : Number.POSITIVE_INFINITY;
  if (c.status !== "live" || end <= Date.now()) return null;
  return new Date(Math.min(end, Date.parse(expiresAt) + LATE_WINDOW_S * 1000)).toISOString();
}
function claimDto(claim: MClaim) {
  const { campaignId: _c, testerId: _t, ...dto } = claim;
  return dto;
}

route("GET", "/api/me/tasks", (): TaskFeedDetailDto => {
  const a = account();
  const d = db();
  const campaigns = d.campaigns
    .filter((c) => c.enrolled.includes(a.id) && (c.status === "live" || c.status === "closing"))
    .map((c) => {
      const avail = BigInt(budgetOf(c).availableShannons);
      const play = isPlayRun(c);
      return {
        campaign: publicDto(c),
        play: play ? ownPlace(c, a.id) : null,
        steps: c.steps.map(publicStep).map((step) => {
          const mine = d.submissions.filter((s) => s.stepId === step.id && s.testerId === a.id && s.status !== "rejected");
          const completed = mine.length;
          const daily = step.kind === "daily_open" || step.daily;
          // Real days are counted from the tester's first one; a day nobody opened the app is over.
          const today = play && daily ? playDay(c, a.id) : null;
          const handedToday = today ? d.claims.some((cl) => cl.stepId === step.id && cl.testerId === a.id && cl.status === "submitted" && cl.occurrenceKey === `d${today.day}`) : false;
          const remaining = today ? Math.max(0, step.maxPerTester - today.day + (handedToday ? 0 : 1)) : Math.max(0, step.maxPerTester - completed);
          const activeClaim = d.claims.find((cl) => cl.stepId === step.id && cl.testerId === a.id && cl.status === "active") ?? null;
          let blocked: TaskBlockedReason | null = null;
          if (!activeClaim && c.status !== "live") blocked = "not_live";
          else if (remaining === 0) blocked = today && completed < step.maxPerTester ? "ended" : "done";
          else if (play && !activeClaim && playBlocked(c, step, a.id)) blocked = playBlocked(c, step, a.id);
          else if (handedToday) blocked = "wait_next_day";
          else if (outOfTries(step.id, a.id)) blocked = "no_tries";
          else if (daily && !today && mine.some((s) => s.occurrenceKey === `d${completed}` && Date.now() - Date.parse(s.createdAt) < 20_000)) blocked = "wait_next_day";
          else if (!activeClaim && c.pause) blocked = "paused";
          else if (!activeClaim && isBlocked(c.builderId, a.id) && !(daily && completed)) blocked = "blocked";
          else if (!activeClaim && avail < BigInt(step.payoutShannons)) blocked = "budget";
          const nextOccurrenceKey = remaining === 0 ? null : today ? `d${today.day + (handedToday ? 1 : 0)}` : daily ? `d${completed + 1}` : step.maxPerTester > 1 ? `n${completed + 1}` : "once";
          const tries = triesOf(c, step, a.id, nextOccurrenceKey);
          if (!activeClaim && !blocked) blocked = tries.again ? "try_later" : tooManyOpen(a.id) ? "too_many_open" : null;
          const late = lateClaim(c, step, a.id);
          const said = (c.problems ?? []).find((x) => x.stepId === step.id && x.testerId === a.id);
          const problem: OwnProblemDto | null = said ? { kind: said.kind, note: said.note, createdAt: said.createdAt, resolvedAt: said.resolvedAt, answer: said.answer } : null;
          return {
            step,
            completed,
            remaining,
            activeClaim: activeClaim ? claimDto(activeClaim) : null,
            blocked,
            nextOccurrenceKey,
            availableAt: blocked === "try_later" ? tries.again : blocked === "wait_next_day" && today?.endsAt ? new Date(today.endsAt).toISOString() : null,
            startsLeft: tries.left,
            targets: step.kind === "reproduction" ? [] : null,
            late: late ? { claim: claimDto(late), until: lateEnd(c, late.expiresAt) } : null,
            problem,
          };
        }),
      };
    });
  return { campaigns, lost: lostPlaces(a.id) };
});
route("GET", "/api/me/record", () => trackRecord(account().id));

const outOfTries = (stepId: string, testerId: string) => db().claims.some((cl) => cl.stepId === stepId && cl.testerId === testerId && (cl.wrongAnswers ?? 0) >= MAX_WRONG_ANSWERS);

// ---------- Routes: builder ----------
/** The server's own checks on what a builder writes: policy first, then the custom steps. */
function assertSteps(steps: StepInput[], ctx: { testers: number; node: string | null }) {
  const violations = steps.flatMap((s, i) =>
    [...checkStepPolicy({ [`steps.${i}.title`]: s.title, [`steps.${i}.instructions`]: s.instructions, ...(s.custom ? { [`steps.${i}.doneRule`]: s.custom.doneRule, ...Object.fromEntries(s.custom.proofs.map((p) => [`steps.${i}.${p.id}`, p.label])) } : {}) }), ...(s.custom?.proofs ?? []).flatMap((p) => (p.type === "confirm" ? checkEventPolicy(`steps.${i}.${p.id}`, p.event) : []))],
  );
  if (violations.length) throw bad("policy_breach", violations[0]!.message, { violations });
  if (!steps.length) throw bad("no_steps", "Add at least one step.");
  const problems = steps.flatMap((s, i) =>
    s.custom ? customProblems(s.custom, { testers: ctx.testers, times: s.maxPerTester, hasAppNode: Boolean(ctx.node), sampleShop: ctx.node === SAMPLE_MERCHANT_PUBKEY }).map((p) => ({ field: `steps.${i}.custom.${p.field}`, message: `Step ${i + 1}: ${p.message}` })) : [],
  );
  if (problems.length) throw bad("invalid_step", problems[0]!.message, { problems });
}
/** A stored step back in the editor's terms. */
function stepInputOf(s: StepDto): StepInput {
  return {
    kind: s.kind,
    title: s.title,
    instructions: s.instructions,
    priceUsd: Number(s.priceUsd),
    maxPerTester: s.maxPerTester,
    ...(s.kind === "custom"
      ? {
          custom: {
            doneRule: s.doneRule ?? "",
            proofs: s.proofs ?? [],
            review: s.reviewer === "automatic" ? "automatic" : s.reviewer === "builder" ? "builder" : "both",
            claimWindowS: s.claimWindowS ?? 7200,
            reviewWindowS: s.timeoutS ?? 43_200,
            device: s.device ?? "any",
            daily: s.daily ?? false,
          },
        }
      : {}),
  };
}

route("GET", "/api/campaigns", () => {
  const a = account();
  return {
    campaigns: db()
      .campaigns.filter((c) => c.builderId === a.id)
      .sort((x, y) => Date.parse(y.createdAt) - Date.parse(x.createdAt))
      .map(builderDto),
  };
});
route("POST", "/api/campaigns", (req) => {
  const a = account();
  if (a.role !== "builder") throw new MockHttpError(403, "forbidden", "Only builders can create campaigns.");
  const parsed = CreateCampaignBody.safeParse(req.body);
  if (!parsed.success) throw bad("invalid_request", "The campaign is not valid.", parsed.error.issues);
  const body = parsed.data;
  const steps = body.steps ?? templateStepsFor(body.template, RULES, body.demoClock);
  const appNodePubkey = body.appNodePubkey?.replace(/^0x/, "") ?? null;
  assertSteps(steps, { testers: body.testers, node: appNodePubkey });
  const rate = 0.00122651;
  const tags = pickTags(body.tags ?? [], refuse);
  const c: MCampaign = {
    id: liveUuid(),
    slug: slugify(body.title),
    template: body.template,
    title: body.title,
    appUrl: body.appUrl,
    appNodePubkey,
    ...(body.durationDays ? { durationDays: body.durationDays } : {}),
    status: "draft",
    ckbUsdRate: rate,
    testerCap: body.testers,
    clockSpeed: body.demoClock ? 3600 : 1,
    demo: body.demoClock,
    steps: steps.map((s, i) => makeStepFrom(s, i, rate, appNodePubkey === SAMPLE_MERCHANT_PUBKEY)),
    createdAt: new Date().toISOString(),
    publishedAt: null,
    closedAt: null,
    builderId: a.id,
    builderName: a.displayName,
    tranches: [],
    enrolled: [],
    listed: body.listed ?? false,
    minApproved: body.minApproved ?? 0,
    tags,
  };
  db().campaigns.push(c);
  return builderDto(c);
});
route("GET", "/api/campaigns/:id", (_r, p) => builderDto(ownCampaign(p.id!)));
route("PATCH", "/api/campaigns/:id", (req, p) => {
  const c = ownCampaign(p.id!);
  const b = req.body as Partial<{ listed: boolean; tags: string[]; minApproved: number; title: string; appUrl: string; appNodePubkey: string; testers: number; demoClock: boolean; durationDays: number; steps: StepInput[] }>;
  if (c.status !== "draft" && c.status !== "live" && c.status !== "funding") throw new MockHttpError(409, "not_draft", "This campaign can no longer be edited.");
  // Who can find it has nothing to do with the locked budget.
  if (c.status === "funding" && Object.keys(b).some((k) => k !== "listed" && k !== "tags" && k !== "minApproved")) throw new MockHttpError(409, "funding", "Change the budget first: that cancels the holds and makes the campaign editable again.");
  const tags = b.tags ? pickTags(b.tags, refuse) : (c.tags ?? []);
  const listed = b.listed ?? Boolean(c.listed);
  const minApproved = b.minApproved ?? c.minApproved ?? 0;
  if (listed !== Boolean(c.listed) || minApproved !== (c.minApproved ?? 0) || tags.join() !== (c.tags ?? []).join()) {
    Object.assign(c, { listed, tags, minApproved });
    if (c.hidden) c.changedAt = new Date().toISOString();
    if (c.status === "live") emitCampaign(c);
  }
  if (c.status === "funding") return builderDto(c);
  if (c.status === "live") {
    // Same rule as the server: only the wording of a live campaign changes.
    const locked = () => new MockHttpError(409, "live_locked", "Only the wording of a live campaign can change. To change prices, steps or places, close it and start a new one.");
    if ((b.testers !== undefined && b.testers !== c.testerCap) || (b.appUrl !== undefined && b.appUrl !== c.appUrl)) throw locked();
    const steps = b.steps ?? c.steps.map(stepInputOf);
    if (steps.length !== c.steps.length || steps.some((s, i) => s.kind !== c.steps[i]!.kind || s.maxPerTester !== c.steps[i]!.maxPerTester || s.priceUsd.toFixed(2) !== Number(c.steps[i]!.priceUsd).toFixed(2))) throw locked();
    if (checkStepPolicy({ title: b.title ?? c.title }).length) throw bad("policy_breach", "This title is not allowed on Proba.");
    assertSteps(steps, { testers: c.testerCap, node: c.appNodePubkey });
    steps.forEach((s, i) => {
      const step = c.steps[i]!;
      Object.assign(step, { title: s.title, instructions: s.instructions });
      if (s.custom) Object.assign(step, { doneRule: s.custom.doneRule, proofs: step.proofs!.map((p, j) => ({ ...p, label: s.custom!.proofs[j]!.label })) });
    });
    if (b.title !== undefined) c.title = b.title;
    if (c.hidden) c.changedAt = new Date().toISOString();
    return builderDto(c);
  }
  const node = b.appNodePubkey === undefined ? c.appNodePubkey : b.appNodePubkey ? b.appNodePubkey.replace(/^0x/, "") : null;
  if (b.steps) {
    assertSteps(b.steps, { testers: b.testers ?? c.testerCap, node });
    c.steps = b.steps.map((s, i) => makeStepFrom(s, i, c.ckbUsdRate, node === SAMPLE_MERCHANT_PUBKEY));
  }
  if (b.durationDays !== undefined) c.durationDays = b.durationDays;
  if (b.title !== undefined) c.title = b.title;
  if (b.appUrl !== undefined) c.appUrl = b.appUrl;
  c.appNodePubkey = node;
  if (b.testers !== undefined) c.testerCap = b.testers;
  if (b.demoClock !== undefined) {
    c.demo = b.demoClock;
    c.clockSpeed = b.demoClock ? 3600 : 1;
  }
  return builderDto(c);
});
route("POST", "/api/campaigns/:id/tranches", (req, p) => {
  const c = ownCampaign(p.id!);
  const count = Math.max(1, Math.min(10, Number((req.body as { count?: number }).count ?? 3)));
  const existing = c.tranches.filter((t) => t.status !== "cancelled" && t.status !== "expired" && t.status !== "failed");
  let per: bigint;
  if (existing.length === 0) per = totalPayoutBudget(c) / BigInt(count);
  else per = BigInt(existing[0]!.amountShannons);
  per = (per / 100_000_000n) * 100_000_000n;
  const created = Array.from({ length: count }, (_, i) => makeTranche(c.tranches.length + i, per, "requested"));
  c.tranches.push(...created);
  if (c.status === "draft") c.status = "funding";
  for (const t of created) publish({ type: "tranche.requested", campaignId: c.id, trancheId: t.id });
  return { tranches: created };
});
function releaseHolds(c: MCampaign, deleting: boolean) {
  if (c.status !== "draft" && c.status !== "funding") {
    throw new MockHttpError(409, "published", deleting ? "A published campaign cannot be deleted: testers joined it and its report stays public. Close it instead." : "A published campaign's budget cannot be changed; add tranches instead.");
  }
  for (const t of c.tranches) if (t.status === "requested" || t.status === "received") t.status = "cancelled";
  c.status = "draft";
}
route("POST", "/api/campaigns/:id/unfund", (_r, p) => {
  const c = ownCampaign(p.id!);
  releaseHolds(c, false);
  publish({ type: "campaign.updated", campaignId: c.id });
  return builderDto(c);
});
route("DELETE", "/api/campaigns/:id", (_r, p) => {
  const c = ownCampaign(p.id!);
  releaseHolds(c, true);
  db().campaigns.splice(db().campaigns.indexOf(c), 1);
  return { deleted: true };
});
route("POST", "/api/campaigns/:id/tranches/check", (_r, p) => ({ tranches: ownCampaign(p.id!).tranches }));
route("GET", "/api/me/custodial", () => ({ custodial: true, balanceShannons: "12400000000", entries: [] }));
route("POST", "/api/me/custodial", () => ({ ok: true }));
route("POST", "/api/campaigns/:id/publish", (req, p) => {
  const c = ownCampaign(p.id!);
  if ((req.body as { policyAttested?: boolean }).policyAttested !== true) throw bad("attestation_required", "Confirm the policy attestation to publish.");
  if (!c.tranches.some((t) => t.status === "received")) throw bad("not_funded", "Lock at least one tranche before publishing.");
  if (untested(c).length) throw conflict("app_not_tested", `Your app has not reached Proba yet for ${untested(c).join(", ")}. Send a test from it first.`);
  c.status = "live";
  c.publishedAt = new Date().toISOString();
  // On the real clock a campaign ends by itself; on the demo clock its builder ends it.
  c.closesAt = c.clockSpeed === 1 ? isoIn((c.durationDays ?? TEMPLATES[c.template].durationDays) * 86_400) : null;
  emitCampaign(c);
  return builderDto(c);
});
route("GET", "/api/campaigns/:id/review-queue", async (_r, p) => {
  const c = ownCampaign(p.id!);
  const order = (s: MSubmission) => (s.status === "pending_review" || s.status === "appealed" ? 0 : 1);
  const subs = db()
    .submissions.filter((s) => s.campaignId === c.id)
    .sort((x, y) => order(x) - order(y) || (order(x) === 0 ? Date.parse(x.createdAt) - Date.parse(y.createdAt) : Date.parse(y.decidedAt ?? y.createdAt) - Date.parse(x.decidedAt ?? x.createdAt)));
  return { submissions: await resolveAll(subs.map(withPayout)) };
});
const marksOf = (c: MCampaign) => (db().marks ?? []).filter((m) => db().submissions.some((s) => s.id === m.submissionId && s.campaignId === c.id));
route("GET", "/api/campaigns/:id/findings", (_r, p): FindingsDto => {
  const c = ownCampaign(p.id!);
  const subs = db().submissions.filter((s) => s.campaignId === c.id);
  return { findings: findingsOf(subs.map((s) => ({ ...s, proofs: s.proofs ?? null, reproducesSubmissionId: s.stepKind === "reproduction" ? s.occurrenceKey : null })), marksOf(c), c.steps, pseudonym), cut: false };
});
route("GET", "/api/campaigns/:id/marks", (_r, p) => ({ marks: marksOf(ownCampaign(p.id!)) }));
route("POST", "/api/submissions/:id/marks", (req, p) => {
  const s = db().submissions.find((x) => x.id === p.id);
  if (!s) throw notFound("Submission not found");
  ownCampaign(s.campaignId);
  const b = MarkBody.safeParse(req.body);
  if (!b.success) throw bad("validation", b.error.issues[0]!.message);
  const files = [s.evidenceDeleted ? null : s.evidenceUploadId, ...(s.proofs ?? []).flatMap((x) => (x.type === "recording" ? (x.files ?? []).map((f) => f.uploadId) : []))];
  if (!files.includes(b.data.uploadId)) throw bad("no_recording", "This submission has no such recording.");
  const m = { id: crypto.randomUUID(), submissionId: s.id, ...b.data, createdAt: new Date().toISOString() };
  db().marks = [...(db().marks ?? []), m];
  return m;
});
route("DELETE", "/api/submissions/:id/marks/:markId", (_r, p) => {
  const s = db().submissions.find((x) => x.id === p.id);
  if (!s) throw notFound("Submission not found");
  ownCampaign(s.campaignId);
  if (!db().marks?.some((m) => m.id === p.markId)) throw notFound("This moment is not marked any more");
  db().marks = db().marks!.filter((m) => m.id !== p.markId);
  return null;
});
route("POST", "/api/submissions/:id/approve", (_r, p) => {
  const s = db().submissions.find((x) => x.id === p.id);
  if (!s) throw notFound("Submission not found");
  const c = ownCampaign(s.campaignId);
  if (s.status !== "pending_review" && s.status !== "appealed") throw bad("already_decided", "This submission was already decided.");
  decide(s, c, "approved", "builder");
  return withPayout(s);
});
route("POST", "/api/submissions/:id/reject", (req, p) => {
  const s = db().submissions.find((x) => x.id === p.id);
  if (!s) throw notFound("Submission not found");
  const c = ownCampaign(s.campaignId);
  if (s.status !== "pending_review") throw bad("already_decided", "This submission was already decided.");
  const reason = (req.body as { reason?: string }).reason as SubmissionDto["reasonCode"];
  if (!reason) throw bad("invalid_request", "Pick a reason.");
  s.decisionNote = notePolicy((req.body as { note?: string }).note);
  decide(s, c, "rejected", "builder", reason);
  return withPayout(s);
});
const notePolicy = (note: string | undefined): string | null => {
  const violations = checkStepPolicy({ note: note ?? "" });
  if (violations.length) throw bad("policy_breach", violations[0]!.message, { violations });
  return note?.trim() || null;
};
route("POST", "/api/campaigns/:id/pause", (req, p) => {
  const c = ownCampaign(p.id!);
  if (c.status !== "live") throw conflict("not_live", "Only a live campaign can be paused.");
  const note = notePolicy((req.body as { note?: string }).note);
  if (c.pause) c.pause.note = note;
  else {
    const now = Date.now();
    c.pause = { since: new Date(now).toISOString(), note, endsAt: isoIn(PAUSE_MAX_S) };
    for (const cl of db().claims) {
      if (cl.campaignId !== c.id || cl.status !== "active") continue;
      cl.frozenLeftS = Math.round((Date.parse(cl.expiresAt) - now) / 1000);
      cl.expiresAt = isoIn(PAUSE_MAX_S + 3600);
    }
  }
  emitCampaign(c);
  return builderDto(c);
});
route("POST", "/api/campaigns/:id/resume", (_r, p) => {
  const c = ownCampaign(p.id!);
  if (c.status !== "live") throw conflict("not_live", "This campaign has ended.");
  if (c.pause && c.closesAt) c.closesAt = new Date(Date.parse(c.closesAt) + Date.now() - Date.parse(c.pause.since)).toISOString();
  c.pause = null;
  for (const cl of db().claims) {
    if (cl.campaignId !== c.id || cl.frozenLeftS == null) continue;
    cl.expiresAt = isoIn(Math.max(cl.frozenLeftS, RESUME_MIN_S));
    cl.frozenLeftS = null;
  }
  emitCampaign(c);
  return builderDto(c);
});
route("GET", "/api/campaigns/:id/problems", (_r, p): { problems: AppProblemDto[] } => {
  const c = ownCampaign(p.id!);
  return {
    problems: [...(c.problems ?? [])]
      .sort((x, y) => Date.parse(y.createdAt) - Date.parse(x.createdAt))
      .map(({ testerId, answer: _a, ...x }) => ({ ...x, stepTitle: c.steps.find((s) => s.id === x.stepId)?.title ?? "", tester: pseudonym(testerId) })),
  };
});
route("POST", "/api/campaigns/:id/problems/resolve", (req, p) => {
  const c = ownCampaign(p.id!);
  const answer = notePolicy((req.body as { note?: string }).note);
  const open = (c.problems ?? []).filter((x) => !x.resolvedAt);
  for (const x of open) Object.assign(x, { resolvedAt: new Date().toISOString(), answer });
  publish({ type: "campaign.problem", campaignId: c.id });
  return { resolved: open.length };
});
route("POST", "/api/claims/:id/problem", (req, p) => {
  const a = account();
  const claim = db().claims.find((x) => x.id === p.id && x.testerId === a.id);
  if (!claim) throw notFound("Claim not found");
  const body = req.body as ReportProblemBody;
  const c = campaignById(claim.campaignId);
  c.problems = (c.problems ?? []).filter((x) => x.stepId !== claim.stepId || x.testerId !== a.id);
  c.problems.push({ id: liveUuid(), stepId: claim.stepId, testerId: a.id, kind: body.kind, note: body.note, createdAt: new Date().toISOString(), resolvedAt: null, answer: null });
  publish({ type: "campaign.problem", campaignId: c.id });
  return {};
});

// ---------- Browser notifications: install.ts plays the browser's side ----------
route("GET", "/api/push/key", () => ({ key: config.push ? "BMockKeyMockKeyMockKeyMockKeyMockKeyMockKeyMockKeyMockKeyMockKeyMockKeyMockKeyMockKeyMoc" : null }));
route("POST", "/api/me/push", () => ({}));
route("DELETE", "/api/me/push", () => ({}));
route("POST", "/api/me/push/test", () => ({}));

route("POST", "/api/campaigns/:id/close", (_r, p) => {
  const c = ownCampaign(p.id!);
  closeCampaign(c);
  return builderDto(c);
});
function closeCampaign(c: MCampaign) {
  const pending = db().submissions.filter((s) => s.campaignId === c.id && (s.status === "pending_review" || s.status === "appealed")).length;
  // A rejection the tester can still appeal keeps the campaign open a little longer, as on the server.
  c.status = pending === 0 && appealsUntil(c) ? "closing" : "closed";
  c.closedAt = new Date().toISOString();
  if (c.status === "closing") {
    save();
    return emitCampaign(c);
  }
  // Keep one received tranche while submissions are still in review; cancel the rest.
  let keep = pending > 0 ? 1 : 0;
  for (const t of c.tranches) {
    if (t.status === "requested") t.status = "cancelled";
    else if (t.status === "received") {
      if (keep > 0) keep--;
      else {
        t.status = "cancelled";
        publish({ type: "tranche.cancelled", campaignId: c.id, trancheId: t.id });
      }
    }
  }
  // Refund the unused part of settled tranches to the builder.
  const b = budgetOf(c);
  const over = BigInt(b.settledShannons) - BigInt(b.paidShannons);
  if (over > 0n) {
    const refund: MPayout = {
      id: liveUuid(),
      kind: "refund",
      status: "ready",
      amountShannons: over.toString(),
      paymentHash: null,
      preimage: null,
      description: payoutDescription({ kind: "refund", campaignId: c.id, refId: liveUuid(), evidenceSha256: "0".repeat(64) }),
      campaignId: c.id,
      submissionId: null,
      approvedAt: new Date().toISOString(),
      firstSentAt: null,
      paidAt: null,
      attempts: 0,
      lastError: null,
      feeShannons: null,
      payeeAccountId: c.builderId,
    };
    db().payouts.push(refund);
    processPayout(refund, { delayMs: 900 });
  }
  publish({ type: "campaign.closed", campaignId: c.id });
}
route("POST", "/api/tranches/:id/refund-invoice", () => ({ ok: true }));

// ---------- Routes: reports ----------
function reportFor(c: MCampaign): ReportDto {
  const d = db();
  const subs = d.submissions.filter((s) => s.campaignId === c.id).sort((x, y) => Date.parse(x.createdAt) - Date.parse(y.createdAt));
  const rows = subs.map((s) => {
    const p = d.payouts.find((x) => x.submissionId === s.id && x.kind === "base");
    return {
      submissionId: s.id,
      stepTitle: s.stepTitle,
      stepKind: s.stepKind,
      tester: pseudonym(s.testerId),
      countryDeclared: s.countryDeclared,
      countryByIp: s.countryByIp,
      status: s.status,
      reason: s.reasonCode,
      appealOutcome: s.appeal?.status ?? null,
      appealedReason: s.appeal ? s.reasonCode : null,
      evidenceSha256: s.evidenceSha256,
      paymentHash: p?.status === "paid" ? p.paymentHash : null,
      preimage: p?.status === "paid" ? p.preimage : null,
      amountShannons: p?.status === "paid" ? p.amountShannons : null,
      submittedAt: s.createdAt,
      decidedAt: s.decidedAt,
      paidAt: p?.paidAt ?? null,
    };
  });
  const rejectionsByReason: Record<string, number> = {};
  for (const s of subs) if (s.status === "rejected" && s.reasonCode) rejectionsByReason[s.reasonCode] = (rejectionsByReason[s.reasonCode] ?? 0) + 1;
  const latencies = d.payouts
    .filter((p) => p.campaignId === c.id && p.status === "paid" && p.kind !== "refund" && p.paidAt)
    .map((p) => (Date.parse(p.paidAt!) - Date.parse(p.approvedAt)) / 1000)
    .sort((a, b) => a - b);
  const median = latencies.length ? (latencies.length % 2 ? latencies[(latencies.length - 1) / 2]! : (latencies[latencies.length / 2 - 1]! + latencies[latencies.length / 2]!) / 2) : null;
  const testersByCountry: Record<string, number> = {};
  for (const id of new Set(subs.map((s) => s.testerId))) {
    const cc = d.accounts.find((a) => a.id === id)?.country ?? "??";
    testersByCountry[cc] = (testersByCountry[cc] ?? 0) + 1;
  }
  const b = budgetOf(c);
  const approved = subs.filter((s) => s.status === "approved").length;
  const paidUsd = shannonsToUsd(BigInt(b.paidShannons), c.ckbUsdRate);
  return {
    campaign: { ...baseDto(c), builderName: c.builderName },
    metrics: {
      submitted: subs.length,
      approved,
      rejected: subs.filter((s) => s.status === "rejected").length,
      paid: rows.filter((r) => r.paidAt).length,
      rejectionsByReason,
      medianApprovalToPaySeconds: median,
      costPerVerifiedStepUsd: approved ? Math.round(((paidUsd * 1.2) / approved) * 100) / 100 : null,
      testersByCountry,
      trancheSummary: { locked: b.lockedShannons, settled: b.settledShannons, returned: b.returnedShannons },
      ownBrowserTesters: Object.values(c.flags ?? {}).filter((f) => f.ownBrowser).length,
    },
    rows,
    ledgerHead: { seq: d.ledger.seq + subs.length, hash: d.ledger.hash },
    generatedAt: new Date().toISOString(),
  };
}
function pseudonym(id: string): string {
  return `Tester ${id.slice(0, 4)}${id.slice(-2)}`;
}
function toCsv(r: ReportDto): string {
  // The same columns, in the same order, as the server's export.
  const head = ["submissionId", "stepTitle", "stepKind", "tester", "countryDeclared", "countryByIp", "status", "reason", "appealOutcome", "appealedReason", "evidenceSha256", "paymentHash", "preimage", "amountShannons", "submittedAt", "decidedAt", "paidAt"];
  const esc = (v: unknown) => {
    const s = v === null || v === undefined ? "" : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = r.rows.map((x) => [x.submissionId, x.stepTitle, x.stepKind, x.tester, x.countryDeclared, x.countryByIp, x.status, x.reason, x.appealOutcome, x.appealedReason, x.evidenceSha256, x.paymentHash, x.preimage, x.amountShannons, x.submittedAt, x.decidedAt, x.paidAt].map(esc).join(","));
  return [head.join(","), ...lines].join("\n") + "\n";
}
route("GET", "/api/campaigns/:id/report", (req, p) => {
  const c = campaignById(p.id!);
  const rep = reportFor(c);
  const fmt = req.query.get("format");
  if (fmt === "csv") return { __text: toCsv(rep), contentType: "text/csv" };
  if (fmt === "json") return { __text: JSON.stringify(rep, null, 2), contentType: "application/json" };
  return rep;
});

// ---------- Routes: the public list, reports and operators ----------
route("GET", "/api/market", (req) => market(MarketQuery.parse(Object.fromEntries(req.query))));
route("GET", "/api/me/market-watch", () => ({ watch: db().watches?.[account().id] ?? null }));
route("PUT", "/api/me/market-watch", (req) => {
  const watch = { filters: MarketFilters.parse(req.body ?? {}), since: new Date().toISOString() };
  (db().watches ??= {})[account().id] = watch;
  save();
  return { watch };
});
route("DELETE", "/api/me/market-watch", () => {
  delete db().watches?.[account().id];
  save();
  return { watch: null };
});
route("POST", "/api/c/:slug/report", (req, p) => {
  const c = db().campaigns.find((x) => x.slug === p.slug && x.status !== "draft" && x.status !== "funding");
  if (!c) throw notFound("Campaign not found");
  const body = ReportCampaignBody.safeParse(req.body);
  if (!body.success) throw bad("invalid_request", body.error.issues[0]!.message);
  if (c.status !== "live" && c.status !== "closing") throw conflict("not_live", "This campaign has ended.");
  if (c.builderId === db().sessionId) throw conflict("own_campaign", "This is your own campaign.");
  report(c, body.data.reason, body.data.note || null);
  return {};
});
const operator = () => {
  if (account().role !== "operator") throw new MockHttpError(403, "forbidden", "This needs an operator account.");
};
route("GET", "/api/ops/campaigns", () => (operator(), opsCampaigns()));
route("POST", "/api/ops/campaigns/:id/decide", (req, p) => {
  operator();
  const c = campaignById(p.id!);
  const parsed = OperatorCampaignBody.safeParse(req.body);
  if (!parsed.success) throw bad("invalid_request", parsed.error.issues[0]!.message);
  const { action, note } = parsed.data;
  const at = new Date().toISOString();
  if ((action === "hide" || action === "stop") && c.status !== "live") throw conflict("not_live", "This campaign is not live, so there is nothing to take down.");
  if (action === "show") Object.assign(c, { hidden: null, changedAt: null });
  else settleReports(c.id);
  if (action === "hide") Object.assign(c, { hidden: { at, note: note! }, changedAt: null });
  if (action === "stop") {
    closeCampaign(c);
    c.stopped = { at, note: note! };
  }
  emitCampaign(c);
  return opsCampaigns();
});
route("GET", "/api/ops/tags", () => (operator(), { tags: ownTags() }));
route("POST", "/api/ops/tags/:slug", (req, p) => {
  operator();
  const parsed = OperatorTagBody.safeParse(req.body);
  if (!parsed.success) throw bad("invalid_request", parsed.error.issues[0]!.message);
  decideTag(p.slug!, parsed.data, refuse);
  return { tags: ownTags() };
});

// ---------- Routes: tester ----------
route("GET", "/api/c/:slug", (_r, p) => {
  const c = db().campaigns.find((x) => x.slug === p.slug);
  if (!c || c.status === "draft") throw notFound("Campaign not found");
  return publicDto(c);
});
route("POST", "/api/campaigns/:id/enroll", (_r, p) => {
  const a = account();
  const c = campaignById(p.id!);
  if (c.enrolled.includes(a.id)) return { enrolled: true };
  if (isBlocked(c.builderId, a.id)) throw conflict("blocked", "This builder does not take you as a tester. Other campaigns are open to you.");
  if (c.status !== "live") throw bad("not_live", "This campaign is not live.");
  if (c.pause) throw conflict("paused", "This campaign is paused. Come back a little later.");
  const tooFew = c.gone?.[a.id] ? null : tooFewApproved(c.minApproved ?? 0, trackRecord(a.id).approved);
  if (tooFew) throw conflict("too_few_approved", tooFew);
  if (runOver(c, a.id)) throw conflict("run_over", "You were away from this test for three days, so your place went to somebody else. Google counts 14 days in a row, so a run cannot be picked up again.");
  if ((isPlayRun(c) && !slotsLeft(c)) || !makeRoom(c)) throw new MockHttpError(409, "campaign_full", "Campaign full.");
  join(c, a.id);
  emitCampaign(c);
  return { id: liveUuid(), campaignId: c.id, status: "active", createdAt: new Date().toISOString() };
});
route("POST", "/api/claims", (req) => {
  const a = account();
  const { stepId, occurrenceKey, device } = req.body as { stepId: string; occurrenceKey?: string; device?: string };
  const { c, step } = stepOf(stepId);
  if (c.gone?.[a.id]) throw conflict("place_lost", "Your place went to somebody else after a day without a step. Join again while there is a place.");
  if (!c.enrolled.includes(a.id)) throw new MockHttpError(403, "not_enrolled", "Join this campaign first.");
  if (c.status !== "live") throw bad("not_live", "This campaign is not live.");
  const existing = db().claims.find((cl) => cl.stepId === stepId && cl.testerId === a.id && cl.status === "active");
  if (existing) {
    return claimDto(existing);
  }
  if (c.pause) throw conflict("paused", "This campaign is paused. You can start this step when it goes on.");
  const why = isPlayRun(c) ? playBlocked(c, step, a.id) : null;
  if (why) throw conflict(`play_${why}`, PLAY_BLOCKED_WORDS[why]);
  if (outOfTries(stepId, a.id)) throw conflict("no_tries", "You have used every try for this answer, so this step is closed for you.");
  if (step.device && step.device !== "any" && device !== step.device) throw conflict("wrong_device", `This step is for ${step.device === "phone" ? "phones" : "computers"} only.`);
  const begun = (step.kind === "daily_open" || step.daily) && db().submissions.some((s) => s.stepId === stepId && s.testerId === a.id);
  if (isBlocked(c.builderId, a.id) && !begun) throw conflict("blocked", "This builder takes no new steps from you. What you handed in is still decided and paid.");
  if (tooManyOpen(a.id)) throw conflict("too_many_open", `You have ${MAX_OPEN_STEPS} steps running. Hand one in or stop one first.`);
  if (BigInt(budgetOf(c).availableShannons) < BigInt(step.payoutShannons)) throw new MockHttpError(409, "budget", "No unreserved budget left.");
  const { again } = triesOf(c, step, a.id, occurrenceKey ?? null);
  if (again) throw conflict("try_later", `You started this step ${MAX_STARTS} times without handing it in. Your tasks page shows when you can start it again.`, { at: again });
  // Starting again takes the place of a try whose time ran out.
  for (const cl of db().claims) if (cl.stepId === stepId && cl.testerId === a.id && cl.status === "expired") cl.status = "released";
  const claim = { id: liveUuid(), stepId, occurrenceKey: occurrenceKey ?? "once", sessionCode: sessionCode(), status: "active" as const, startedAt: new Date().toISOString(), reservedShannons: step.payoutShannons, expiresAt: isoIn(step.claimWindowS ?? 7200), wrongAnswers: 0, campaignId: c.id, testerId: a.id };
  db().claims.push(claim);
  if (confirmProof(step.proofs)) setTimeout(() => void appConfirms(claim.id), APP_TAKES_MS);
  return claimDto(claim);
});
route("POST", "/api/claims/:id/stop", (_r, p) => {
  const claim = db().claims.find((cl) => cl.id === p.id && cl.testerId === account().id);
  if (!claim) throw notFound("Claim not found");
  if (claim.status !== "active") throw conflict("claim_not_active", claim.status === "submitted" ? "You already handed this step in." : "This step is not running any more.");
  Object.assign(claim, { status: "released", expiresAt: new Date().toISOString(), frozenLeftS: null });
  emitCampaign(campaignById(claim.campaignId));
  return claimDto(claim);
});
const playCampaign = (c: MCampaign): MCampaign => {
  if (!isPlayRun(c)) throw notFound("Campaign not found");
  return c;
};
const runOf = (c: MCampaign) => playRun(playCampaign(c), pseudonym, c.builderId === account().id);
route("GET", "/api/campaigns/:id/play", (_r, p) => runOf(ownCampaign(p.id!)));
route("POST", "/api/campaigns/:id/play/added", (req, p) => {
  const c = playCampaign(ownCampaign(p.id!));
  const b = PlayAddedBody.safeParse(req.body);
  if (!b.success) throw bad("validation", b.error.issues[0]!.message);
  markAdded(c, b.data.testers, b.data.added);
  emitCampaign(c);
  return runOf(c);
});
route("POST", "/api/campaigns/:id/play/email", (req, p) => {
  const c = playCampaign(campaignById(p.id!));
  const a = account();
  const b = PlayEmailBody.safeParse(req.body);
  if (!b.success) throw bad("validation", b.error.issues[0]!.message);
  if (!c.enrolled.includes(a.id)) throw conflict("not_joined", "Join this campaign first.");
  const no = giveEmail(c, a.id, b.data.email);
  if (no) throw conflict(no.code, no.message);
  emitCampaign(c);
  return {};
});
route("POST", "/api/campaigns/:id/approve", (req, p): ApproveManyDto => {
  const c = ownCampaign(p.id!);
  const b = ApproveManyBody.safeParse(req.body);
  if (!b.success) throw bad("validation", b.error.issues[0]!.message);
  const subs = db().submissions.filter((s) => s.campaignId === c.id && b.data.submissionIds.includes(s.id));
  const open = subs.filter((s) => s.status === "pending_review");
  for (const s of open) decide(s, c, "approved", "builder");
  return { approved: open.length, skipped: b.data.submissionIds.length - open.length };
});
route("GET", "/api/campaigns/:id/testers", (_r, p) => ({ testers: campaignTesters(ownCampaign(p.id!), pseudonym) }));
route("POST", "/api/campaigns/:id/testers/:testerId/block", (req, p) => {
  const c = ownCampaign(p.id!);
  const note = (req.body as { note?: string }).note?.trim() || null;
  const old = (db().blocks ??= []).find((b) => b.builderId === c.builderId && b.testerId === p.testerId);
  if (old) old.note = note;
  else db().blocks!.push({ builderId: c.builderId, testerId: p.testerId!, note, at: new Date().toISOString() });
  emitCampaign(c);
  return {};
});
route("DELETE", "/api/campaigns/:id/testers/:testerId/block", (_r, p) => {
  const c = ownCampaign(p.id!);
  db().blocks = (db().blocks ?? []).filter((b) => b.builderId !== c.builderId || b.testerId !== p.testerId);
  emitCampaign(c);
  return {};
});
route("GET", "/api/claims/:id", (_r, p) => {
  const claim = db().claims.find((cl) => cl.id === p.id && cl.testerId === account().id);
  if (!claim) throw notFound("Claim not found");
  return claimDto(claim);
});

// ---------- The app's own server, played by the mock ----------
/** How long the tester takes in the app. `mock-app=silent` keeps the app quiet. */
const APP_TAKES_MS = 9_000;

function appCalled(c: MCampaign, event: string, code: string, status: "confirmed" | "test_received") {
  const at = new Date().toISOString();
  c.app ??= { key: `proba_testnet_${liveRandomHex(32)}`, madeAt: at, tests: {}, calls: [] };
  if (status === "test_received") c.app.tests[event] = at;
  c.app.calls = [{ at, ok: true, result: status, message: status === "confirmed" ? "Counted." : "The test arrived and its signature is right.", code, event }, ...c.app.calls].slice(0, 10);
  save();
  publish({ type: "campaign.app_called", campaignId: c.id });
  if (status === "test_received") emitCampaign(c);
}
async function appConfirms(claimId: string): Promise<void> {
  const claim = db().claims.find((x) => x.id === claimId);
  if (!claim || claim.status !== "active" || claim.confirmation || config.appSilent) return;
  const { c, step } = stepOf(claim.stepId);
  const event = confirmProof(step.proofs)!.event;
  claim.confirmation = { event, at: new Date().toISOString(), signature: liveRandomHex(32) };
  appCalled(c, event, claim.sessionCode, "confirmed");
  publish({ type: "claim.confirmed", campaignId: c.id, claimId, testerId: claim.testerId });
  if (appFinishes(step.proofs)) {
    const { stored, sha256 } = await readProofs(claim, step, [{ id: step.proofs![0]!.id }]);
    handedIn(claim, c, step, { evidenceSha256: sha256, proofs: stored, url: null, durationS: null, form: {} });
    save();
  }
}
route("GET", "/api/campaigns/:id/app-link", (_r, p): AppLinkDto => {
  const c = ownCampaign(p.id!);
  return {
    url: `${location.origin}/api/app/confirm/${c.id}`,
    keyMadeAt: c.app?.madeAt ?? null,
    events: campaignEvents(c.steps).map((e) => ({ event: e.event, stepTitle: e.title, testedAt: c.app?.tests[e.event] ?? null })),
    calls: c.app?.calls ?? [],
  };
});
route("POST", "/api/campaigns/:id/app-key", (req, p) => {
  const c = ownCampaign(p.id!);
  if (!c.app || (req.body as { replace?: boolean }).replace) {
    c.app = { key: `proba_testnet_${liveRandomHex(32)}`, madeAt: new Date().toISOString(), tests: c.status === "live" ? (c.app?.tests ?? {}) : {}, calls: c.app?.calls ?? [] };
    emitCampaign(c);
    // The builder pastes the code and tries each event.
    if (!config.appSilent) untested(c).forEach((event, i) => setTimeout(() => appCalled(c, event, "TEST00", "test_received"), APP_TAKES_MS + i * 4000));
  }
  return { key: c.app.key };
});

const uploads = new Map<string, { sha256: string; bytes: number; durationS: number | null; url: string; claimId: string; mime: string; width?: number; height?: number }>();
/** Large files arrive in parts, as on the server; what has arrived stays when an upload stops. */
const arriving = new Map<string, { claimId: string; bytes: number; sha256: string; proof?: string; durationS?: number; parts: Blob[]; received: number }>();
export async function handleParts(method: string, claimId: string, id: string | null, action: string | null, query: URLSearchParams, blob: Blob): Promise<MockResponse> {
  if (!id) {
    const b = JSON.parse(await blob.text()) as { bytes: number; sha256: string; proof?: string; durationS?: number };
    let found = [...arriving].find(([, a]) => a.claimId === claimId && a.sha256 === b.sha256 && a.proof === b.proof);
    if (!found) arriving.set((found = [liveUuid(), { ...b, claimId, parts: [], received: 0 }])[0], found[1]);
    return { status: 200, json: { uploadId: found[0], received: found[1].received, partBytes: UPLOAD_PART_BYTES } };
  }
  const a = arriving.get(id);
  if (!a) return { status: 404, json: { error: { code: "upload_gone", message: "This upload is no longer open. Start it again." } } };
  if (method === "PUT") {
    if (Number(query.get("offset")) !== a.received) return { status: 409, json: { error: { code: "wrong_offset", message: "Another part is expected.", details: { received: a.received } } } };
    a.parts.push(blob);
    a.received += blob.size;
    return { status: 200, json: { uploadId: id, received: a.received, partBytes: UPLOAD_PART_BYTES } };
  }
  if (action !== "finish") return { status: 404, json: { error: { code: "not_found", message: "Not found" } } };
  arriving.delete(id);
  return handleEvidence(claimId, new Blob(a.parts, { type: "video/webm" }), a.durationS === undefined ? null : String(a.durationS), a.proof ?? null);
}
export async function handleEvidence(claimId: string, blob: Blob, durationHeader: string | null, proofId: string | null): Promise<MockResponse> {
  try {
    account();
  } catch {
    return { status: 401, json: { error: { code: "unauthorized", message: "Sign in to continue." } } };
  }
  const claim = db().claims.find((c) => c.id === claimId);
  if (!claim) return { status: 404, json: { error: { code: "not_found", message: "Claim not found" } } };
  const { step } = stepOf(claim.stepId);
  const durationS = durationHeader ? Number(durationHeader) : null;
  const proof = step.proofs?.find((p) => p.id === proofId);
  if (step.kind === "custom" && proof?.type !== "recording" && proof?.type !== "screenshot") return { status: 400, json: { error: { code: "no_file", message: "This step takes no file here." } } };
  if (proof?.type === "screenshot") {
    const img = cleanImage(new Uint8Array(await blob.arrayBuffer()));
    if (!img) return { status: 400, json: { error: { code: "not_an_image", message: "This file is not a picture Proba can read. Use a PNG, JPEG or WebP." } } };
    const uploadId = liveUuid();
    const url = URL.createObjectURL(blob);
    liveBlobs.add(url);
    const up = { sha256: await sha256HexOf(img.bytes), bytes: img.bytes.length, durationS: null, url, claimId, mime: IMAGE_MIME[img.format], width: img.width, height: img.height };
    uploads.set(uploadId, up);
    return { status: 200, json: { uploadId, sha256: up.sha256, bytes: up.bytes, durationS: null } };
  }
  const rule = proof?.type === "recording" ? proof : STEP_RULES[step.kind].recording;
  const wrongLength = rule && durationS !== null ? lengthProblem(durationS, rule) : null;
  if (wrongLength) return { status: 400, json: { error: { code: "duration_out_of_range", message: wrongLength } } };
  const sha256 = await sha256HexOf(new Uint8Array(await blob.arrayBuffer()));
  const uploadId = liveUuid();
  const url = URL.createObjectURL(blob);
  liveBlobs.add(url);
  uploads.set(uploadId, { sha256, bytes: blob.size, durationS, url, claimId, mime: blob.type });
  return { status: 200, json: { uploadId, sha256, bytes: blob.size, durationS } };
}

type MClaimRow = ReturnType<typeof db>["claims"][number];
/** A wrong answer uses a try; the last one closes the step for this tester, as on the server. */
function refuseAnswer(claim: MClaimRow, p: ProofConfig, why: string): never {
  claim.wrongAnswers = (claim.wrongAnswers ?? 0) + 1;
  const left = MAX_WRONG_ANSWERS - claim.wrongAnswers;
  if (left <= 0) claim.status = "released";
  save();
  if (left <= 0) throw conflict("no_tries", "You have used every try for this answer, so this step is closed for you.");
  throw bad("wrong_answer", `${p.label}: ${why} You have ${left} ${left === 1 ? "try" : "tries"} left.`, { proof: p.id, triesLeft: left });
}
async function readProofs(claim: MClaimRow, step: StepDto, handed: SubmittedProof[]) {
  const parts: EvidencePart[] = [];
  const stored: SubmittedProofDto[] = [];
  let durationS: number | null = null;
  let url: string | null = null;
  for (const p of step.proofs ?? []) {
    const h = handed.find((x) => x.id === p.id);
    const missing = () => bad("proof_missing", `${p.label}: this proof is still missing (${proofSummary(p).toLowerCase()}).`, { proof: p.id });
    const base = { id: p.id, type: p.type, label: p.label };
    if (p.type === "recording") {
      const up = uploads.get(h?.uploadIds?.[0] ?? "");
      if (!up) throw missing();
      durationS = (durationS ?? 0) + (up.durationS ?? 0);
      url ??= up.url;
      parts.push({ id: p.id, type: p.type, sha256: [up.sha256] });
      stored.push({ ...base, files: [{ uploadId: h!.uploadIds![0]!, url: up.url, mime: up.mime, sha256: up.sha256, durationS: up.durationS, deleted: null }], checks: [{ ok: true, note: `${Math.round(up.durationS ?? 0)} seconds long` }] });
    } else if (p.type === "screenshot") {
      const ids = h?.uploadIds ?? [];
      const ups = ids.flatMap((id) => uploads.get(id) ?? []);
      if (ups.length < p.min || ups.length > p.max) throw missing();
      parts.push({ id: p.id, type: p.type, sha256: ups.map((u) => u.sha256) });
      stored.push({
        ...base,
        files: ups.map((u, i) => ({ uploadId: ids[i]!, url: u.url, mime: u.mime, sha256: u.sha256, durationS: null, width: u.width, height: u.height, deleted: null })),
        checks: [{ ok: true, note: `${ups.length} ${ups.length === 1 ? "picture" : "pictures"}, saved without location or camera details` }],
      });
    } else if (p.type === "payment") {
      const known = h?.payment ? db().appInvoices[h.payment.invoice] : undefined;
      if (!h?.payment || !known) throw missing();
      const paid = normalisePaymentProof(h.payment);
      if (known.preimage !== paid.preimage) throw bad("payment_not_verified", "The payment proof does not match the app's invoice.", { proof: p.id });
      parts.push({ id: p.id, type: p.type, ...paid });
      stored.push({ ...base, payment: { ...paid, paymentHash: known.paymentHash, amountShannons: known.amountShannons, description: `Order 12 ${claim.sessionCode}` }, checks: [{ ok: true, note: "Paid to the app's node" }, { ok: true, note: "Made for this tester's claim" }] });
    } else if (p.type === "confirm") {
      if (!claim.confirmation) throw bad("not_confirmed", `${p.label}: the app has not told Proba yet. Finish it in the app, opened from this step.`, { proof: p.id });
      parts.push({ id: p.id, type: "confirm", ...claim.confirmation });
      stored.push({ ...base, confirm: { event: p.event, at: claim.confirmation.at, note: null }, checks: [{ ok: true, note: "Your app confirmed it with a signed message" }] });
    } else {
      const value = h?.text?.trim() ?? "";
      if (!value) throw missing();
      const why = p.type === "link" ? linkProblem(p, value) : answerProblem(p, value);
      const used = p.type === "text" && p.format === "codes" && db().submissions.some((s) => s.stepId === step.id && s.proofs?.some((x) => x.id === p.id && normaliseAnswer(x.text ?? "") === normaliseAnswer(value)));
      if ((why || used) && p.type === "text" && (p.format === "list" || p.format === "codes")) refuseAnswer(claim, p, used ? "That code was already used." : why!);
      if (why) throw bad("wrong_format", `${p.label}: ${why}`, { proof: p.id });
      parts.push({ id: p.id, type: p.type, value });
      stored.push({ ...base, text: value, checks: p.type === "text" && p.format === "free" ? [] : [{ ok: true, note: p.type === "link" ? "A full web address; Proba did not open it" : p.format === "codes" ? "One of your codes, used once" : "Has the right form" }] });
    }
  }
  return { stored, durationS, url, sha256: await customEvidenceSha256(claim.id, parts) };
}

route("POST", "/api/claims/:id/submit", async (req, p) => {
  const a = account();
  const claim = db().claims.find((c) => c.id === p.id && c.testerId === a.id);
  if (!claim) throw notFound("Claim not found");
  const late = claim.status !== "active";
  if (late && lateClaim(stepOf(claim.stepId).c, stepOf(claim.stepId).step, a.id)?.id !== claim.id) throw bad("claim_expired", "This step's reservation is no longer active.");
  const body = req.body as { uploadId?: string; evidenceSha256: string; durationS?: number; form?: Record<string, unknown>; payoutInvoice: string; paymentProof?: { invoice: string; preimage: string }; attestation?: string; proofs?: SubmittedProof[] };
  if (!body.payoutInvoice?.startsWith("fibt")) throw bad("wrong_network", "This invoice is for another network.");
  const { c, step } = stepOf(claim.stepId);
  const handed = step.kind === "custom" ? await readProofs(claim, step, body.proofs ?? []) : null;
  if (handed && handed.sha256 !== body.evidenceSha256) throw bad("hash_mismatch", "The evidence hash does not match the proofs.");
  let url: string | null = handed?.url ?? null;
  if (body.uploadId) {
    const up = uploads.get(body.uploadId);
    if (!up || up.sha256 !== body.evidenceSha256) throw bad("hash_mismatch", "The upload does not match its hash.");
    url = up.url;
  }
  if (step.kind === "make_payment") {
    const proof = body.paymentProof;
    const inv = proof ? db().appInvoices[proof.invoice] : undefined;
    if (!proof || !inv || inv.preimage !== proof.preimage) throw bad("invalid_proof", "The payment proof does not match the app's invoice.");
  }
  return withPayout(handedIn(claim, c, step, { evidenceSha256: body.evidenceSha256, proofs: handed?.stored ?? null, url, durationS: handed?.durationS ?? body.durationS ?? null, form: body.form ?? {}, lateByS: late ? Math.max(1, Math.floor((Date.now() - Date.parse(claim.expiresAt)) / 1000)) : null }));
});
function handedIn(claim: MClaimRow, c: MCampaign, step: StepDto, e: { evidenceSha256: string; proofs: SubmittedProofDto[] | null; url: string | null; durationS: number | null; form: Record<string, unknown>; lateByS?: number | null }): MSubmission {
  const a = db().accounts.find((x) => x.id === claim.testerId)!;
  const duplicate = db().submissions.some((s) => s.evidenceSha256 === e.evidenceSha256);
  // The builder looks at late work, whatever the step's own rule.
  const late = e.lateByS != null;
  const automatic = !late && step.reviewer === "automatic";
  const timeout = step.timeoutS ?? (late ? LATE_REVIEW_S : null);
  const rules = rulesOfStep(step);
  const s: MSubmission = {
    id: liveUuid(),
    claimId: claim.id,
    campaignId: c.id,
    stepId: step.id,
    stepKind: step.kind,
    stepTitle: step.title,
    occurrenceKey: claim.occurrenceKey,
    testerId: a.id,
    testerName: a.displayName,
    status: "pending_review",
    decidedBy: null,
    reasonCode: null,
    evidenceSha256: e.evidenceSha256,
    evidenceUrl: e.url,
    evidenceDeleted: null,
    durationS: e.durationS,
    form: e.form,
    sessionCode: claim.sessionCode,
    reviewDueAt: timeout ? new Date(Date.now() + (timeout * 1000) / Math.max(1, c.clockSpeed)).toISOString() : null,
    createdAt: new Date().toISOString(),
    decidedAt: null,
    payout: null,
    appeal: null,
    proofs: e.proofs,
    doneRule: step.doneRule ?? null,
    rules: late ? { ...rules, reviewer: "builder", timeoutS: timeout, disputeRule: rules.disputeRule === "none" ? "one_appeal_operator" : rules.disputeRule } : rules,
    lateByS: e.lateByS ?? null,
    countryDeclared: a.country,
    countryByIp: a.country,
  };
  claim.status = "submitted";
  db().submissions.push(s);
  publish({ type: "submission.created", campaignId: c.id, submissionId: s.id, testerId: a.id, status: s.status });
  if (duplicate) decide(s, c, "rejected", "automatic", "duplicate_evidence");
  else if (automatic) decide(s, c, "approved", "automatic");
  return s;
}
route("POST", "/api/claims/:id/payment-invoice", async (_r, p) => {
  const a = account();
  const claim = db().claims.find((c) => c.id === p.id && c.testerId === a.id);
  if (!claim) throw notFound("Claim not found");
  const { c } = stepOf(claim.stepId);
  const existing = Object.entries(db().appInvoices).find(([, v]) => v.claimId === claim.id);
  const sample = c.appNodePubkey === SAMPLE_MERCHANT_PUBKEY;
  if (!sample) throw conflict("app_issues_invoices", "This app issues its own invoices: pay inside the app, then paste the invoice and preimage.");
  if (existing && !config.wrongNetwork) return { invoice: existing[0], amountShannons: existing[1].amountShannons, sampleMerchant: sample, payeeName: sample ? "Proba sample merchant" : c.title };
  const preimage = `0x${liveRandomHex(32)}`;
  const paymentHash = `0x${await sha256HexOf(hexToBytes(preimage))}`;
  const invoice = fakeInvoice(config.wrongNetwork ? "fibb" : "fibt");
  const amountShannons = "4000000000";
  db().appInvoices[invoice] = { preimage, paymentHash, claimId: claim.id, amountShannons };
  return { invoice, amountShannons, sampleMerchant: sample, payeeName: sample ? "Proba sample merchant" : c.title };
});
/** A partner app's invoice: any text with the right prefix is one, and its preimage is the text's own hash. */
route("POST", "/api/claims/:id/payment-check", async (req, p) => {
  const a = account();
  const claim = db().claims.find((c) => c.id === p.id && c.testerId === a.id);
  if (!claim) throw notFound("Claim not found");
  const { invoice, preimage } = req.body as { invoice: string; preimage?: string };
  const refuse = (why: string, message: string) => bad("payment_not_verified", message, { why });
  if (/^fibb/i.test(invoice)) throw refuse("wrong_network", "This is a mainnet invoice, and this campaign runs on testnet. Switch the app to testnet and pay a new invoice there.");
  if (!/^fibt/i.test(invoice)) throw refuse("not_an_invoice", 'That is not a Fiber invoice. Copy the whole text from the app: it starts with "fibt".');
  const expected = `0x${await sha256HexOf(invoice)}`;
  if (preimage && preimage.replace(/^0x/, "").toLowerCase() !== expected.slice(2)) throw refuse("wrong_preimage", "The preimage does not match this invoice, so the payment is not proven. Copy both from the same payment.");
  const known = (db().appInvoices[invoice] ??= { preimage: expected, paymentHash: `0x${await sha256HexOf(hexToBytes(expected))}`, claimId: claim.id, amountShannons: "4000000000" });
  save();
  return { amountShannons: known.amountShannons, paymentHash: known.paymentHash, expiresAt: isoIn(3600), expired: /expired/i.test(invoice), paid: Boolean(preimage) };
});
route("GET", "/api/app-nodes/:pubkey", (_r, p) => {
  const pubkey = p.pubkey!.replace(/^0x/, "").toLowerCase();
  const sampleMerchant = pubkey === SAMPLE_MERCHANT_PUBKEY;
  const known = sampleMerchant || pubkey.endsWith("ab");
  return { pubkey, sampleMerchant, announced: known, name: null, publicChannels: known ? 2 : 0, hubChannel: sampleMerchant };
});
route("POST", "/api/claims/:id/attest", async (_r, p) => {
  const a = account();
  const claim = db().claims.find((c) => c.id === p.id && c.testerId === a.id);
  if (!claim) throw notFound("Claim not found");
  const day = Number(claim.occurrenceKey.replace(/^d/, "")) || 1;
  const payload = { simulated: true, tester: a.id, campaign: claim.campaignId, day, nonce: liveRandomHex(12), verdict: "MEETS_DEVICE_INTEGRITY" };
  const token = `sim.${btoa(JSON.stringify(payload))}`;
  return { token, evidenceSha256: await sha256HexOf(token), day, simulated: true };
});
route("POST", "/api/submissions/:id/appeal", (req, p) => {
  const a = account();
  const s = db().submissions.find((x) => x.id === p.id && x.testerId === a.id);
  if (!s) throw notFound("Submission not found");
  if (s.status !== "rejected") throw bad("not_rejected", "Only rejected steps can be appealed.");
  if (s.appeal) throw bad("already_appealed", "This step was already appealed once.");
  if (campaignById(s.campaignId).status === "closed") throw conflict("campaign_closed", "This campaign is closed.");
  if (s.decidedBy === "automatic") throw conflict("appeal_not_allowed", "Duplicate evidence cannot be appealed.");
  const { disputeRule } = s.rules;
  if (s.evidenceDeleted && disputeRule === "one_appeal_operator") throw conflict("evidence_deleted", "The recording for this step was deleted, so the decision can no longer be appealed.");
  if (disputeRule === "none") throw bad("no_appeal", "This step has no appeal.");
  const route = disputeRule === "one_appeal_reproduction" ? "reproduction" : "operator";
  if (!s.appealUntil && BigInt(budgetOf(campaignById(s.campaignId)).availableShannons) < BigInt(campaignById(s.campaignId).steps.find((x) => x.id === s.stepId)!.payoutShannons)) throw conflict("budget_exhausted", "The time to appeal is over, and the money for this step went on to other testers.");
  s.status = "appealed";
  s.appealUntil = null;
  s.appeal = { status: "open", dueAt: isoIn(48 * 3600), route, note: (req.body as { note: string }).note };
  publish({ type: "submission.decided", campaignId: s.campaignId, submissionId: s.id, testerId: a.id, status: s.status });
  return withPayout(s);
});

// ---------- Routes: ops ----------
function opsAppeal(s: MSubmission): OpsAppealDto {
  const a = s.appeal!;
  return {
    id: `appeal-${s.id}`,
    status: a.status as OpsAppealDto["status"],
    route: a.route as OpsAppealDto["route"],
    note: a.note,
    decisionNote: a.decisionNote ?? null,
    dueAt: a.dueAt,
    createdAt: s.decidedAt ?? s.createdAt,
    resolvedAt: a.status === "open" ? null : (s.decidedAt ?? null),
    campaignId: s.campaignId,
    campaignTitle: campaignById(s.campaignId).title,
    submission: { ...withPayout(s), decisionNote: s.decisionNote ?? null, reproducesSubmissionId: null },
  };
}
route("GET", "/api/ops/appeals", async (req) => {
  const status = req.query.get("status") ?? "open";
  const subs = db().submissions.filter((s) => s.appeal && s.appeal.route === "operator" && (status === "all" || s.appeal.status === status));
  const appeals = subs.map(opsAppeal).sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt));
  // As the review queue does: fixture recordings play the generated sample clip.
  const resolved = await resolveAll(appeals.map((a) => a.submission));
  return { appeals: appeals.map((a, i) => ({ ...a, submission: { ...a.submission, evidenceUrl: resolved[i]!.evidenceUrl } })) };
});
route("POST", "/api/ops/appeals/:id/decide", (req, p) => {
  const s = db().submissions.find((x) => `appeal-${x.id}` === p.id && x.appeal);
  if (!s || !s.appeal) throw notFound("Appeal not found");
  const body = req.body as { decision?: "uphold" | "overturn"; note?: string };
  if (s.appeal.status !== "open") throw bad("already_decided", "This appeal was already decided.");
  const c = campaignById(s.campaignId);
  if (body.decision === "overturn") decide(s, c, "approved", "operator");
  else {
    s.status = "rejected";
    s.decidedAt = new Date().toISOString();
    s.appeal = { ...s.appeal, status: "upheld" };
    save();
  }
  s.appeal = { ...s.appeal!, decisionNote: body.note ?? null };
  save();
  return { ...withPayout(s), decisionNote: s.decisionNote ?? null, reproducesSubmissionId: null };
});
// Recordings: the mock has one upload per submission, so a submission's id doubles as its upload id.
const hasRecording = (s: MSubmission) => Boolean(s.evidenceUrl || s.evidenceDeleted);
function deleteRecording(s: MSubmission): boolean {
  if (s.evidenceDeleted) return false;
  s.evidenceUrl = null;
  s.evidenceDeleted = { at: new Date().toISOString(), reason: "request" };
  for (const f of s.proofs?.flatMap((x) => x.files ?? []) ?? []) Object.assign(f, { url: null, deleted: s.evidenceDeleted });
  save();
  return true;
}
function opsEvidence(s: MSubmission): OpsEvidenceDto {
  return {
    uploadId: s.id,
    sha256: s.evidenceSha256,
    picture: s.proofs?.some((p) => p.type === "screenshot") ?? false,
    campaignId: s.campaignId,
    campaignTitle: campaignById(s.campaignId).title,
    stepTitle: s.stepTitle,
    stepKind: s.stepKind,
    tester: pseudonym(s.testerId),
    uploadedAt: s.createdAt,
    submissionId: s.id,
    submittedAt: s.createdAt,
    submissionStatus: s.status,
    underReview: s.status === "pending_review" || s.status === "appealed" || s.appeal?.status === "open",
    deletedAt: s.evidenceDeleted?.at ?? null,
    deletedReason: s.evidenceDeleted?.reason ?? null,
  };
}
route("GET", "/api/ops/evidence", (req) => {
  const hash = (req.query.get("sha256") ?? "").trim().toLowerCase().replace(/^0x/, "");
  if (!/^[0-9a-f]{64}$/.test(hash)) throw bad("invalid_hash", "An evidence hash is 64 hexadecimal characters.");
  const matches = db().submissions.filter((s) => s.evidenceSha256 === hash);
  const recordings = matches.filter(hasRecording).map(opsEvidence);
  if (recordings.length === 0) {
    throw notFound(matches.length ? "This hash belongs to a step without a recording (a payment or a daily open). There is nothing to delete." : "No recording has this evidence hash.");
  }
  return { recordings };
});
route("DELETE", "/api/ops/evidence/:id", (_r, p) => {
  const s = db().submissions.find((x) => x.id === p.id && hasRecording(x));
  if (!s) throw notFound("Recording not found");
  return { deleted: deleteRecording(s), recording: opsEvidence(s) };
});
route("DELETE", "/api/evidence/:id", (_r, p) => {
  uploads.delete(p.id!);
  return {};
});
route("DELETE", "/api/me/submissions/:id/recording", (_r, p) => {
  const s = db().submissions.find((x) => x.id === p.id && x.testerId === account().id);
  if (!s) throw notFound("Submission not found");
  if (!hasRecording(s)) throw conflict("no_recording", "This step has no recording to delete.");
  if (s.status === "pending_review") throw conflict("in_review", "This step is still in review. You can delete the recording once it is decided.");
  if (s.status === "appealed" || s.appeal?.status === "open") throw conflict("appeal_open", "Your appeal is still open and its reviewer needs the recording. You can delete it once the appeal is decided.");
  const deleted = deleteRecording(s);
  return { deleted, submission: { ...withPayout(s), decisionNote: s.decisionNote ?? null, reproducesSubmissionId: null } };
});

route("POST", "/api/ops/alerts/:id/resolve", (_req, params) => {
  const d = db();
  d.alerts = d.alerts.filter((a) => a.id !== params.id);
  save();
  return { ok: true };
});

route("GET", "/api/ops/overview", (): OpsOverviewDto => {
  const d = db();
  const outbox: Record<string, number> = { ready: 0, sending: 0, waiting_payee: 0, needs_invoice: 0, needs_capacity: 0, paid: 0, failed_final: 0 };
  for (const p of d.payouts) outbox[p.status] = (outbox[p.status] ?? 0) + 1;
  outbox.needs_capacity = (outbox.needs_capacity ?? 0) + 1;
  const tranches: Record<string, number> = { requested: 0, received: 0, settled: 0, cancelled: 0, expired: 0 };
  for (const c of d.campaigns) for (const t of c.tranches) tranches[t.status] = (tranches[t.status] ?? 0) + 1;
  return {
    hub: { pubkey: `02${"9c1e".repeat(16)}`, peers: 24, channels: 22, localShannons: "128400000000000", remoteShannons: "41250000000000" },
    outbox,
    alerts: d.alerts,
    tranches,
    sponsorPool: { available: 38 },
    storage: { freeBytes: 23.1e9, totalBytes: 48.3e9, filesBytes: 6.4e9, files: 212, acceptsUploads: true },
    hubFunds: { shannons: (180_800n * 100_000_000n).toString(), channelsLeft: 29 },
    openAppeals: d.submissions.filter((x) => x.appeal?.status === "open" && x.appeal.route === "operator").length,
    openReports: openReports(),
    alertBrowsers: 0,
    chain: { node: "testnet.ckb.dev", ok: true },
    siteCheck: {
      at: new Date(Date.now() - 6 * 60_000).toISOString(),
      checks: [
        { name: "testnet.proba.example", ok: true, detail: "opens" },
        { name: "testnet.proba.example API", ok: true, detail: "answers, 8 on the list" },
        { name: "Hub connection", ok: true, detail: "takes connections" },
        { name: "/c/harbor-pay-k3m9", ok: true, detail: "open, 4 of 12 places free" },
        { name: "testnet.proba.example certificate", ok: true, detail: "certificate good for 82 days" },
      ],
    },
  };
});

/** Fixture recordings point at one generated sample clip; uploads from this session play their own blob. */
const liveBlobs = new Set<string>();
/** Testers of the Play run show their hiking app, a different screen each day. */
const picture = (s: SubmissionDto, i: number) => (isPlayRun(campaignById(s.campaignId)) ? samplePicture(i + (Number(s.occurrenceKey.slice(1)) || 0) + s.testerName.length, "trails") : samplePicture(i));
async function resolveAll(list: SubmissionDto[]): Promise<SubmissionDto[]> {
  const out: SubmissionDto[] = [];
  for (const s of list) {
    let url = s.evidenceUrl;
    if (url === "mock:clip" || (url?.startsWith("blob:") && !liveBlobs.has(url))) url = await sampleClipUrl();
    const clip = url ?? null;
    const proofs = s.proofs?.map((p) => (p.files ? { ...p, files: p.files.map((f, i) => ({ ...f, url: f.url && !liveBlobs.has(f.url) ? (p.type === "screenshot" ? picture(s, i) : clip) : f.url })) } : p));
    out.push({ ...s, evidenceUrl: url, ...(proofs ? { proofs } : {}) });
  }
  return out;
}

export { IDS };
