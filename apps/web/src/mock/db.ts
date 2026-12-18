/**
 * Mock database: realistic fixtures for every screen, persisted to localStorage so reloads keep state.
 * Shapes follow the DTOs in @proba/shared exactly; derived fields (budget, counts) are computed on read.
 */
import {
  REFERENCE_CKB_USD_RATE,
  STEP_RULES,
  TEMPLATES,
  payoutDescription,
  usdToShannons,
  type BudgetDto,
  type BuilderCampaignDto,
  type ClaimDto,
  type MeDto,
  type PayoutDto,
  type StepDto,
  type SubmissionDto,
  type TemplateId,
  type TrancheDto,
} from "@proba/shared";
import { fakeCkbAddress, fakeInvoice, hex, isoAgo, isoIn, mulberry32, pubkey, reseed, sessionCode, sha256HexOf, uuid } from "./util";

export interface MAccount {
  id: string;
  role: "builder" | "tester" | "operator";
  displayName: string;
  country: string | null;
  node: MeDto["node"];
}
export interface MCampaign {
  id: string;
  slug: string;
  template: TemplateId;
  title: string;
  appUrl: string;
  appNodePubkey: string | null;
  status: BuilderCampaignDto["status"];
  ckbUsdRate: number;
  testerCap: number;
  clockSpeed: number;
  demo: boolean;
  steps: StepDto[];
  createdAt: string;
  publishedAt: string | null;
  closedAt: string | null;
  builderId: string;
  builderName: string;
  tranches: TrancheDto[];
  enrolled: string[];
}
export interface MClaim extends ClaimDto {
  campaignId: string;
  testerId: string;
}
export interface MSubmission extends SubmissionDto {
  claimId: string;
  countryDeclared: string | null;
  countryByIp: string | null;
}
export interface MPayout extends PayoutDto {
  payeeAccountId: string;
}
export interface MDB {
  version: number;
  accounts: MAccount[];
  sessionId: string | null;
  campaigns: MCampaign[];
  claims: MClaim[];
  submissions: MSubmission[];
  payouts: MPayout[];
  alerts: Array<{ id: string; kind: string; message: string; createdAt: string }>;
  appInvoices: Record<string, { preimage: string; paymentHash: string; claimId: string; amountShannons: string }>;
  ledger: { seq: number; hash: string };
}

export const DB_VERSION = 6;
const KEY = "proba-mock-db";

export const IDS = {
  builder: "b1d0e000-0000-4000-8000-000000000001",
  tester: "7e570000-0000-4000-8000-000000000002",
  operator: "0be70000-0000-4000-8000-000000000003",
  builder2: "b1d0e000-0000-4000-8000-000000000004",
  /** A tester who just joined: no wallet yet, nothing submitted. */
  fresh: "7e570000-0000-4000-8000-000000000005",
};
export const SAMPLE_MERCHANT_PUBKEY = "02" + "5a3d".repeat(16);
export const RATE = REFERENCE_CKB_USD_RATE;

let db: MDB | null = null;

export function getDb(): MDB {
  if (!db) throw new Error("mock db not loaded");
  return db;
}

export function save(): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(getDb()));
  } catch {
    // Storage full or blocked: keep running in memory.
  }
}

export async function loadDb(reset: boolean): Promise<MDB> {
  if (!reset) {
    try {
      const raw = localStorage.getItem(KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as MDB;
        if (parsed.version === DB_VERSION) {
          db = parsed;
          return db;
        }
      }
    } catch {
      // fall through to a fresh seed
    }
  }
  db = await seed();
  save();
  return db;
}

// ---------- Builders for fixtures ----------
export function makeStep(kind: StepDto["kind"], title: string, instructions: string, priceUsd: number, maxPerTester: number, position: number, rate: number, r: () => number = Math.random): StepDto {
  const rule = STEP_RULES[kind];
  return {
    id: uuid(r),
    position,
    kind,
    title,
    instructions,
    priceUsd,
    payoutShannons: usdToShannons(priceUsd, rate).toString(),
    maxPerTester,
    reviewer: rule.reviewer,
    disputeRule: rule.dispute,
    timeoutS: rule.autoApproveAfterS,
    minDurationS: rule.recording?.minS ?? null,
    maxDurationS: rule.recording?.maxS ?? null,
  };
}

