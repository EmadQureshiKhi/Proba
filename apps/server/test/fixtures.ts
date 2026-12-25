/**
 * Shared helpers for the campaign, tester, evidence, review, report and ops tests.
 * Funding inserts Received tranche rows directly: the tranche service is not under test here.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { InjectOptions } from "fastify";
import {
  stepPayoutDescription,
  type BuilderCampaignDto,
  type ClaimDto,
  type CreateCampaignBody,
  type EvidenceUploadDto,
  type StepDto,
  type SubmissionDetailDto,
} from "@proba/shared";
import { createHarness, type Harness } from "./harness.js";
import { fakeInvoice, newPreimage } from "../src/fiber/fake-hub.js";
import { sql } from "../src/db/index.js";
import { registerNode } from "../src/services/nodes.js";
import { campaignRoutes } from "../src/http/routes/campaigns.js";
import { testerRoutes } from "../src/http/routes/tester.js";
import { evidenceRoutes } from "../src/http/routes/evidence.js";
import { reportRoutes } from "../src/http/routes/reports.js";
import { opsRoutes } from "../src/http/routes/ops.js";
import { marketRoutes } from "../src/http/routes/market.js";
import type { RouteModule } from "../src/http/app.js";
import type { PaymentSteps } from "../src/services/funding.js";
import type { MediaTool } from "../src/services/media.js";
import type { PushSender } from "../src/services/push.js";

export const CKB = 100_000_000n;
export const ALL_ROUTES: RouteModule[] = [campaignRoutes, testerRoutes, evidenceRoutes, reportRoutes, opsRoutes, marketRoutes];

export interface User {
  accountId: string;
  cookie: string;
}
export interface Tester extends User {
  pubkey: string;
}

export interface TestEnv {
  h: Harness;
  uploadDir: string;
  close(): Promise<void>;
}

export async function setup(opts: { routes?: RouteModule[]; env?: Record<string, string>; paymentSteps?: PaymentSteps; media?: MediaTool | null; push?: PushSender | null } = {}): Promise<TestEnv> {
  const uploadDir = mkdtempSync(path.join(tmpdir(), "proba-uploads-"));
  const h = await createHarness({
    routes: opts.routes ?? ALL_ROUTES,
    // Whatever room this machine's disk has is no matter of these tests.
    env: { PROBA_UPLOAD_DIR: uploadDir, PROBA_DISK_RESERVE_GB: "0", ...opts.env },
    paymentSteps: opts.paymentSteps,
    media: opts.media,
    push: opts.push,
  });
  return {
    h,
    uploadDir,
    async close() {
      // Approvals kick the outbox in the background; let it finish before the database goes away.
      await h.payouts.settle(10_000).catch(() => undefined);
      await h.close();
      rmSync(uploadDir, { recursive: true, force: true });
    },
  };
}

export interface Res<T> {
  status: number;
  body: T;
  headers: Record<string, string | string[] | number | undefined>;
  raw: string;
}

/** Everybody has an address of their own, as they would. */
const addressOf = (accountId: string) => {
  const d = createHash("sha256").update(accountId).digest();
  return `10.${d[0]}.${d[1]}.${d[2]}`;
};

export async function call<T = Record<string, unknown>>(
  h: Harness,
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  url: string,
  opts: { user?: User | null; body?: unknown; headers?: Record<string, string>; payload?: InjectOptions["payload"] } = {},
): Promise<Res<T>> {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.user) headers.cookie = headers.cookie ? `${opts.user.cookie}; ${headers.cookie}` : opts.user.cookie;
  if (opts.user) headers["x-forwarded-for"] ??= addressOf(opts.user.accountId);
  const res = await h.app.inject({ method, url, headers, payload: opts.payload ?? (opts.body as InjectOptions["payload"]) });
  let body: unknown = null;
  if (res.body && String(res.headers["content-type"] ?? "").includes("json")) body = JSON.parse(res.body);
  return { status: res.statusCode, body: body as T, headers: res.headers, raw: res.body };
}

export function errorCode(res: Res<unknown>): string | undefined {
  return (res.body as { error?: { code?: string } } | null)?.error?.code;
}

export const VALIDATION_DEFAULTS: CreateCampaignBody = {
  template: "validation_pack",
  title: "Acme wallet beta",
  appUrl: "https://acme.example/app",
  testers: 10,
  demoClock: false,
};

