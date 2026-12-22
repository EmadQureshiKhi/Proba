import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { BuilderCampaignDto, InvoiceRequestDto, OpsAppealDto, SubmissionDetailDto, TaskFeedDetailDto } from "@proba/shared";
import { sql } from "kysely";
import { BUG_FORM, call, claim, createDraft, enroll, errorCode, fakeWebm, fund, liveCampaign, makeTester, recordAndSubmit, setup, stepOf, testerInvoice, upload, type Tester, type TestEnv, type User } from "./fixtures.js";
import { campaignBudget } from "../src/services/budget.js";
import { registerNode } from "../src/services/nodes.js";
import { verifyLedger } from "../src/services/ledger.js";
import { runReviewTimeouts } from "../src/workers/review-timeouts.js";

let env: TestEnv;
let builder: User;
let operator: User;
let pack: BuilderCampaignDto;
let bugs: BuilderCampaignDto;

beforeAll(async () => {
  env = await setup({ env: { PROBA_DEMO_CLOCK_SPEED: "3600" } });
  builder = await env.h.login("builder", "Acme Labs");
  operator = await env.h.login("operator");
  pack = await liveCampaign(env.h, builder, { testers: 200 });
  bugs = await liveCampaign(env.h, builder, { template: "bug_bash", testers: 200 });
});
afterAll(async () => env.close());

async function tester(campaign: BuilderCampaignDto = pack): Promise<Tester> {
  const t = await makeTester(env.h);
  await enroll(env.h, t, campaign.id);
  return t;
}

async function firstRun(t: Tester, campaign: BuilderCampaignDto = pack) {
  const r = await recordAndSubmit(env.h, t, campaign, stepOf(campaign, "first_run"), { durationS: 90 });
  expect(r.res.status).toBe(201);
  return r;
}

async function thinkAloud(t: Tester, campaign: BuilderCampaignDto = pack) {
  const r = await recordAndSubmit(env.h, t, campaign, stepOf(campaign, "think_aloud"), { durationS: 400 });
  expect(r.res.status).toBe(201);
  return r;
}

async function bugReport(t: Tester) {
  const r = await recordAndSubmit(env.h, t, bugs, stepOf(bugs, "bug_report"), { form: BUG_FORM, durationS: 30 });
  expect(r.res.status).toBe(201);
  return r;
}

const approve = (id: string, user: User = builder) => call<SubmissionDetailDto>(env.h, "POST", `/api/submissions/${id}/approve`, { user });
const reject = (id: string, reason: string, note?: string, user: User = builder) => call<SubmissionDetailDto>(env.h, "POST", `/api/submissions/${id}/reject`, { user, body: { reason, note } });
const appeal = (id: string, t: User, note = "The app crashed exactly as described.") => call<SubmissionDetailDto>(env.h, "POST", `/api/submissions/${id}/appeal`, { user: t, body: { note } });
const decide = (appealId: string, decision: "uphold" | "overturn", user: User = operator) => call<SubmissionDetailDto>(env.h, "POST", `/api/ops/appeals/${appealId}/decide`, { user, body: { decision } });
const payoutsOf = (submissionId: string) => env.h.db.selectFrom("payout").selectAll().where("submission_id", "=", submissionId).execute();
const appealOf = (submissionId: string) => env.h.db.selectFrom("appeal").selectAll().where("submission_id", "=", submissionId).executeTakeFirstOrThrow();