/** `position` is 0-based; the server numbers tranches from 1, and so does the DTO. */
export function makeTranche(position: number, amountShannons: bigint, status: TrancheDto["status"], now = Date.now(), r: () => number = Math.random): TrancheDto {
  const idx = position + 1;
  const invoice = fakeInvoice("fibt", r);
  const tlcMs = 8 * 24 * 3600 * 1000 + 4 * 3600 * 1000;
  return {
    id: uuid(r),
    idx,
    amountShannons: amountShannons.toString(),
    status,
    invoice,
    paymentHash: `0x${hex(32, r)}`,
    tlcExpiryAt: status === "requested" ? null : isoIn(8 * 24 * 3600, now),
    settleDeadlineAt: status === "requested" ? null : isoIn(8 * 24 * 3600 - 6 * 3600, now),
    sendParams: status === "requested" ? { invoice, tlc_expiry_limit: String(tlcMs) } : null,
  };
}

export function budgetOf(c: MCampaign, d: MDB = getDb()): BudgetDto {
  const sum = (xs: Array<string | null | undefined>) => xs.reduce((a, x) => a + BigInt(x ?? "0"), 0n);
  // A settling tranche has not moved yet, so it still counts as locked.
  const locked = sum(c.tranches.filter((t) => t.status === "received" || t.status === "settling").map((t) => t.amountShannons));
  const settled = sum(c.tranches.filter((t) => t.status === "settled").map((t) => t.amountShannons));
  // Like the server: only holds that locked money (they have a TLC deadline) count as returned.
  const cancelled = sum(c.tranches.filter((t) => (t.status === "cancelled" || t.status === "expired") && t.tlcExpiryAt !== null).map((t) => t.amountShannons));
  const payouts = d.payouts.filter((p) => p.campaignId === c.id);
  const paid = sum(payouts.filter((p) => p.status === "paid" && p.kind !== "refund").map((p) => p.amountShannons));
  const owed = sum(payouts.filter((p) => p.status !== "paid" && p.kind !== "refund").map((p) => p.amountShannons));
  const refunds = sum(payouts.filter((p) => p.status === "paid" && p.kind === "refund").map((p) => p.amountShannons));
  const refunding = sum(payouts.filter((p) => p.status !== "paid" && p.status !== "failed_final" && p.kind === "refund").map((p) => p.amountShannons));
  const stepPay = (stepId: string) => BigInt(c.steps.find((s) => s.id === stepId)?.payoutShannons ?? "0");
  const pending = d.submissions.filter((s) => s.campaignId === c.id && (s.status === "pending_review" || s.status === "appealed")).reduce((a, s) => a + stepPay(s.stepId), 0n);
  const claims = d.claims.filter((cl) => cl.campaignId === c.id && cl.status === "active").reduce((a, cl) => a + BigInt(cl.reservedShannons), 0n);
  const reserved = pending + claims + owed;
  const funded = locked + settled;
  let available = funded - paid - reserved - refunds - refunding;
  if (available < 0n) available = 0n;
  return {
    lockedShannons: locked.toString(),
    settledShannons: settled.toString(),
    paidShannons: paid.toString(),
    reservedShannons: reserved.toString(),
    returnedShannons: (cancelled + refunds).toString(),
    refundingShannons: refunding.toString(),
    availableShannons: available.toString(),
  };
}

export function countsOf(c: MCampaign, d: MDB = getDb()): BuilderCampaignDto["counts"] {
  const subs = d.submissions.filter((s) => s.campaignId === c.id);
  return {
    testers: c.enrolled.length,
    pendingReview: subs.filter((s) => s.status === "pending_review" || s.status === "appealed").length,
    approved: subs.filter((s) => s.status === "approved").length,
    rejected: subs.filter((s) => s.status === "rejected").length,
    paid: d.payouts.filter((p) => p.campaignId === c.id && p.status === "paid" && p.kind !== "refund").length,
  };
}

