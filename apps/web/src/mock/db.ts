/**
 * Mock database: realistic fixtures for every screen, persisted to localStorage so reloads keep state.
 * Shapes follow the DTOs in @proba/shared exactly; derived fields (budget, counts) are computed on read.
 */
import {
  PLAY_DAYS,
  PRACTICE_BUILDER,
  type MarkDto,
  type MarketWatchDto,
  REFERENCE_CKB_USD_RATE,
  STEP_RULES,
  TEMPLATES,
  payoutDescription,
  stepTerms,
  templateStepsFor,
  usdToShannons,
  type AppCallDto,
  type AppProblemDto,
  type BudgetDto,
  type BuilderCampaignDto,
  type CampaignDto,
  type ClaimDto,
  type MeDto,
  type PayoutDto,
  type ProofConfig,
  type StepDto,
  type StepInput,
  type SubmissionDto,
  type SubmittedProofDto,
  type TesterFlagsDto,
  type TemplateId,
  type TrancheDto,
} from "@proba/shared";
import type { MReport, MTag } from "./market";
import { DAILY_NOTES, type MPlayer } from "./play";
import { idleCount } from "./places";
import { fakeCkbAddress, fakeInvoice, hex, isoAgo, isoIn, mulberry32, pubkey, reseed, sessionCode, sha256HexOf, uuid } from "./util";

export interface MAccount {
  id: string;
  role: "builder" | "tester" | "operator";
  displayName: string;
  country: string | null;
  node: MeDto["node"];
  /** Steps from campaigns the mock does not show. */
  earlier?: { approved: number; rejected: number; campaigns: number };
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
  /** Only on the custom template. */
  durationDays?: number;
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
  /** When a tester joined, if not with the campaign's start; and whose place went to somebody else, and when. */
  since?: Record<string, string>;
  gone?: Record<string, string>;
  flags?: Record<string, Partial<TesterFlagsDto>>;
  /** The app's connection, for steps the app confirms. */
  app?: { key: string; madeAt: string; tests: Record<string, string>; calls: AppCallDto[] };
  closesAt?: string | null;
  pause?: CampaignDto["pause"];
  problems?: MProblem[];
  /** The Google accounts of a Play run. */
  players?: Record<string, MPlayer>;
  /** On the public list, its tags as slugs, and what an operator decided. */
  listed?: boolean;
  tags?: string[];
  minApproved?: number;
  /** One of Proba's own, always open on testnet. */
  practice?: boolean;
  hidden?: { at: string; note: string } | null;
  changedAt?: string | null;
  stopped?: { at: string; note: string } | null;
}
export interface MProblem extends Omit<AppProblemDto, "tester" | "stepTitle"> {
  testerId: string;
  answer: string | null;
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
  /** Who wants to hear about new campaigns, and with which filters. */
  watches?: Record<string, MarketWatchDto["watch"]>;
  /** Testers a builder takes no new steps from. */
  blocks?: Array<{ builderId: string; testerId: string; note: string | null; at: string }>;
  /** Tags builders wrote themselves, and open reports about campaigns. */
  /** Moments builders marked in recordings. */
  marks?: MarkDto[];
  tags?: MTag[];
  reports?: MReport[];
  alerts: Array<{ id: string; kind: string; message: string; createdAt: string }>;
  appInvoices: Record<string, { preimage: string; paymentHash: string; claimId: string; amountShannons: string }>;
  ledger: { seq: number; hash: string };
}

export const DB_VERSION = 17;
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
  return makeStepFrom({ kind, title, instructions, priceUsd, maxPerTester }, position, rate, true, r);
}

/** A step as the server stores it, from what the editor sends. */
export function makeStepFrom(s: StepInput, position: number, rate: number, sampleShop: boolean, r: () => number = Math.random): StepDto {
  return {
    id: uuid(r),
    position,
    kind: s.kind,
    title: s.title,
    instructions: s.instructions,
    priceUsd: s.priceUsd,
    payoutShannons: usdToShannons(s.priceUsd, rate).toString(),
    maxPerTester: s.maxPerTester,
    ...stepTerms(s, { sampleShop }),
  };
}