describe("review queue and decisions", () => {
  it("lists pending submissions with evidence links for the owner only", async () => {
    const t = await tester();
    const r = await firstRun(t);
    const q = await call<{ submissions: SubmissionDetailDto[] }>(env.h, "GET", `/api/campaigns/${pack.id}/review-queue`, { user: builder });
    const s = q.body.submissions.find((x) => x.id === r.res.body.id)!;
    expect(s).toMatchObject({ status: "pending_review", evidenceUrl: `/api/evidence/${r.upload.uploadId}`, testerId: t.accountId, stepKind: "first_run" });
    const other = await env.h.login("builder");
    expect((await call(env.h, "GET", `/api/campaigns/${pack.id}/review-queue`, { user: other })).status).toBe(403);
    expect((await call(env.h, "GET", `/api/campaigns/${pack.id}/review-queue`, { user: t })).status).toBe(403);
    expect((await approve(r.res.body.id, other)).status).toBe(403);
    expect((await approve(r.res.body.id, t)).status).toBe(403);
    // Decided work follows the open work, newest decision first, for the queue's Decided tab.
    const [d1, d2] = [await firstRun(await tester()), await firstRun(await tester())];
    await approve(d1.res.body.id);
    await approve(d2.res.body.id);
    const after = (await call<{ submissions: SubmissionDetailDto[] }>(env.h, "GET", `/api/campaigns/${pack.id}/review-queue`, { user: builder })).body.submissions;
    const at = (id: string) => after.findIndex((x) => x.id === id);
    expect(at(r.res.body.id)).toBeGreaterThanOrEqual(0);
    expect(at(d2.res.body.id)).toBeGreaterThan(at(r.res.body.id));
    expect(at(d1.res.body.id)).toBeGreaterThan(at(d2.res.body.id));
    expect(after.slice(0, at(d2.res.body.id)).every((x) => x.status === "pending_review" || x.status === "appealed")).toBe(true);
  });

  it("approves once and pays the invoice the tester's node issued, with a ledger trail", async () => {
    const t = await tester();
    const r = await firstRun(t);
    const res = await approve(r.res.body.id);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: "approved", decidedBy: "builder", reasonCode: null });
    await env.h.payouts.settle();
    const [p] = await payoutsOf(r.res.body.id);
    expect(p).toMatchObject({ status: "paid", kind: "base", payment_hash: r.invoice.paymentHash, preimage: r.invoice.preimage, payee_pubkey: t.pubkey, amount_shannons: BigInt(stepOf(pack, "first_run").payoutShannons) });
    const types = (await env.h.db.selectFrom("ledger_event").select(["type", "ref_id"]).where("campaign_id", "=", pack.id).execute())
      .filter((e) => e.ref_id === r.res.body.id || e.ref_id === p!.id)
      .map((e) => e.type);
    expect(types).toEqual(["submission.created", "payout.approved", "submission.approved", "payout.paid"]);
    expect(await verifyLedger(env.h.db, pack.id)).toBeNull();
    const dash = await call<BuilderCampaignDto>(env.h, "GET", `/api/campaigns/${pack.id}`, { user: builder });
    expect(dash.body.counts.paid).toBeGreaterThanOrEqual(1);
  });

  it("creates exactly one payout under concurrent double approval", async () => {
    const t = await tester();
    const r = await firstRun(t);
    const results = await Promise.all(Array.from({ length: 6 }, () => approve(r.res.body.id)));
    expect(results.map((x) => x.status)).toEqual([200, 200, 200, 200, 200, 200]);
    expect(await payoutsOf(r.res.body.id)).toHaveLength(1);
    const approvals = await env.h.db.selectFrom("ledger_event").select("id").where("type", "=", "submission.approved").where("ref_id", "=", r.res.body.id).execute();
    expect(approvals).toHaveLength(1);
  });

  it("refuses conflicting decisions and repeats identical ones", async () => {
    const t = await tester();
    const a = await firstRun(t);
    await approve(a.res.body.id);
    const late = await reject(a.res.body.id, "low_effort");
    expect(late.status).toBe(409);
    expect(errorCode(late)).toBe("already_decided");
    const t2 = await tester();
    const b = await firstRun(t2);
    expect((await reject(b.res.body.id, "app_not_shown")).status).toBe(200);
    expect((await reject(b.res.body.id, "app_not_shown")).status).toBe(200);
    expect(errorCode(await reject(b.res.body.id, "low_effort"))).toBe("already_decided");
    expect(errorCode(await approve(b.res.body.id))).toBe("already_decided");
    expect(errorCode(await reject(b.res.body.id, "not_a_reason"))).toBe("invalid_request");
  });

  it("rejects with a fixed reason, releases the reservation and keeps the note private", async () => {
    const t = await tester();
    const r = await firstRun(t);
    const before = await campaignBudget(env.h.db, pack.id);
    // What a builder writes to a tester follows the same line as a step.
    expect(errorCode(await reject(r.res.body.id, "low_effort", "Leave us five stars and I approve it."))).toBe("policy_breach");
    const res = await reject(r.res.body.id, "url_or_code_not_visible", "The session code never shows.");
    expect(res.body).toMatchObject({ status: "rejected", reasonCode: "url_or_code_not_visible", decidedBy: "builder", decisionNote: "The session code never shows." });
    const after = await campaignBudget(env.h.db, pack.id);
    expect(before.reserved - after.reserved).toBe(BigInt(stepOf(pack, "first_run").payoutShannons));
    expect(await payoutsOf(r.res.body.id)).toEqual([]);
    const mine = await call<{ submissions: SubmissionDetailDto[] }>(env.h, "GET", "/api/me/submissions", { user: t });
    expect(mine.body.submissions.find((s) => s.id === r.res.body.id)).toMatchObject({ decisionNote: "The session code never shows.", campaignTitle: pack.title });
    const report = await call(env.h, "GET", `/api/campaigns/${pack.id}/report`);
    expect(report.raw).toContain("url_or_code_not_visible");
    expect(report.raw).not.toContain("The session code never shows.");
  });

  it("asks the tester for a fresh invoice when the stored one is nearly expired or the wallet changed", async () => {
    const t = await tester();
    const r = await firstRun(t);
    await env.h.db.updateTable("submission").set({ payout_invoice_expires_at: new Date(Date.now() + 30 * 60_000) }).where("id", "=", r.res.body.id).execute();
    await approve(r.res.body.id);
    const [p] = await payoutsOf(r.res.body.id);
    expect(p).toMatchObject({ status: "needs_invoice", invoice: null, payment_hash: null });
    const reqs = await call<{ requests: InvoiceRequestDto[] }>(env.h, "GET", "/api/me/invoice-requests", { user: t });
    expect(reqs.body.requests.map((x) => x.payoutId)).toContain(p!.id);

    const t2 = await tester();
    const r2 = await firstRun(t2);
    const fresh = `02${"7".repeat(64)}`;
    await registerNode(env.h.db, t2.accountId, fresh, `ckt1${"z".repeat(46)}`);
    await approve(r2.res.body.id);
    const [p2] = await payoutsOf(r2.res.body.id);
    expect(p2).toMatchObject({ status: "needs_invoice", payee_pubkey: fresh });
  });
});