export async function createDraft(h: Harness, builder: User, body: Partial<CreateCampaignBody> = {}): Promise<BuilderCampaignDto> {
  const res = await call<BuilderCampaignDto>(h, "POST", "/api/campaigns", { user: builder, body: { ...VALIDATION_DEFAULTS, ...body } });
  if (res.status !== 201) throw new Error(`create failed ${res.status} ${res.raw}`);
  return res.body;
}

/** Lock `amount` as a Received tranche and move the campaign to funding, as the tranche service would. */
export async function fund(h: Harness, campaignId: string, amount: bigint = 100_000n * CKB): Promise<void> {
  const last = await h.db.selectFrom("tranche").select("idx").where("campaign_id", "=", campaignId).orderBy("idx", "desc").executeTakeFirst();
  await h.db
    .insertInto("tranche")
    .values({
      campaign_id: campaignId,
      idx: (last?.idx ?? -1) + 1,
      amount_shannons: amount,
      payment_hash: `0x${randomBytes(32).toString("hex")}`,
      preimage_enc: randomBytes(48),
      final_expiry_delta_ms: 9_600_000n,
      tlc_expiry_limit_ms: 432_000_000n,
      hold_ms: 432_000_000n,
      status: "received",
      received_at: new Date(),
    })
    .execute();
  await h.db.updateTable("campaign").set({ status: "funding" }).where("id", "=", campaignId).where("status", "=", "draft").execute();
}

export async function liveCampaign(h: Harness, builder: User, body: Partial<CreateCampaignBody> = {}, amount?: bigint): Promise<BuilderCampaignDto> {
  const draft = await createDraft(h, builder, body);
  await fund(h, draft.id, amount);
  const res = await call<BuilderCampaignDto>(h, "POST", `/api/campaigns/${draft.id}/publish`, { user: builder, body: { policyAttested: true } });
  if (res.status !== 200) throw new Error(`publish failed ${res.status} ${res.raw}`);
  return res.body;
}

let addressSeq = 0;
export async function makeTester(h: Harness, name?: string, opts: { country?: string; node?: boolean } = {}): Promise<Tester> {
  const user = await h.login("tester", name);
  if (opts.country) await h.db.updateTable("account").set({ country_declared: opts.country }).where("id", "=", user.accountId).execute();
  const pubkey = `03${randomBytes(32).toString("hex")}`;
  if (opts.node !== false) {
    const network = h.ctx.env.PROBA_NETWORK;
    await registerNode(h.db, user.accountId, pubkey, `${network === "mainnet" ? "ckb1" : "ckt1"}${"q".repeat(40)}${(addressSeq++).toString(36).padStart(6, "0")}`, network);
    h.hub.addPayee(pubkey);
    // The node comes online with a ready channel: the presence path drops the outbox's short channel memo.
    await h.payouts.wakePayee(pubkey);
  }
  return { ...user, pubkey };
}

export async function enroll(h: Harness, tester: User, campaignId: string, headers: Record<string, string> = {}): Promise<void> {
  const res = await call(h, "POST", `/api/campaigns/${campaignId}/enroll`, { user: tester, headers });
  if (res.status !== 200 && res.status !== 201) throw new Error(`enroll failed ${res.status} ${res.raw}`);
}

export async function claim(h: Harness, tester: User, stepId: string, occurrenceKey?: string): Promise<ClaimDto> {
  const res = await call<ClaimDto>(h, "POST", "/api/claims", { user: tester, body: { stepId, occurrenceKey } });
  if (res.status !== 201 && res.status !== 200) throw new Error(`claim failed ${res.status} ${res.raw}`);
  return res.body;
}

export function sha256(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Random bytes that start the way a WebM or MP4 file does: no two alike, and accepted where ffmpeg is not asked. */
export const fakeWebm = (n: number): Buffer => Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), randomBytes(Math.max(0, n - 4))]);
export const fakeMp4 = (n: number): Buffer => Buffer.concat([Buffer.from("\0\0\0\x18ftypisom", "latin1"), randomBytes(Math.max(0, n - 12))]);

export async function upload(h: Harness, tester: User, claimId: string, data: Buffer, opts: { mime?: string; durationS?: number; proof?: string } = {}): Promise<Res<EvidenceUploadDto>> {
  const headers: Record<string, string> = { "content-type": opts.mime ?? "video/webm" };
  if (opts.durationS !== undefined) headers["x-proba-duration-s"] = String(opts.durationS);
  return call<EvidenceUploadDto>(h, "POST", `/api/claims/${claimId}/evidence${opts.proof ? `?proof=${opts.proof}` : ""}`, { user: tester, headers, payload: data });
}