// ---------- Seed ----------
const TESTERS: Array<[string, string]> = [
  ["Chidi O.", "NG"],
  ["Linh T.", "VN"],
  ["Ayu P.", "ID"],
  ["Kofi A.", "GH"],
  ["Fatima B.", "PK"],
  ["Juan M.", "PH"],
  ["Grace W.", "KE"],
  ["Mai N.", "VN"],
  ["Tunde B.", "NG"],
  ["Rizal H.", "ID"],
  ["Bilal S.", "PK"],
  ["Ana R.", "PH"],
  ["Otieno J.", "KE"],
  ["Siti R.", "ID"],
];

async function seed(): Promise<MDB> {
  reseed(20261213);
  const r = mulberry32(7);
  const now = Date.now();
  const accounts: MAccount[] = [
    { id: IDS.builder, role: "builder", displayName: "Harbor Labs", country: "KE", node: { pubkey: pubkey(r), ckbAddress: fakeCkbAddress(r), custodial: false } },
    { id: IDS.tester, role: "tester", displayName: "Wanjiru K.", country: "KE", node: { pubkey: pubkey(r), ckbAddress: fakeCkbAddress(r), custodial: false } },
    { id: IDS.operator, role: "operator", displayName: "Proba operator", country: null, node: null },
    { id: IDS.builder2, role: "builder", displayName: "Quill Studio", country: "VN", node: { pubkey: pubkey(r), ckbAddress: fakeCkbAddress(r), custodial: false } },
    { id: IDS.fresh, role: "tester", displayName: "Ama D.", country: "GH", node: null },
  ];
  const testerIds: string[] = [];
  for (const [name, country] of TESTERS) {
    const id = uuid(r);
    testerIds.push(id);
    accounts.push({ id, role: "tester", displayName: name, country, node: { pubkey: pubkey(r), ckbAddress: fakeCkbAddress(r), custodial: false } });
  }
  const tid = (name: string) => (name === "Wanjiru K." ? IDS.tester : testerIds[TESTERS.findIndex((t) => t[0] === name)]!);
  const acct = (id: string) => accounts.find((a) => a.id === id)!;

  const d: MDB = {
    version: DB_VERSION,
    accounts,
    sessionId: null,
    campaigns: [],
    claims: [],
    submissions: [],
    payouts: [],
    alerts: [
      { id: uuid(r), kind: "reconcile", message: "Payout 3f2a91c4 has been Inflight on the hub for 6 min. Retries are held until get_payment resolves it.", createdAt: isoAgo(380, now) },
      { id: uuid(r), kind: "liquidity", message: "Hub outbound to the sample merchant is below 2,000 CKB. Payment steps may queue.", createdAt: isoAgo(2400, now) },
    ],
    appInvoices: {},
    ledger: { seq: 0, hash: hex(32, r) },
  };

  const usd = (n: number) => usdToShannons(n, RATE);

  // c1: live validation pack on the demo clock, sample merchant as the app node.
  const vp = TEMPLATES.validation_pack.steps;
  const c1Steps = vp.map((s, i) => makeStep(s.kind, s.title, s.instructions, s.priceUsd, s.maxPerTester, i, RATE, r));
  const c1: MCampaign = {
    id: uuid(r),
    slug: "harbor-pay-k3m9",
    template: "validation_pack",
    title: "Harbor Pay: first run and checkout",
    appUrl: "https://harbor-pay.example",
    appNodePubkey: SAMPLE_MERCHANT_PUBKEY,
    status: "live",
    ckbUsdRate: RATE,
    testerCap: 12,
    clockSpeed: 3600,
    demo: true,
    steps: c1Steps,
    createdAt: isoAgo(5 * 3600, now),
    publishedAt: isoAgo(4.6 * 3600, now),
    closedAt: null,
    builderId: IDS.builder,
    builderName: "Harbor Labs",
    tranches: [makeTranche(0, usd(10), "settled", now, r), makeTranche(1, usd(10), "received", now, r), makeTranche(2, usd(10), "received", now, r)],
    enrolled: [IDS.tester, IDS.fresh, ...["Chidi O.", "Linh T.", "Ayu P.", "Kofi A.", "Fatima B.", "Juan M.", "Grace W."].map(tid)],
  };

  // c2: bug bash waiting for funding (three requested tranches).
  const bb = TEMPLATES.bug_bash.steps;
  const c2Steps = bb.map((s, i) => makeStep(s.kind, s.title, s.instructions, s.priceUsd, s.maxPerTester, i, RATE, r));
  const c2PerTester = c2Steps.reduce((a, s) => a + BigInt(s.payoutShannons) * BigInt(s.maxPerTester), 0n);
  const c2Tranche = ((c2PerTester * 10n) / 3n / 100_000_000n) * 100_000_000n;
  const c2: MCampaign = {
    id: uuid(r),
    slug: "ledgerline-bugs-p2x8",
    template: "bug_bash",
    title: "Ledgerline bug bash",
    appUrl: "https://ledgerline.example/app",
    appNodePubkey: null,
    status: "funding",
    ckbUsdRate: RATE,
    testerCap: 10,
    clockSpeed: 1,
    demo: false,
    steps: c2Steps,
    createdAt: isoAgo(1800, now),
    publishedAt: null,
    closedAt: null,
    builderId: IDS.builder,
    builderName: "Harbor Labs",
    tranches: [0, 1, 2].map((i) => makeTranche(i, c2Tranche, "requested", now, r)),
    enrolled: [],
  };

  // c3: Play pass on the demo clock with the simulated daily open.
  const pp = TEMPLATES.play_pass.steps;
  const c3Steps = pp.map((s, i) => makeStep(s.kind, s.title, s.instructions, s.priceUsd, s.maxPerTester, i, RATE, r));
  const c3: MCampaign = {
    id: uuid(r),
    slug: "tally-play-test-a71c",
    template: "play_pass",
    title: "Tally habit tracker: Play closed test",
    appUrl: "https://play.google.com/apps/testing/app.tally.habits",
    appNodePubkey: null,
    status: "live",
    ckbUsdRate: RATE,
    testerCap: 14,
    clockSpeed: 3600,
    demo: true,
    steps: c3Steps,
    createdAt: isoAgo(26 * 3600, now),
    publishedAt: isoAgo(25 * 3600, now),
    closedAt: null,
    builderId: IDS.builder,
    builderName: "Harbor Labs",
    tranches: [makeTranche(0, usd(12.25), "settling", now, r), makeTranche(1, usd(12.25), "received", now, r)],
    enrolled: [IDS.tester, ...["Mai N.", "Tunde B.", "Rizal H.", "Bilal S.", "Ana R.", "Otieno J.", "Siti R.", "Grace W."].map(tid)],
  };

  // c4: draft.
  const c4: MCampaign = {
    id: uuid(r),
    slug: "kettle-notes-d9q2",
    template: "validation_pack",
    title: "Kettle notes: onboarding check",
    appUrl: "https://kettle-notes.example",
    appNodePubkey: null,
    status: "draft",
    ckbUsdRate: RATE,
    testerCap: 10,
    clockSpeed: 1,
    demo: false,
    steps: [vp[0]!, vp[2]!].map((s, i) => makeStep(s.kind, s.title, s.instructions, s.priceUsd, s.maxPerTester, i, RATE, r)),
    createdAt: isoAgo(600, now),
    publishedAt: null,
    closedAt: null,
    builderId: IDS.builder,
    builderName: "Harbor Labs",
    tranches: [],
    enrolled: [],
  };

  // c5: closed, two submissions still in review, two tranches returned and one partial refund.
  const c5Steps = [vp[0]!, vp[2]!].map((s, i) => makeStep(s.kind, s.title, s.instructions, s.priceUsd, s.maxPerTester, i, RATE, r));
  const c5: MCampaign = {
    id: uuid(r),
    slug: "kettle-beta-m4t6",
    template: "validation_pack",
    title: "Kettle beta: first run",
    appUrl: "https://beta.kettle.example",
    appNodePubkey: null,
    status: "closed",
    ckbUsdRate: RATE,
    testerCap: 8,
    clockSpeed: 1,
    demo: false,
    steps: c5Steps,
    createdAt: isoAgo(4 * 86400, now),
    publishedAt: isoAgo(4 * 86400 - 3600, now),
    closedAt: isoAgo(2 * 3600, now),
    builderId: IDS.builder,
    builderName: "Harbor Labs",
    tranches: [makeTranche(0, usd(8), "settled", now, r), makeTranche(1, usd(4), "received", now, r), makeTranche(2, usd(4), "cancelled", now, r)],
    enrolled: [IDS.tester, ...["Chidi O.", "Linh T.", "Grace W.", "Mai N.", "Kofi A."].map(tid)],
  };

  // c6: another builder's campaign that is full.
  const c6: MCampaign = {
    id: uuid(r),
    slug: "quill-reader-f8w3",
    template: "validation_pack",
    title: "Quill reader: first run",
    appUrl: "https://quill-reader.example",
    appNodePubkey: null,
    status: "live",
    ckbUsdRate: RATE,
    testerCap: 10,
    clockSpeed: 1,
    demo: false,
    steps: [vp[0]!].map((s, i) => makeStep(s.kind, s.title, s.instructions, s.priceUsd, s.maxPerTester, i, RATE, r)),
    createdAt: isoAgo(3 * 86400, now),
    publishedAt: isoAgo(3 * 86400, now),
    closedAt: null,
    builderId: IDS.builder2,
    builderName: "Quill Studio",
    tranches: [makeTranche(0, usd(12), "received", now, r)],
    enrolled: testerIds.slice(0, 10),
  };
  d.campaigns.push(c1, c2, c3, c4, c5, c6);

  // ---------- Submissions and payouts ----------
  type Spec = {
    c: MCampaign;
    step: number;
    who: string;
    ago: number;
    status: SubmissionDto["status"];
    decidedBy?: SubmissionDto["decidedBy"];
    reason?: SubmissionDto["reasonCode"];
    payout?: PayoutDto["status"];
    latency?: number;
    dueIn?: number;
    occurrence?: string;
    appeal?: SubmissionDto["appeal"];
    duration?: number;
    form?: Record<string, unknown>;
    /** The recording was deleted this many seconds ago. */
    deletedAgo?: number;
  };
  const specs: Spec[] = [
    // c1
    { c: c1, step: 0, who: "Chidi O.", ago: 3 * 3600, status: "approved", decidedBy: "builder", payout: "paid", latency: 1.1, duration: 94, deletedAgo: 1800 },
    { c: c1, step: 0, who: "Linh T.", ago: 2.8 * 3600, status: "approved", decidedBy: "builder", payout: "paid", latency: 0.9, duration: 81 },
    { c: c1, step: 0, who: "Ayu P.", ago: 2.6 * 3600, status: "rejected", decidedBy: "builder", reason: "url_or_code_not_visible", duration: 72 },
    { c: c1, step: 0, who: "Wanjiru K.", ago: 2.2 * 3600, status: "approved", decidedBy: "builder", payout: "paid", latency: 1.2, duration: 103 },
    { c: c1, step: 1, who: "Kofi A.", ago: 2 * 3600, status: "approved", decidedBy: "automatic", payout: "paid", latency: 0.8 },
    { c: c1, step: 1, who: "Chidi O.", ago: 1.7 * 3600, status: "approved", decidedBy: "automatic", payout: "paid", latency: 1.0 },
    { c: c1, step: 0, who: "Fatima B.", ago: 1.5 * 3600, status: "approved", decidedBy: "timeout", payout: "paid", latency: 1.3, duration: 66 },
    { c: c1, step: 0, who: "Juan M.", ago: 1.2 * 3600, status: "rejected", decidedBy: "automatic", reason: "duplicate_evidence", duration: 88 },
    { c: c1, step: 2, who: "Kofi A.", ago: 3000, status: "appealed", decidedBy: "builder", reason: "low_effort", duration: 318, appeal: { status: "open", dueAt: isoIn(40 * 3600, now), route: "operator", note: "I talked through every screen; the audio is quiet but it is there from 0:20." } },
    { c: c1, step: 2, who: "Linh T.", ago: 900, status: "pending_review", dueIn: 33, duration: 412 },
    { c: c1, step: 2, who: "Wanjiru K.", ago: 420, status: "pending_review", dueIn: 41, duration: 356 },
    { c: c1, step: 0, who: "Grace W.", ago: 240, status: "pending_review", dueIn: 46, duration: 77 },
    // c3 daily opens
    ...(["Wanjiru K.", "Mai N.", "Tunde B.", "Rizal H.", "Grace W."] as const).flatMap((who, i) =>
      [1, 2].map((day) => ({ c: c3, step: 0, who, ago: (3 - day) * 6 * 3600 + i * 400 + 900, status: "approved" as const, decidedBy: "automatic" as const, payout: "paid" as const, latency: 0.7 + ((i + day) % 5) * 0.2, occurrence: `d${day}` })),
    ),
    { c: c3, step: 0, who: "Wanjiru K.", ago: 600, status: "approved", decidedBy: "automatic", payout: "waiting_payee", occurrence: "d3" },
    { c: c3, step: 0, who: "Bilal S.", ago: 500, status: "rejected", decidedBy: "builder", reason: "wrong_device", occurrence: "d3" },
    // c5 closed
    ...(["Chidi O.", "Linh T.", "Grace W.", "Mai N.", "Kofi A.", "Wanjiru K."] as const).map((who, i) => ({ c: c5, step: 0, who, ago: 3 * 86400 - i * 3000, status: "approved" as const, decidedBy: "builder" as const, payout: "paid" as const, latency: 0.9 + i * 0.15, duration: 70 + i * 7, deletedAgo: who === "Wanjiru K." ? 86400 : undefined })),
    { c: c5, step: 1, who: "Wanjiru K.", ago: 2.5 * 86400, status: "rejected", decidedBy: "builder", reason: "low_effort", duration: 305 },
    { c: c5, step: 1, who: "Chidi O.", ago: 3 * 3600, status: "pending_review", dueIn: 30 * 3600, duration: 488 },
    { c: c5, step: 1, who: "Mai N.", ago: 2.5 * 3600, status: "pending_review", dueIn: 31 * 3600, duration: 377 },
    // Appeals for the operator: one more open, one overturned and paid, one upheld.
    { c: c5, step: 1, who: "Grace W.", ago: 5 * 3600, status: "appealed", decidedBy: "builder", reason: "low_effort", duration: 344, appeal: { status: "open", dueAt: isoIn(30 * 3600, now), route: "operator", note: "Minutes 2 to 5 walk through settings and the export; the builder may have stopped at the first minute." } },
    { c: c5, step: 1, who: "Linh T.", ago: 2 * 86400, status: "approved", decidedBy: "operator", payout: "paid", latency: 1.4, duration: 401, appeal: { status: "overturned", dueAt: isoAgo(86400, now), route: "operator", note: "I said what I expected on every screen, including the two bugs at 3:10.", decisionNote: "The recording covers every screen and names two real bugs, so the step passes." } },
    { c: c5, step: 1, who: "Kofi A.", ago: 2.2 * 86400, status: "rejected", decidedBy: "builder", reason: "low_effort", duration: 311, appeal: { status: "upheld", dueAt: isoAgo(1.2 * 86400, now), route: "operator", note: "The app was slow, so I waited on the loading screen.", decisionNote: "Most of the recording is the loading screen, with nothing said about the app, so the rejection stands." } },
  ];

  for (const s of specs) {
    const step = s.c.steps[s.step]!;
    const testerId = tid(s.who);
    const createdAt = isoAgo(s.ago, now);
    const decidedAt = s.status === "pending_review" ? null : isoAgo(Math.max(1, s.ago - (s.decidedBy === "timeout" ? 48 : 300)), now);
    const evidenceSha256 = hex(32, r);
    const claimId = uuid(r);
    const code = sessionCode(r);
    const sub: MSubmission = {
      id: uuid(r),
      claimId,
      campaignId: s.c.id,
      stepId: step.id,
      stepKind: step.kind,
      stepTitle: step.title,
      occurrenceKey: s.occurrence ?? "once",
      testerId,
      testerName: acct(testerId).displayName,
      status: s.status,
      decidedBy: s.decidedBy ?? null,
      reasonCode: s.reason ?? null,
      evidenceSha256,
      evidenceUrl: STEP_RULES[step.kind].recording && s.deletedAgo === undefined ? "mock:clip" : null,
      evidenceDeleted: s.deletedAgo !== undefined ? { at: isoAgo(s.deletedAgo, now), reason: "request" } : null,
      durationS: s.duration ?? null,
      form: s.form ?? (step.kind === "make_payment" ? { paidInvoice: fakeInvoice("fibt", r).slice(0, 60) } : {}),
      sessionCode: code,
      reviewDueAt: s.status === "pending_review" ? isoIn(s.dueIn ?? 40, now) : null,
      createdAt,
      decidedAt,
      payout: null,
      appeal: s.appeal ?? null,
      countryDeclared: acct(testerId).country,
      countryByIp: acct(testerId).country,
    };
    d.submissions.push(sub);
    d.claims.push({ id: claimId, stepId: step.id, occurrenceKey: sub.occurrenceKey, sessionCode: code, status: "submitted", reservedShannons: step.payoutShannons, expiresAt: isoIn(7200, now), campaignId: s.c.id, testerId });
    if (s.payout && decidedAt) {
      const preimage = `0x${hex(32, r)}`;
      const paymentHash = `0x${await sha256HexOf(hexToBytes(preimage))}`;
      const approvedAt = decidedAt;
      const paid = s.payout === "paid";
      const p: MPayout = {
        id: uuid(r),
        kind: "base",
        status: s.payout,
        amountShannons: step.payoutShannons,
        paymentHash: paid || s.payout === "waiting_payee" ? paymentHash : null,
        preimage: paid ? preimage : null,
        description: payoutDescription({ kind: "base", campaignId: s.c.id, refId: claimId, evidenceSha256 }),
        campaignId: s.c.id,
        submissionId: sub.id,
        approvedAt,
        firstSentAt: paid ? new Date(Date.parse(approvedAt) + 200).toISOString() : s.payout === "waiting_payee" ? new Date(Date.parse(approvedAt) + 300).toISOString() : null,
        paidAt: paid ? new Date(Date.parse(approvedAt) + (s.latency ?? 1) * 1000).toISOString() : null,
        attempts: paid ? 1 : 2,
        lastError: s.payout === "waiting_payee" ? "payee offline" : null,
        feeShannons: paid ? "0" : null,
        payeeAccountId: testerId,
      };
      d.payouts.push(p);
      sub.payout = p;
    }
  }

  // Builder refund from the closed campaign's partly used tranche.
  {
    const preimage = `0x${hex(32, r)}`;
    const paymentHash = `0x${await sha256HexOf(hexToBytes(preimage))}`;
    const approvedAt = isoAgo(2 * 3600 - 20, now);
    d.payouts.push({
      id: uuid(r),
      kind: "refund",
      status: "paid",
      amountShannons: usd(2).toString(),
      paymentHash,
      preimage,
      description: payoutDescription({ kind: "refund", campaignId: c5.id, refId: uuid(r), evidenceSha256: hex(32, r) }),
      campaignId: c5.id,
      submissionId: null,
      approvedAt,
      firstSentAt: approvedAt,
      paidAt: new Date(Date.parse(approvedAt) + 1400).toISOString(),
      attempts: 1,
      lastError: null,
      feeShannons: "0",
      payeeAccountId: IDS.builder,
    });
  }

  d.ledger = { seq: d.submissions.length * 3 + 17, hash: await sha256HexOf(`ledger:${d.submissions.length}`) };
  return d;
}

export function hexToBytes(h: string): Uint8Array {
  const s = h.replace(/^0x/, "");
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return out;
}