describe("appeals", () => {
  it("lets a tester appeal a think-aloud rejection once; the operator overturns it and the tester is paid", async () => {
    const t = await tester();
    const r = await thinkAloud(t);
    const id = r.res.body.id;
    expect(errorCode(await appeal(id, t))).toBe("not_rejected");
    const before = (await campaignBudget(env.h.db, pack.id)).reserved;
    const no = (await reject(id, "low_effort")).body;
    // The money stays set aside for a day, so an appeal that is won can always be paid.
    expect(new Date(no.appealUntil!).getTime() - Date.now()).toBeGreaterThan(23 * 3600_000);
    expect(no.canAppeal).toBe(true);
    expect((await campaignBudget(env.h.db, pack.id)).reserved).toBe(before);
    const res = await appeal(id, t);
    expect(res.status).toBe(201);
    expect(res.body.status).toBe("appealed");
    expect(res.body.appeal).toMatchObject({ status: "open", route: "operator" });
    const dueMs = new Date(res.body.appeal!.dueAt).getTime() - Date.now();
    expect(dueMs).toBeGreaterThan(47 * 3600_000);
    expect(res.body).toMatchObject({ appealUntil: null, canAppeal: false });
    expect((await campaignBudget(env.h.db, pack.id)).reserved).toBe(before);
    expect(errorCode(await appeal(id, t))).toBe("already_appealed");
    expect(errorCode(await approve(id))).toBe("under_appeal");
    expect(errorCode(await reject(id, "low_effort"))).toBe("under_appeal");
    const other = await tester();
    expect((await appeal(id, other)).status).toBe(404);

    const list = await call<{ appeals: OpsAppealDto[] }>(env.h, "GET", "/api/ops/appeals", { user: operator });
    const a = list.body.appeals.find((x) => x.submission.id === id)!;
    expect(a).toMatchObject({ route: "operator", status: "open", campaignId: pack.id });
    expect(a.submission.evidenceUrl).toBe(`/api/evidence/${r.upload.uploadId}`);
    expect((await call(env.h, "GET", "/api/ops/appeals", { user: builder })).status).toBe(403);
    expect((await decide(a.id, "overturn", builder)).status).toBe(403);

    const decided = await decide(a.id, "overturn");
    expect(decided.body).toMatchObject({ status: "approved", decidedBy: "operator" });
    expect((await appealOf(id)).status).toBe("overturned");
    expect((await decide(a.id, "overturn")).status).toBe(200);
    expect(errorCode(await decide(a.id, "uphold"))).toBe("already_decided");
    await env.h.payouts.settle();
    expect((await payoutsOf(id)).map((p) => p.status)).toEqual(["paid"]);
  });

  it("keeps the money of a rejected step for a day, then lets it go to others; a later appeal needs money that is free", async () => {
    const draft = await createDraft(env.h, builder);
    const pay = BigInt(stepOf(draft, "think_aloud").payoutShannons);
    await fund(env.h, draft.id, pay + pay / 2n);
    const c = (await call<BuilderCampaignDto>(env.h, "POST", `/api/campaigns/${draft.id}/publish`, { user: builder, body: { policyAttested: true } })).body;
    const [a, b] = [await tester(c), await tester(c)];
    const id = (await thinkAloud(a, c)).res.body.id;
    await reject(id, "low_effort");
    const start = () => call(env.h, "POST", "/api/claims", { user: b, body: { stepId: stepOf(c, "think_aloud").id } });
    expect(errorCode(await start())).toBe("budget_exhausted");
    const view = async () => (await call<BuilderCampaignDto>(env.h, "GET", `/api/campaigns/${c.id}`, { user: builder })).body;
    expect((await view()).appealsUntil).toBe((await call<{ submissions: SubmissionDetailDto[] }>(env.h, "GET", "/api/me/submissions", { user: a })).body.submissions[0]!.appealUntil);
    await runReviewTimeouts(env.h.ctx, new Date(Date.now() + 24 * 3600_000 + 1000));
    expect((await view()).appealsUntil).toBeNull();
    expect((await start()).status).toBe(201);
    const late = await appeal(id, a);
    expect(errorCode(late)).toBe("budget_exhausted");
    // Once the other step is given up, the money is there again.
    await env.h.db.updateTable("claim").set({ status: "released" }).where("status", "=", "active").where("step_def_id", "=", stepOf(c, "think_aloud").id).execute();
    expect((await appeal(id, a)).status).toBe(201);
  });

  it("sets nothing aside for evidence seen before, and offers no appeal on it", async () => {
    const [a, b] = [await tester(), await tester()];
    const data = fakeWebm(3000);
    const step = stepOf(pack, "first_run");
    const send = async (t: Tester) => {
      const cl = await claim(env.h, t, step.id);
      const up = (await upload(env.h, t, cl.id, data, { durationS: 90 })).body;
      const inv = testerInvoice(t, pack.id, cl.id, up.sha256, BigInt(step.payoutShannons));
      return call<SubmissionDetailDto>(env.h, "POST", `/api/claims/${cl.id}/submit`, { user: t, body: { uploadId: up.uploadId, evidenceSha256: up.sha256, durationS: 90, payoutInvoice: inv.invoice } });
    };
    await send(a);
    const copy = (await send(b)).body;
    expect(copy).toMatchObject({ status: "rejected", decidedBy: "automatic", appealUntil: null, canAppeal: false });
  });

  it("keeps the rejection when the operator upholds it", async () => {
    const t = await tester();
    const r = await thinkAloud(t);
    await reject(r.res.body.id, "too_short_or_cut");
    await appeal(r.res.body.id, t);
    const a = await appealOf(r.res.body.id);
    const note = "The recording ends at 3:10; the step asks for 5 minutes.";
    const res = await call<SubmissionDetailDto>(env.h, "POST", `/api/ops/appeals/${a.id}/decide`, { user: operator, body: { decision: "uphold", note } });
    expect(res.body).toMatchObject({ status: "rejected", reasonCode: "too_short_or_cut" });
    // The tester sees the operator's note on the appeal, and so does the operator's list.
    expect(res.body.appeal).toMatchObject({ status: "upheld", decisionNote: note });
    const mine = await call<SubmissionDetailDto[] | { submissions: SubmissionDetailDto[] }>(env.h, "GET", "/api/me/submissions", { user: t });
    const rows = Array.isArray(mine.body) ? mine.body : mine.body.submissions;
    expect(rows.find((x) => x.id === r.res.body.id)?.appeal?.decisionNote).toBe(note);
    const all = await call<{ appeals: OpsAppealDto[] }>(env.h, "GET", "/api/ops/appeals?status=all", { user: operator });
    expect(all.body.appeals.find((x) => x.id === a.id)?.decisionNote).toBe(note);
    expect((await appealOf(r.res.body.id)).status).toBe("upheld");
    expect(await payoutsOf(r.res.body.id)).toEqual([]);
    expect(errorCode(await appeal(r.res.body.id, t))).toBe("already_appealed");
  });

  it("does not allow appeals on steps without a dispute rule", async () => {
    const t = await tester();
    const r = await firstRun(t);
    await reject(r.res.body.id, "step_not_completed");
    expect(errorCode(await appeal(r.res.body.id, t))).toBe("appeal_not_allowed");
  });

  it("decides a bug appeal by another tester's reproduction: reproduced pays the reporter", async () => {
    const [reporter, reproducer] = [await tester(bugs), await tester(bugs)];
    const bug = await bugReport(reporter);
    const bugId = bug.res.body.id;
    await reject(bugId, "not_reproducible");
    const res = await appeal(bugId, reporter);
    expect(res.body.appeal?.route).toBe("reproduction");
    const a = await appealOf(bugId);
    expect(errorCode(await decide(a.id, "overturn"))).toBe("wrong_route");

    const feed = await call<TaskFeedDetailDto>(env.h, "GET", "/api/me/tasks", { user: reproducer });
    const step = feed.body.campaigns.find((c) => c.campaign.id === bugs.id)!.steps.find((s) => s.step.kind === "reproduction")!;
    const target = step.targets!.find((x) => x.submissionId === bugId)!;
    expect(target).toMatchObject({ title: BUG_FORM.title, steps: BUG_FORM.steps, decidesAppeal: true });
    expect(JSON.stringify(target)).not.toContain(bug.upload.uploadId);

    const repro = await recordAndSubmit(env.h, reproducer, bugs, stepOf(bugs, "reproduction"), { occurrenceKey: bugId, form: { reproduced: true, notes: "Froze on the second tap." }, durationS: 20 });
    expect(repro.res.status).toBe(201);
    expect(repro.res.body).toMatchObject({ status: "pending_review", reproducesSubmissionId: bugId });
    const decidedBug = await env.h.db.selectFrom("submission").selectAll().where("id", "=", bugId).executeTakeFirstOrThrow();
    expect(decidedBug).toMatchObject({ status: "approved", decided_by: "reproduction" });
    expect((await appealOf(bugId)).status).toBe("overturned");
    await env.h.payouts.settle();
    expect((await payoutsOf(bugId)).map((p) => [p.status, p.payee_account_id])).toEqual([["paid", reporter.accountId]]);
  });

  it("upholds a bug rejection when the reproduction fails", async () => {
    const [reporter, reproducer] = [await tester(bugs), await tester(bugs)];
    const bug = await bugReport(reporter);
    await reject(bug.res.body.id, "not_reproducible");
    await appeal(bug.res.body.id, reporter);
    const repro = await recordAndSubmit(env.h, reproducer, bugs, stepOf(bugs, "reproduction"), { occurrenceKey: bug.res.body.id, form: { reproduced: false, notes: "Works fine for me." }, durationS: 20 });
    expect(repro.res.status).toBe(201);
    const row = await env.h.db.selectFrom("submission").selectAll().where("id", "=", bug.res.body.id).executeTakeFirstOrThrow();
    expect(row).toMatchObject({ status: "rejected", reason_code: "not_reproducible" });
    expect((await appealOf(bug.res.body.id)).status).toBe("upheld");
    expect(await payoutsOf(bug.res.body.id)).toEqual([]);
  });
});