/** An invoice from the tester's node for this claim's payout, description bound to the evidence hash. */
export function testerInvoice(tester: Tester, campaignId: string, claimId: string, evidenceSha256: string, amount: bigint, patch: Partial<Parameters<typeof fakeInvoice>[0]> = {}) {
  const { preimage, paymentHash } = newPreimage();
  const invoice = fakeInvoice({
    amount,
    paymentHash,
    preimage,
    payeePubkey: tester.pubkey,
    description: stepPayoutDescription(campaignId, claimId, evidenceSha256),
    ...patch,
  });
  return { invoice, preimage, paymentHash };
}

export function stepOf(c: { steps: StepDto[] }, kind: StepDto["kind"]): StepDto {
  const s = c.steps.find((x) => x.kind === kind);
  if (!s) throw new Error(`no ${kind} step`);
  return s;
}

/** Claim, upload a unique recording and submit with a valid invoice. Returns the submission response. */
export async function recordAndSubmit(
  h: Harness,
  tester: Tester,
  campaign: { id: string; steps: StepDto[] },
  step: StepDto,
  opts: { durationS?: number; form?: Record<string, unknown>; occurrenceKey?: string; data?: Buffer } = {},
) {
  const c = await claim(h, tester, step.id, opts.occurrenceKey);
  const data = opts.data ?? fakeWebm(2048);
  const durationS = opts.durationS ?? step.minDurationS ?? 10;
  const up = await upload(h, tester, c.id, data, { durationS });
  if (up.status !== 201) throw new Error(`upload failed ${up.status} ${up.raw}`);
  const inv = testerInvoice(tester, campaign.id, c.id, up.body.sha256, BigInt(step.payoutShannons));
  const res = await call<SubmissionDetailDto>(h, "POST", `/api/claims/${c.id}/submit`, {
    user: tester,
    body: { uploadId: up.body.uploadId, evidenceSha256: up.body.sha256, durationS, form: opts.form ?? {}, payoutInvoice: inv.invoice },
  });
  return { claim: c, upload: up.body, invoice: inv, res };
}

export const BUG_FORM = { title: "Checkout freezes", steps: "Open cart, tap pay twice", expected: "One payment", actual: "App freezes", device: "Pixel 7, Chrome 131" };

/**
 * Let `ms` pass for a campaign: everything that has happened in it, and every deadline, moves that far into the past. What
 * the app asks the clock then is what it would ask on that day.
 */
export async function passTime(h: Harness, campaignId: string, ms: number): Promise<void> {
  const back = sql`make_interval(secs => ${ms / 1000}::float8)`;
  const move = (columns: string[]) => sql.join(columns.map((c) => sql`${sql.ref(c)} = ${sql.ref(c)} - ${back}`));
  const mine = sql`(SELECT id FROM enrollment WHERE campaign_id = ${campaignId})`;
  await sql`UPDATE campaign SET ${move(["published_at", "closes_at", "paused_at"])} WHERE id = ${campaignId}`.execute(h.db);
  await sql`UPDATE campaign_pause SET ${move(["started_at", "ended_at"])} WHERE campaign_id = ${campaignId}`.execute(h.db);
  await sql`UPDATE enrollment SET ${move(["created_at", "active_since", "released_at", "email_at", "added_at"])} WHERE campaign_id = ${campaignId}`.execute(h.db);
  await sql`UPDATE claim SET ${move(["created_at", "started_at", "expires_at"])} WHERE enrollment_id IN ${mine}`.execute(h.db);
  await sql`UPDATE submission SET ${move(["created_at", "decided_at", "review_due_at", "appeal_until"])} WHERE campaign_id = ${campaignId}`.execute(h.db);
  await sql`UPDATE appeal SET ${move(["created_at", "due_at", "resolved_at"])} WHERE submission_id IN (SELECT id FROM submission WHERE campaign_id = ${campaignId})`.execute(h.db);
  await sql`UPDATE app_problem SET ${move(["created_at", "resolved_at"])} WHERE campaign_id = ${campaignId}`.execute(h.db);
  await sql`UPDATE tranche SET ${move(["created_at", "received_at", "settle_deadline_at", "tlc_expiry_at", "settle_requested_at", "settled_at"])} WHERE campaign_id = ${campaignId}`.execute(h.db);
}