export const rulesOfStep = (s: StepDto): SubmissionDto["rules"] => ({ reviewer: s.reviewer, disputeRule: s.disputeRule, timeoutS: s.timeoutS });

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
  const pending = d.submissions.filter((s) => s.campaignId === c.id && (s.status === "pending_review" || s.status === "appealed" || s.appealUntil)).reduce((a, s) => a + stepPay(s.stepId), 0n);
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
    idle: idleCount(c),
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
    const n = testerIds.length;
    accounts.push({ id, role: "tester", displayName: name, country, node: { pubkey: pubkey(r), ckbAddress: fakeCkbAddress(r), custodial: false }, earlier: { approved: (n * 7) % 19, rejected: n % 4 === 0 ? 2 : n % 3 === 0 ? 1 : 0, campaigns: Math.ceil(((n * 7) % 19) / 4) } });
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
    blocks: [{ builderId: IDS.builder, testerId: tid("Juan M."), note: "Handed in the same recording as another tester.", at: isoAgo(1.1 * 3600, now) }],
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
    flags: { [tid("Juan M.")]: { sameBrowser: 1 }, [tid("Chidi O.")]: { sameBrowser: 1 }, [tid("Kofi A.")]: { sameNetwork: 1 }, [tid("Fatima B.")]: { sameNetwork: 1 } },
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
  const pp = templateStepsFor("play_pass", "testnet", true);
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
  const c5Steps = [vp[0]!, vp[2]!, bb.find((s) => s.kind === "bug_report")!].map((s, i) => makeStep(s.kind, s.title, s.instructions, s.priceUsd, s.maxPerTester, i, RATE, r));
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
    closesAt: isoIn(2 * 86400, now),
    closedAt: null,
    builderId: IDS.builder2,
    builderName: "Quill Studio",
    tranches: [makeTranche(0, usd(12), "received", now, r)],
    enrolled: testerIds.slice(0, 10),
    since: Object.fromEntries(testerIds.slice(0, 10).map((id, i) => [id, isoAgo(3600 * (i + 1), now)])),
  };
  // c7: a campaign of the builder's own steps, with every kind of proof.
  const own: StepInput[] = [
    {
      kind: "custom",
      title: "Finish level one",
      instructions: "Open Lantern, start a new game and play level one to the end. Stay on the score screen for a moment before you stop.",
      priceUsd: 0.8,
      maxPerTester: 1,
      custom: {
        doneRule: "The recording shows level one finished and the score screen, and the score matches the number you write.",
        proofs: [
          { id: "p1", type: "recording", label: "Level one, from the title screen to the score", minS: 30, maxS: 300, voice: false },
          { id: "p2", type: "text", label: "Your score", format: "number" },
        ],
        review: "both",
        claimWindowS: 7200,
        reviewWindowS: 86_400,
        device: "any",
        daily: false,
      },
    },
    {
      kind: "custom",
      title: "Win the daily code",
      instructions: "Finish today's puzzle. The app shows a code on the last screen.",
      priceUsd: 0.25,
      maxPerTester: 3,
      custom: { doneRule: "The code comes from the last screen of today's puzzle.", proofs: [{ id: "p1", type: "text", label: "The code on the last screen", format: "codes", answers: Array.from({ length: 60 }, (_, i) => `LNTRN-${String(1000 + i * 7)}`) }], review: "automatic", claimWindowS: 3600, reviewWindowS: 43_200, device: "any", daily: true },
    },
    {
      kind: "custom",
      title: "Share your result page",
      instructions: "Buy one extra life for 10 CKB, finish the level with it and open your result page. Paste its address.",
      priceUsd: 1.2,
      maxPerTester: 1,
      custom: {
        doneRule: "The payment reached the app and the result page shows a level finished with an extra life.",
        proofs: [
          { id: "p1", type: "payment", label: "The extra life", requireCode: true, minCkb: 10 },
          { id: "p2", type: "link", label: "Your public result page", host: "lantern.example" },
          { id: "p3", type: "text", label: "What would make you buy another one?", format: "free" },
        ],
        review: "both",
        claimWindowS: 21_600,
        reviewWindowS: 172_800,
        device: "any",
        daily: false,
      },
    },
    {
      kind: "custom",
      title: "Show your best score",
      instructions: "Play any level twice and open your profile. Take a screenshot of the score screen and one of your profile with the same score.",
      priceUsd: 0.4,
      maxPerTester: 1,
      custom: {
        doneRule: "Both pictures show the same score, and one shows the tester's code.",
        proofs: [{ id: "p1", type: "screenshot", label: "The score screen and your profile", min: 2, max: 3, showCode: true }],
        review: "builder",
        claimWindowS: 7200,
        reviewWindowS: 86_400,
        device: "any",
        daily: false,
      },
    },
    {
      kind: "custom",
      title: "Reach level three",
      instructions: "Open Lantern from here and play on until level three opens.",
      priceUsd: 0.6,
      maxPerTester: 1,
      custom: { doneRule: "Level three opened for you.", proofs: [{ id: "p1", type: "confirm", label: "Lantern sees that you reached level three", event: "level_3" }], review: "automatic", claimWindowS: 21_600, reviewWindowS: 43_200, device: "any", daily: false },
    },
  ];
  const c7: MCampaign = {
    id: uuid(r),
    slug: "lantern-levels-t5n7",
    template: "custom",
    title: "Lantern: first level and extra life",
    appUrl: "https://lantern.example/play",
    appNodePubkey: "02" + "cd".repeat(32),
    status: "live",
    ckbUsdRate: RATE,
    testerCap: 12,
    durationDays: 4,
    clockSpeed: 1,
    demo: false,
    steps: own.map((s, i) => makeStepFrom(s, i, RATE, false, r)),
    createdAt: isoAgo(31 * 3600, now),
    publishedAt: isoAgo(30 * 3600, now),
    closesAt: isoIn(4 * 86400 - 30 * 3600, now),
    problems: [
      {
        id: uuid(mulberry32(41)),
        stepId: "",
        testerId: tid("Otieno J."),
        kind: "error",
        note: "Level two stays black after the intro on my Pixel 6. The sound plays on.",
        createdAt: isoAgo(26 * 60, now),
        resolvedAt: null,
        answer: null,
      },
    ],
    closedAt: null,
    builderId: IDS.builder,
    builderName: "Harbor Labs",
    tranches: [makeTranche(0, usd(11), "received", now, r), makeTranche(1, usd(11), "received", now, r), makeTranche(2, usd(11), "received", now, r)],
    enrolled: [IDS.tester, ...["Chidi O.", "Ayu P.", "Mai N.", "Otieno J.", "Grace W.", "Siti R."].map(tid)],
    since: { [IDS.tester]: isoAgo(2 * 3600, now), [tid("Siti R.")]: isoAgo(29 * 3600, now) },
    gone: { [tid("Rizal H.")]: isoAgo(4 * 3600, now) },
    flags: { [tid("Mai N.")]: { sameNetwork: 1 }, [tid("Siti R.")]: { sameNetwork: 1 }, [tid("Otieno J.")]: { ownBrowser: true } },
    app: {
      key: `proba_testnet_${hex(32, r)}`,
      madeAt: isoAgo(30.6 * 3600, now),
      tests: { level_3: isoAgo(30.5 * 3600, now) },
      calls: [
        { at: isoAgo(700, now), ok: true, result: "confirmed", message: "Counted.", code: "M7QK4D", event: "level_3" },
        { at: isoAgo(2600, now), ok: true, result: "already_confirmed", message: "Already counted, so nothing changed.", code: "H2VXN9", event: "level_3" },
        { at: isoAgo(2604, now), ok: true, result: "confirmed", message: "Counted.", code: "H2VXN9", event: "level_3" },
        { at: isoAgo(30.5 * 3600, now), ok: true, result: "test_received", message: "The test arrived and its signature is right.", code: "TEST00", event: "level_3" },
        { at: isoAgo(30.55 * 3600, now), ok: false, result: "signature_wrong", message: "The signature does not match. Sign the time, a dot and the exact body you send, with this campaign's current key.", code: null, event: null },
      ],
    },
  };
  // c8: funded, and waiting for the first test from its app before it can go live.
  const cometSteps: StepInput[] = [
    {
      kind: "custom",
      title: "Finish the tutorial",
      instructions: "Open Comet from here and finish the tutorial flight.",
      priceUsd: 0.4,
      maxPerTester: 1,
      custom: { doneRule: "The tutorial flight landed.", proofs: [{ id: "p1", type: "confirm", label: "Comet sees that your tutorial flight landed", event: "tutorial_done" }], review: "automatic", claimWindowS: 7200, reviewWindowS: 43_200, device: "any", daily: false },
    },
    {
      kind: "custom",
      title: "Fly with a friend",
      instructions: "Invite another player to a race and finish it. Then say how it went.",
      priceUsd: 0.9,
      maxPerTester: 1,
      custom: {
        doneRule: "The race counts two players who both finished, and the answer says something about it.",
        proofs: [
          { id: "p1", type: "confirm", label: "Comet sees that you finished a race together", event: "race_done" },
          { id: "p2", type: "text", label: "What was confusing about inviting somebody?", format: "free" },
        ],
        review: "both",
        claimWindowS: 21_600,
        reviewWindowS: 86_400,
        device: "any",
        daily: false,
      },
    },
  ];
  const c8: MCampaign = {
    id: uuid(r),
    slug: "comet-races-w4j8",
    template: "custom",
    title: "Comet: first flight and a race",
    appUrl: "https://comet.example/play",
    appNodePubkey: null,
    status: "funding",
    ckbUsdRate: RATE,
    testerCap: 10,
    durationDays: 3,
    clockSpeed: 1,
    demo: false,
    steps: cometSteps.map((s, i) => makeStepFrom(s, i, RATE, false, r)),
    createdAt: isoAgo(1500, now),
    publishedAt: null,
    closedAt: null,
    builderId: IDS.builder,
    builderName: "Harbor Labs",
    tranches: [0, 1].map((i) => makeTranche(i, usd(6.5), "received", now, r)),
    enrolled: [],
  };
  // c9: a Google Play run on the real clock, two weeks in, with testers at every point of the way.
  const days = (n: number) => n * 86_400;
  const player = (name: string, ago: number, added: number | null) => ({ [tid(name)]: { email: `${name.toLowerCase().replace(/[^a-z]+/g, "")}.phone@example.com`, emailAt: isoAgo(ago, now), addedAt: added === null ? null : isoAgo(added, now) } });
  /** Who, how many days ago they first opened the app, and which of their days they missed. */
  const RUNS: Array<{ who: string; from: number; missed?: number[]; until?: number }> = [
    { who: "Linh T.", from: 14.6 },
    { who: "Chidi O.", from: 14.4 },
    { who: "Kofi A.", from: 11.4, missed: [6] },
    { who: "Grace W.", from: 8.5 },
    { who: "Ayu P.", from: 6.6 },
    { who: "Wanjiru K.", from: 4.3 },
    { who: "Mai N.", from: 4.4, missed: [3] },
    { who: "Tunde B.", from: 2.5 },
    { who: "Ana R.", from: 1.4 },
    { who: "Rizal H.", from: 7.2, until: 3 },
    { who: "Fatima B.", from: 12.2, until: 5 },
  ];
  const rp = mulberry32(91);
  const c9: MCampaign = {
    id: uuid(rp),
    slug: "fernpath-play-run-h5r2",
    template: "play_pass",
    title: "Fernpath: 14 days in the closed test",
    appUrl: "https://play.google.com/apps/testing/app.fernpath.trails",
    appNodePubkey: null,
    status: "live",
    ckbUsdRate: RATE,
    testerCap: 14,
    clockSpeed: 1,
    demo: false,
    steps: templateStepsFor("play_pass", "testnet", false).map((s, i) => makeStepFrom(s, i, RATE, false, rp)),
    createdAt: isoAgo(days(15.2), now),
    publishedAt: isoAgo(days(15), now),
    closedAt: null,
    closesAt: isoIn(days(13), now),
    builderId: IDS.builder,
    builderName: "Harbor Labs",
    tranches: [makeTranche(0, usd(13), "settled", now, rp), makeTranche(1, usd(13), "settled", now, rp), makeTranche(2, usd(13), "received", now, rp)],
    enrolled: [...RUNS.filter((x) => x.who !== "Fatima B.").map((x) => tid(x.who)), tid("Otieno J."), tid("Bilal S."), tid("Siti R.")],
    since: Object.fromEntries([...RUNS.map((x) => [tid(x.who), isoAgo(days(x.from + 0.3), now)]), [tid("Otieno J."), isoAgo(days(1.2), now)], [tid("Bilal S."), isoAgo(9 * 3600, now)], [tid("Siti R."), isoAgo(5400, now)]]),
    gone: { [tid("Fatima B.")]: isoAgo(days(4.4), now) },
    players: Object.assign({}, ...RUNS.filter((x) => x.who !== "Fatima B.").map((x) => player(x.who, days(x.from + 0.25), days(x.from + 0.1))), player("Otieno J.", days(1.1), 20 * 3600), player("Bilal S.", 8.5 * 3600, null), player("Siti R.", 5000, null)),
  };
  c7.problems![0]!.stepId = c7.steps[4]!.id;
  Object.assign(c1, { listed: true, tags: ["web-app", "payments"] });
  Object.assign(c3, { listed: true, tags: ["google-play", "android", "habits"] });
  Object.assign(c4, { listed: true, tags: ["productivity"] });
  Object.assign(c6, { listed: true, tags: ["education"] });
  Object.assign(c7, { listed: true, tags: ["game", "fiber", "puzzle"] });
  Object.assign(c8, { listed: true, tags: ["game"] });
  Object.assign(c9, { listed: true, tags: ["google-play", "android"] });
  d.campaigns.push(c1, c2, c3, c4, c5, c6, c7, c8, ...otherCampaigns(now, testerIds), c9);
  const ownTag = (slug: string, label: string, ago: number, more: Partial<MTag> = {}): MTag => ({ slug, label, group: null, mergedInto: null, removedAt: null, createdAt: isoAgo(ago, now), ...more });
  d.tags = [
    ownTag("puzzle", "Puzzle", 31 * 3600, { group: "games" }),
    ownTag("habits", "Habits", 26 * 3600),
    ownTag("puzzles", "Puzzles", 3 * 86400, { mergedInto: "puzzle" }),
    ownTag("free-money", "Free money", 5 * 86400, { removedAt: isoAgo(4.9 * 86400, now) }),
    ownTag("explorer", "Explorer", 9 * 3600),
  ];
  const slugId = (slug: string) => d.campaigns.find((c) => c.slug === slug)!.id;
  d.reports = [
    { id: uuid(mulberry32(61)), campaignId: slugId("coinflow-cashback-b2m9"), key: "seed-1", reason: "asks_secret", note: "Step two asks for the recovery phrase of my wallet \"to verify it\".", at: isoAgo(3 * 3600, now), from: "tester" },
    { id: uuid(mulberry32(62)), campaignId: slugId("coinflow-cashback-b2m9"), key: "seed-2", reason: "harmful", note: null, at: isoAgo(40 * 60, now), from: "visitor" },
  ];

  // ---------- Submissions and payouts ----------
  type Spec = {
    c: MCampaign;
    step: number;
    who: string;
    ago: number;
    status: SubmissionDto["status"];
    decidedBy?: SubmissionDto["decidedBy"];
    reason?: SubmissionDto["reasonCode"];
    said?: string;
    payout?: PayoutDto["status"];
    latency?: number;
    dueIn?: number;
    occurrence?: string;
    appeal?: SubmissionDto["appeal"];
    duration?: number;
    form?: Record<string, unknown>;
    proofs?: SubmittedProofDto[];
    code?: string;
    /** Moments the builder marked: the second and the note. */
    marks?: Array<[number, string]>;
    /** The recording was deleted this many seconds ago. */
    deletedAgo?: number;
  };
  const specs: Spec[] = [
    // c1
    { c: c1, step: 0, who: "Chidi O.", ago: 3 * 3600, status: "approved", decidedBy: "builder", payout: "paid", latency: 1.1, duration: 94, deletedAgo: 1800 },
    { c: c1, step: 0, who: "Linh T.", ago: 2.8 * 3600, status: "approved", decidedBy: "builder", payout: "paid", latency: 0.9, duration: 81 },
    { c: c1, step: 0, who: "Ayu P.", ago: 2.6 * 3600, status: "rejected", decidedBy: "builder", reason: "url_or_code_not_visible", said: "The address bar is hidden from the start.", duration: 72 },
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
    { c: c5, step: 1, who: "Wanjiru K.", ago: 2.5 * 86400, status: "rejected", decidedBy: "builder", reason: "low_effort", said: "Most of it is silent. Say what you think while you use the app.", duration: 305 },
    { c: c5, step: 1, who: "Chidi O.", ago: 3 * 3600, status: "pending_review", dueIn: 30 * 3600, duration: 488 },
    { c: c5, step: 1, who: "Mai N.", ago: 2.5 * 3600, status: "pending_review", dueIn: 31 * 3600, duration: 377, form: { note: "I never found out what the orange dot next to a recipe means." }, marks: [[74, "Looks for the search in the menu, it is behind the magnifier at the top"], [212.4, "Saves twice because nothing says that it worked"]] },
    // c5 bugs, one seen again by a second tester
    { c: c5, step: 2, who: "Chidi O.", ago: 2.4 * 86400, status: "approved", decidedBy: "builder", payout: "paid", latency: 1.2, duration: 48, form: { title: "Export stops at 80% for long lists", steps: "1. Open a list with more than 200 entries\n2. Choose Export, then CSV\n3. Wait for a minute", expected: "A file with every entry.", actual: "The bar stops at 80% and the button stays grey until the page is reloaded.", device: "Pixel 7, Chrome 143", severity: "high" } },
    { c: c5, step: 2, who: "Mai N.", ago: 7 * 3600, status: "pending_review", dueIn: 28 * 3600, duration: 39, form: { title: "The date is one day off", steps: "1. Set the phone to Auckland time\n2. Add an entry in the evening", expected: "Today's date.", actual: "The entry shows tomorrow's date.", device: "iPhone 14, Safari", severity: "low" } },
    // Appeals for the operator: one more open, one overturned and paid, one upheld.
    { c: c5, step: 1, who: "Grace W.", ago: 5 * 3600, status: "appealed", decidedBy: "builder", reason: "low_effort", duration: 344, appeal: { status: "open", dueAt: isoIn(30 * 3600, now), route: "operator", note: "Minutes 2 to 5 walk through settings and the export; the builder may have stopped at the first minute." } },
    { c: c5, step: 1, who: "Linh T.", ago: 2 * 86400, status: "approved", decidedBy: "operator", payout: "paid", latency: 1.4, duration: 401, appeal: { status: "overturned", dueAt: isoAgo(86400, now), route: "operator", note: "I said what I expected on every screen, including the two bugs at 3:10.", decisionNote: "The recording covers every screen and names two real bugs, so the step passes." } },
    { c: c5, step: 1, who: "Kofi A.", ago: 2.2 * 86400, status: "rejected", decidedBy: "builder", reason: "low_effort", duration: 311, appeal: { status: "upheld", dueAt: isoAgo(1.2 * 86400, now), route: "operator", note: "The app was slow, so I waited on the loading screen.", decisionNote: "Most of the recording is the loading screen, with nothing said about the app, so the rejection stands." } },
  ];

  const clip = (id: string, label: string, durationS: number): SubmittedProofDto => ({
    id,
    type: "recording",
    label,
    files: [{ uploadId: uuid(r), url: "mock:clip", mime: "video/webm", sha256: hex(32, r), durationS, deleted: null }],
    checks: [{ ok: true, note: `${durationS} seconds long` }],
  });
  const paidProof = (label: string, tied: boolean, code: string): SubmittedProofDto => ({
    id: "p1",
    type: "payment",
    label,
    payment: { invoice: fakeInvoice("fibt", r), preimage: `0x${hex(32, r)}`, paymentHash: `0x${hex(32, r)}`, amountShannons: "1000000000", description: tied ? `Extra life ${code}` : "Extra life" },
    checks: [
      { ok: true, note: "Paid to the app's node, 10 CKB" },
      { ok: tied, note: tied ? "Made for this tester's claim" : "The invoice does not carry the tester's code, so check that this tester made the payment" },
    ],
  });
  specs.push(
    {
      c: c7,
      step: 0,
      who: "Chidi O.",
      ago: 5400,
      status: "pending_review",
      dueIn: 81_000,
      duration: 142,
      marks: [[3, "Does not see that the first tile can move"]],
      form: { note: "The sound cut out once near the end, everything else was smooth." },
      proofs: [clip("p1", "Level one, from the title screen to the score", 142), { id: "p2", type: "text", label: "Your score", text: "4120", checks: [{ ok: true, note: "Has the right form" }] }],
    },
    {
      c: c7,
      step: 2,
      who: "Mai N.",
      ago: 4100,
      status: "pending_review",
      dueIn: 168_000,
      code: "K7MPQ4",
      proofs: [
        paidProof("The extra life", true, "K7MPQ4"),
        { id: "p2", type: "link", label: "Your public result page", text: "https://lantern.example/r/mai-n/level-1?life=extra", checks: [{ ok: true, note: "A full web address on lantern.example; Proba did not open it" }] },
        { id: "p3", type: "text", label: "What would make you buy another one?", text: "A bundle of three. One life ran out before I had learned the second half of the level.", checks: [] },
      ],
    },
    {
      c: c7,
      step: 3,
      who: "Grace W.",
      ago: 3300,
      status: "pending_review",
      dueIn: 83_000,
      proofs: [{ id: "p1", type: "screenshot", label: "The score screen and your profile", files: [0, 1].map(() => ({ uploadId: uuid(r), url: "mock:picture", mime: "image/png", sha256: hex(32, r), durationS: null, width: 390, height: 720, deleted: null })), checks: [{ ok: true, note: "2 pictures, saved without location or camera details" }] }],
    },
    { c: c7, step: 1, who: "Ayu P.", ago: 7000, status: "approved", decidedBy: "automatic", payout: "paid", latency: 0.9, occurrence: "d1", proofs: [{ id: "p1", type: "text", label: "The code on the last screen", text: "LNTRN-1063", checks: [{ ok: true, note: "One of your codes, used once" }] }] },
    { c: c7, step: 0, who: "Otieno J.", ago: 9000, status: "rejected", decidedBy: "builder", reason: "step_not_completed", duration: 61, proofs: [clip("p1", "Level one, from the title screen to the score", 61), { id: "p2", type: "text", label: "Your score", text: "880", checks: [{ ok: true, note: "Has the right form" }] }] },
  );

  const shots = (n: number, label: string): SubmittedProofDto => ({
    id: "p1",
    type: "screenshot",
    label,
    files: Array.from({ length: n }, () => ({ uploadId: uuid(r), url: "mock:picture", mime: "image/png", sha256: hex(32, r), durationS: null, width: 390, height: 720, deleted: null })),
    checks: [{ ok: true, note: `${n === 1 ? "1 picture" : `${n} pictures`}, saved without location or camera details` }],
  });
  const [joinStep, dayStep] = [c9.steps[0]!, c9.steps[1]!];
  RUNS.forEach((x, i) => {
    const said = (text: string, step: StepDto): SubmittedProofDto => ({ id: "p2", type: "text", label: step.proofs![1]!.label, text, checks: [] });
    const paid = { status: "approved" as const, decidedBy: "builder" as const, payout: "paid" as const, latency: 0.8 + (i % 4) * 0.2 };
    specs.push({ c: c9, step: 0, who: x.who, ago: days(x.from) + 1500, ...paid, proofs: [shots(2, joinStep.proofs![0]!.label), said("I expected a map first. The list of trails is good, but I did not see at once how to start one.", joinStep)] });
    const last = Math.min(PLAY_DAYS, x.until ?? Math.floor(x.from) + 1);
    for (let day = 1; day <= last; day++) {
      // The tester you sign in as has today still to do.
      if (x.missed?.includes(day) || (x.who === "Wanjiru K." && day === last)) continue;
      const ago = days(x.from - (day - 1)) - (day > 1 ? 1200 + ((i * 977 + day * 641) % 5000) : 0);
      const today = day === last && !x.until && last < PLAY_DAYS;
      specs.push({ c: c9, step: 1, who: x.who, ago, occurrence: `d${day}`, ...(today ? { status: "pending_review" as const, dueIn: 86_400 - ago } : paid), proofs: [shots(1, dayStep.proofs![0]!.label), said(DAILY_NOTES[(i + day) % DAILY_NOTES.length]!, dayStep)] });
    }
  });

  for (const s of specs) {
    const step = s.c.steps[s.step]!;
    const testerId = tid(s.who);
    const createdAt = isoAgo(s.ago, now);
    const decidedAt = s.status === "pending_review" ? null : isoAgo(Math.max(1, s.ago - (s.decidedBy === "timeout" ? 48 : 300)), now);
    const evidenceSha256 = hex(32, r);
    const claimId = uuid(r);
    const code = s.code ?? sessionCode(r);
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
      decisionNote: s.said ?? null,
      evidenceSha256,
      evidenceUrl: (STEP_RULES[step.kind].recording || s.proofs?.some((p) => p.files)) && s.deletedAgo === undefined ? "mock:clip" : null,
      evidenceUploadId: STEP_RULES[step.kind].recording ? uuid(r) : null,
      evidenceDeleted: s.deletedAgo !== undefined ? { at: isoAgo(s.deletedAgo, now), reason: "request" } : null,
      durationS: s.duration ?? null,
      form: s.form ?? (step.kind === "make_payment" ? { paidInvoice: fakeInvoice("fibt", r).slice(0, 60) } : {}),
      sessionCode: code,
      reviewDueAt: s.status === "pending_review" ? isoIn(s.dueIn ?? 40, now) : null,
      createdAt,
      decidedAt,
      appealUntil: s.status === "rejected" && s.decidedBy !== "automatic" && !s.appeal && s.deletedAgo === undefined && s.c.status === "live" && s.c.clockSpeed === 1 && s.ago < 86_400 ? isoIn(86_400 - s.ago, now) : null,
      payout: null,
      appeal: s.appeal ?? null,
      proofs: s.proofs ?? null,
      doneRule: step.doneRule ?? null,
      rules: rulesOfStep(step),
      countryDeclared: acct(testerId).country,
      countryByIp: acct(testerId).country,
    };
    d.submissions.push(sub);
    const film = sub.evidenceUploadId ?? s.proofs?.find((p) => p.type === "recording")?.files?.[0]?.uploadId;
    if (film) d.marks = [...(d.marks ?? []), ...(s.marks ?? []).map(([atS, note]) => ({ id: uuid(r), submissionId: sub.id, uploadId: film, atS, note, createdAt: isoAgo(Math.max(30, s.ago - 600), now) }))];
    d.claims.push({ id: claimId, stepId: step.id, occurrenceKey: sub.occurrenceKey, sessionCode: code, status: "submitted", startedAt: isoAgo(s.ago + 300, now), reservedShannons: step.payoutShannons, expiresAt: isoIn(7200, now), campaignId: s.c.id, testerId });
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

  // Two testers of the Play run came every day, so each has the bonus on top.
  for (const who of ["Linh T.", "Chidi O."]) {
    const preimage = `0x${hex(32, r)}`;
    const last = d.submissions.filter((s) => s.campaignId === c9.id && s.testerId === tid(who)).at(-1)!;
    d.payouts.push({
      ...d.payouts.find((p) => p.submissionId === last.id)!,
      id: uuid(r),
      kind: "bonus",
      amountShannons: usd(TEMPLATES.play_pass.completionBonusUsd!).toString(),
      preimage,
      paymentHash: `0x${await sha256HexOf(hexToBytes(preimage))}`,
      description: payoutDescription({ kind: "bonus", campaignId: c9.id, refId: uuid(r), evidenceSha256: last.evidenceSha256 }),
    });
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

/** Campaigns of other builders, so the public list has something to choose from. */
function otherCampaigns(now: number, testerIds: string[]): MCampaign[] {
  const r = mulberry32(77);
  const own = (title: string, instructions: string, priceUsd: number, device: "any" | "phone" | "desktop", proofs: ProofConfig[], doneRule: string, maxPerTester = 1): StepInput => ({
    kind: "custom",
    title,
    instructions,
    priceUsd,
    maxPerTester,
    custom: { doneRule, proofs, review: "both", claimWindowS: 7200, reviewWindowS: 86_400, device, daily: false },
  });
  const text = (label: string): ProofConfig => ({ id: "p2", type: "text", label, format: "free" });
  const seedOf = (o: { slug: string; title: string; app: string; builder: string; tags: string[]; cap: number; joined: number; hoursAgo: number; days: number; steps: StepInput[]; more?: Partial<MCampaign> }): MCampaign => {
    const steps = o.steps.map((s, i) => makeStepFrom(s, i, RATE, false, r));
    const perTester = steps.reduce((a, s) => a + BigInt(s.payoutShannons) * BigInt(s.maxPerTester), 0n);
    const joined = testerIds.slice(-o.joined || testerIds.length);
    return {
      id: uuid(r),
      slug: o.slug,
      template: "custom",
      title: o.title,
      appUrl: o.app,
      appNodePubkey: null,
      status: "live",
      ckbUsdRate: RATE,
      testerCap: o.cap,
      durationDays: o.days,
      clockSpeed: 1,
      demo: false,
      steps,
      createdAt: isoAgo((o.hoursAgo + 1) * 3600, now),
      publishedAt: isoAgo(o.hoursAgo * 3600, now),
      closesAt: isoIn(o.days * 86400 - o.hoursAgo * 3600, now),
      closedAt: null,
      builderId: IDS.builder2,
      builderName: o.builder,
      tranches: [makeTranche(0, ((perTester * BigInt(o.cap)) / 100_000_000n) * 100_000_000n, "received", now, r)],
      enrolled: o.joined ? joined : [],
      since: Object.fromEntries(joined.map((id) => [id, isoAgo(3 * 3600, now)])),
      listed: true,
      tags: o.tags,
      ...o.more,
    };
  };
  return [
    seedOf({
      slug: "molewallet-send-h4q8",
      title: "Mole Wallet: send and receive CKB",
      app: "https://molewallet.example",
      builder: "Mole Labs",
      tags: ["ckb", "wallet", "android"],
      cap: 20,
      joined: 6,
      hoursAgo: 2,
      days: 7,
      more: { minApproved: 3 },
      steps: [
        own("Create a wallet", "Install the test build and create a wallet. Record until you see your address.", 0.6, "phone", [{ id: "p1", type: "recording", label: "From the first screen to your address", minS: 30, maxS: 300, voice: false }], "The recording ends on a screen with a new address."),
        own("Send 1 CKB to yourself", "Send a small amount to your own address and open the transaction.", 1.4, "phone", [{ id: "p1", type: "link", label: "The transaction in the explorer", host: "explorer.nervos.org" }, text("What was unclear?")], "The transaction exists and the answer names a screen."),
      ],
    }),
    seedOf({
      slug: "tabstack-extension-k7d3",
      title: "TabStack: save and restore a session",
      app: "https://tabstack.example/install",
      builder: "Northlight",
      tags: ["browser-extension", "productivity"],
      cap: 8,
      joined: 3,
      hoursAgo: 9,
      days: 3,
      steps: [own("Save ten tabs and restore them", "Open ten tabs, save them as a session, close the window and restore it.", 0.9, "desktop", [{ id: "p1", type: "screenshot", label: "The saved session and the restored window", min: 2, max: 4, showCode: false }], "One picture shows the saved session, one the same tabs open again.")],
    }),
    seedOf({
      slug: "cellscope-explorer-p5w2",
      title: "CellScope: find a transaction",
      app: "https://cellscope.example",
      builder: "Mole Labs",
      tags: ["ckb", "dev-tools", "explorer"],
      cap: 15,
      joined: 0,
      hoursAgo: 9.2,
      days: 5,
      steps: [own("Find three facts", "Open the block we name, find its fee, its miner and its largest output.", 0.45, "any", [{ id: "p1", type: "text", label: "The three facts, one per line", format: "free" }], "All three facts are right.")],
    }),
    seedOf({
      slug: "murmur-voice-z6t4",
      title: "Murmur: your first voice note",
      app: "https://murmur.example/testflight",
      builder: "Studio Aro",
      tags: ["ios", "testflight", "social"],
      cap: 12,
      joined: 9,
      hoursAgo: 40,
      days: 2,
      steps: [own("Send a voice note", "Join the TestFlight build, record a note and send it to our test account. Speak while you do it.", 2.2, "phone", [{ id: "p1", type: "recording", label: "Sending the note, with your voice", minS: 60, maxS: 600, voice: true }], "The note is sent and the tester says what they expected at each screen.")],
    }),
    seedOf({
      slug: "coinflow-cashback-b2m9",
      title: "Coinflow cashback check",
      app: "https://coinflow-cash.example",
      builder: "Coinflow",
      tags: ["finance"],
      cap: 50,
      joined: 4,
      hoursAgo: 5,
      days: 7,
      more: { minApproved: 25 },
      steps: [own("Connect your wallet", "Connect the wallet you use most and claim the cashback.", 3, "any", [{ id: "p1", type: "screenshot", label: "Your balance after connecting", min: 1, max: 1, showCode: false }], "The picture shows a balance.")],
    }),
    seedOf({
      slug: "brightpay-signup-n8c1",
      title: "Brightpay sign-up",
      app: "https://brightpay.example",
      builder: "Brightpay",
      tags: ["finance", "web-app"],
      cap: 10,
      joined: 2,
      hoursAgo: 30,
      days: 6,
      steps: [own("Sign up and find the fees", "Create an account with a made-up name and find the page that lists the fees.", 0.7, "any", [{ id: "p1", type: "screenshot", label: "The page with the fees", min: 1, max: 2, showCode: false }], "The picture shows the fees.")],
      more: { hidden: { at: isoAgo(6 * 3600, now), note: "Step one asks for a real identity document. Let testers use a made-up name." }, changedAt: isoAgo(2 * 3600, now) },
    }),
    seedOf({
      slug: "make-your-first-fiber-c2v8",
      title: "Make your first Fiber payment",
      app: "https://testnet.proba.fyi/sample-shop.html",
      builder: PRACTICE_BUILDER,
      tags: ["fiber", "payments", "shop"],
      cap: 20,
      joined: 5,
      hoursAgo: 1,
      days: 6,
      more: { practice: true, appNodePubkey: SAMPLE_MERCHANT_PUBKEY },
      steps: [
        { kind: "make_payment", title: "Pay the sample shop", instructions: "Pay the shop's 10 CKB invoice from your Proba wallet. The payment proves itself, so you are paid at once.", priceUsd: 0.05, maxPerTester: 1 },
        own("Say how it went", "Think back to the payment you just made: what you expected, and what you saw.", 0.05, "any", [{ id: "p1", type: "text", label: "What was unclear, or what would have stopped you?", format: "free" }], "One or two sentences about your own payment."),
      ],
    }),
  ];
}

export function hexToBytes(h: string): Uint8Array {
  const s = h.replace(/^0x/, "");
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return out;
}