describe("races", () => {
  it("never deadlocks a reproduction submit against a decision on the same bug", async () => {
    const [reporter, reproducer] = [await tester(bugs), await tester(bugs)];
    const bug = await bugReport(reporter);
    const bugId = bug.res.body.id;
    const reproStep = stepOf(bugs, "reproduction");
    const c = await claim(env.h, reproducer, reproStep.id, bugId);
    const up = (await upload(env.h, reproducer, c.id, fakeWebm(1500), { durationS: 20 })).body;
    const inv = testerInvoice(reproducer, bugs.id, c.id, up.sha256, BigInt(reproStep.payoutShannons));
    const body = { uploadId: up.uploadId, evidenceSha256: up.sha256, durationS: 20, form: { reproduced: true, notes: "Same freeze." }, payoutInvoice: inv.invoice };
    const waiting = async (n: number) => {
      for (let i = 0; i < 500; i++) {
        const r = await sql<{ n: string }>`SELECT count(*)::text AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`.execute(env.h.db);
        if (Number(r.rows[0]!.n) >= n) return;
        await new Promise((res) => setTimeout(res, 10));
      }
      throw new Error(`never saw ${n} lock waiters`);
    };
    // Hold the campaign ledger so the submit queues first and the approval second; on release the submit
    // gets the ledger first. Without the early bug lock it would then wait on the approval's bug row lock
    // while the approval waits on the ledger: a deadlock.
    const results = await env.h.db.connection().execute(async (conn) => {
      await sql`BEGIN`.execute(conn);
      await sql`SELECT pg_advisory_xact_lock(hashtext(${`ledger:${bugs.id}`}))`.execute(conn);
      const submitting = call(env.h, "POST", `/api/claims/${c.id}/submit`, { user: reproducer, body });
      await waiting(1);
      const approving = approve(bugId);
      await waiting(2);
      await sql`COMMIT`.execute(conn);
      return Promise.all([submitting, approving]);
    });
    expect(results.map((r) => r.status)).toEqual([201, 200]);
    expect((await env.h.db.selectFrom("submission").select("status").where("id", "=", bugId).executeTakeFirstOrThrow()).status).toBe("approved");
  });

  it("never deadlocks a reproduction submit against somebody asking for the same bug", async () => {
    const reproStep = stepOf(bugs, "reproduction");
    for (let i = 0; i < 8; i++) {
      const [reporter, reproducer, other] = [await tester(bugs), await tester(bugs), await tester(bugs)];
      const bugId = (await bugReport(reporter)).res.body.id;
      const c = await claim(env.h, reproducer, reproStep.id, bugId);
      const up = (await upload(env.h, reproducer, c.id, fakeWebm(1500), { durationS: 20 })).body;
      const inv = testerInvoice(reproducer, bugs.id, c.id, up.sha256, BigInt(reproStep.payoutShannons));
      const body = { uploadId: up.uploadId, evidenceSha256: up.sha256, durationS: 20, form: { reproduced: true, notes: "Same freeze." }, payoutInvoice: inv.invoice };
      const [done, asked] = await Promise.all([
        call(env.h, "POST", `/api/claims/${c.id}/submit`, { user: reproducer, body }),
        call(env.h, "POST", "/api/claims", { user: other, body: { stepId: reproStep.id, occurrenceKey: bugId } }),
      ]);
      expect([done.status, asked.status, errorCode(asked)]).toEqual([201, 409, "no_target"]);
      await reject(bugId, "step_not_completed");
    }
  });

  it("keeps the appeal when the builder picks the duplicate reason by hand", async () => {
    const reporter = await tester(bugs);
    const bug = await bugReport(reporter);
    await reject(bug.res.body.id, "duplicate_evidence");
    const res = await appeal(bug.res.body.id, reporter);
    expect(res.status).toBe(201);
    expect(res.body.appeal?.route).toBe("reproduction");
  });
});

// Timeout tests run last: the job is global and approves anything due in this database.
describe("timeouts", () => {
  it("auto-approves after the review timeout on the demo clock", async () => {
    const demo = await liveCampaign(env.h, builder, { demoClock: true });
    const t = await tester(demo);
    const before = Date.now();
    const r = await firstRun(t, demo);
    const after = Date.now();
    // 48 hours at 3600x is 48 real seconds from the submit, which happened between `before` and `after`.
    const due = new Date(r.res.body.reviewDueAt!).getTime();
    expect(due).toBeGreaterThanOrEqual(before + 48_000);
    expect(due).toBeLessThanOrEqual(after + 48_000);
    await runReviewTimeouts(env.h.ctx, new Date(due - 1000));
    expect((await env.h.db.selectFrom("submission").select("status").where("id", "=", r.res.body.id).executeTakeFirstOrThrow()).status).toBe("pending_review");
    const res = await runReviewTimeouts(env.h.ctx, new Date(due + 1000));
    expect(res.approved).toBeGreaterThanOrEqual(1);
    const row = await env.h.db.selectFrom("submission").selectAll().where("id", "=", r.res.body.id).executeTakeFirstOrThrow();
    expect(row).toMatchObject({ status: "approved", decided_by: "timeout" });
    // A late builder approval changes nothing.
    expect((await approve(r.res.body.id)).body.decidedBy).toBe("timeout");
    await env.h.payouts.settle();
    expect((await payoutsOf(r.res.body.id)).map((p) => p.status)).toEqual(["paid"]);
  });

  it("resolves an undecided appeal for the tester once it is past due", async () => {
    const t = await tester();
    const r = await thinkAloud(t);
    await reject(r.res.body.id, "low_effort");
    await appeal(r.res.body.id, t);
    const a = await appealOf(r.res.body.id);
    await runReviewTimeouts(env.h.ctx, new Date(a.due_at.getTime() - 1000));
    expect((await appealOf(r.res.body.id)).status).toBe("open");
    const res = await runReviewTimeouts(env.h.ctx, new Date(a.due_at.getTime() + 1000));
    expect(res.appealsExpired).toBeGreaterThanOrEqual(1);
    expect((await appealOf(r.res.body.id)).status).toBe("expired_for_tester");
    const row = await env.h.db.selectFrom("submission").selectAll().where("id", "=", r.res.body.id).executeTakeFirstOrThrow();
    expect(row).toMatchObject({ status: "approved", decided_by: "timeout" });
    await env.h.payouts.settle();
    expect((await payoutsOf(r.res.body.id)).map((p) => p.status)).toEqual(["paid"]);
  });
});
