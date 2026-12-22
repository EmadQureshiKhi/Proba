/** Between publishing and closing: pausing, ending by itself, testers saying the app does not work, and late work. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  LATE_WINDOW_S,
  PAUSE_MAX_S,
  RESUME_MIN_S,
  type AppProblemDto,
  type BuilderCampaignDto,
  type CreateCampaignBody,
  type PublicCampaignDto,
  type StepInput,
  type SubmissionDetailDto,
  type TaskFeedDetailDto,
} from "@proba/shared";
import {
  call,
  claim,
  createDraft,
  enroll,
  errorCode,
  fakeWebm,
  fund,
  liveCampaign,
  makeTester,
  recordAndSubmit,
  setup,
  stepOf,
  testerInvoice,
  upload,
  type TestEnv,
  type Tester,
  type User,
} from "./fixtures.js";
import { campaignBudget } from "../src/services/budget.js";
import type { ProbaEvent } from "../src/services/events.js";
import { endDueCampaigns } from "../src/services/running.js";
import { runCampaignCloser } from "../src/workers/campaign-closer.js";
import { runClaimExpiry } from "../src/workers/claim-expiry.js";
import { runReviewTimeouts } from "../src/workers/review-timeouts.js";

const DAY = 86_400_000;
const HOUR = 3_600_000;

let env: TestEnv;
let builder: User;
const events: ProbaEvent[] = [];

beforeAll(async () => {
  env = await setup();
  builder = await env.h.login("builder");
  env.h.bus.subscribe((e) => events.push(e));
});
afterAll(async () => env.close());

const db = () => env.h.db;
const pause = (id: string, body: unknown = {}, user: User = builder) => call<BuilderCampaignDto>(env.h, "POST", `/api/campaigns/${id}/pause`, { user, body });
const resume = (id: string, user: User = builder) => call<BuilderCampaignDto>(env.h, "POST", `/api/campaigns/${id}/resume`, { user, body: {} });
const close = (id: string) => call<BuilderCampaignDto>(env.h, "POST", `/api/campaigns/${id}/close`, { user: builder });
const row = (id: string) => db().selectFrom("campaign").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
const claimRow = (id: string) => db().selectFrom("claim").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
const setClaim = (id: string, expiresAt: Date, status: "active" | "expired" = "active") => db().updateTable("claim").set({ expires_at: expiresAt, status }).where("id", "=", id).execute();
const ledger = async (id: string) => (await db().selectFrom("ledger_event").select(["type", "data"]).where("campaign_id", "=", id).orderBy("seq").execute()).map((e) => ({ type: e.type, data: e.data as Record<string, unknown> }));
const feed = async (t: Tester, campaignId: string) => (await call<TaskFeedDetailDto>(env.h, "GET", "/api/me/tasks", { user: t })).body.campaigns.find((c) => c.campaign.id === campaignId)!;
const feedStep = async (t: Tester, campaignId: string, stepId: string) => (await feed(t, campaignId)).steps.find((s) => s.step.id === stepId)!;
const problem = (t: Tester, claimId: string, body: unknown = { kind: "cannot_open", note: "It stays white after the splash screen." }) => call(env.h, "POST", `/api/claims/${claimId}/problem`, { user: t, body });

async function joined(campaignId: string): Promise<Tester> {
  const t = await makeTester(env.h);
  await enroll(env.h, t, campaignId);
  return t;
}

/** Make the pause look older than it is. */
async function pausedFor(id: string, ms: number): Promise<void> {
  const at = new Date(Date.now() - ms);
  await db().updateTable("campaign").set({ paused_at: at }).where("id", "=", id).execute();
  await db().updateTable("campaign_pause").set({ started_at: at }).where("campaign_id", "=", id).where("ended_at", "is", null).execute();
}

describe("pausing", () => {
  it("stops joining and starting, says why, and counts nobody's time", async () => {
    const c = await liveCampaign(env.h, builder);
    const fr = stepOf(c, "first_run");
    const t = await joined(c.id);
    const cl = await claim(env.h, t, fr.id);
    const before = Date.now();
    const res = await pause(c.id, { note: "Our server is down." });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("live");
    expect(res.body.pause?.note).toBe("Our server is down.");
    expect(new Date(res.body.pause!.endsAt).getTime() - new Date(res.body.pause!.since).getTime()).toBe(PAUSE_MAX_S * 1000);

    expect(errorCode(await call(env.h, "POST", `/api/campaigns/${c.id}/enroll`, { user: await makeTester(env.h) }))).toBe("paused");
    const think = stepOf(c, "think_aloud");
    expect(errorCode(await call(env.h, "POST", "/api/claims", { user: t, body: { stepId: think.id } }))).toBe("paused");
    expect((await feedStep(t, c.id, think.id)).blocked).toBe("paused");

    // The running claim keeps the time it had; it is parked, not expired, for as long as a pause can last.
    const parked = await claimRow(cl.id);
    expect(parked.frozen_left_ms).toBeGreaterThan(new Date(cl.expiresAt).getTime() - before - 5000);
    expect(await runClaimExpiry(env.h.ctx, new Date(Date.now() + PAUSE_MAX_S * 1000 - 60_000))).toBe(0);
    const step = await feedStep(t, c.id, fr.id);
    expect(step.activeClaim?.frozenLeftS).toBeGreaterThan(7000);
    // Asking for the same step again gives the running claim, not an error.
    expect((await claim(env.h, t, fr.id)).id).toBe(cl.id);

    const card = await call<PublicCampaignDto>(env.h, "GET", `/api/c/${c.slug}`);
    expect(card.body.pause?.note).toBe("Our server is down.");
    expect(events.some((e) => e.type === "campaign.updated" && e.campaignId === c.id)).toBe(true);
    expect((await ledger(c.id)).some((e) => e.type === "campaign.paused" && e.data.note === "Our server is down.")).toBe(true);
  });

  it("gives running steps their time back, half an hour at the least", async () => {
    const c = await liveCampaign(env.h, builder);
    const fr = stepOf(c, "first_run");
    const [a, b] = [await joined(c.id), await joined(c.id)];
    const [long, short] = [await claim(env.h, a, fr.id), await claim(env.h, b, fr.id)];
    await setClaim(long.id, new Date(Date.now() + 90 * 60_000));
    await setClaim(short.id, new Date(Date.now() + 5 * 60_000));
    await pause(c.id);
    await pausedFor(c.id, 26 * HOUR);
    const at = Date.now();
    const res = await resume(c.id);
    expect(res.body.pause).toBeNull();
    const [l, s] = [await claimRow(long.id), await claimRow(short.id)];
    expect(Math.abs(l.expires_at.getTime() - at - 90 * 60_000)).toBeLessThan(5000);
    expect(Math.abs(s.expires_at.getTime() - at - RESUME_MIN_S * 1000)).toBeLessThan(5000);
    expect(l.frozen_left_ms).toBeNull();
    const running = (await feedStep(a, c.id, fr.id)).activeClaim!;
    expect(running.frozenLeftS).toBeNull();
    // Still the same try, so the page keeps what was uploaded for it.
    expect(running.startedAt).toBe(long.startedAt);
  });

  it("takes work that was already running, and pays it", async () => {
    const c = await liveCampaign(env.h, builder);
    const fr = stepOf(c, "first_run");
    const t = await joined(c.id);
    await claim(env.h, t, fr.id);
    await pause(c.id);
    const r = await recordAndSubmit(env.h, t, c, fr, { durationS: 90 });
    expect(r.res.status).toBe(201);
    expect((await call(env.h, "POST", `/api/submissions/${r.res.body.id}/approve`, { user: builder })).status).toBe(200);
    await env.h.payouts.settle();
    expect((await db().selectFrom("payout").select("status").where("submission_id", "=", r.res.body.id).executeTakeFirstOrThrow()).status).toBe("paid");
  });

  it("is only for the builder's own live campaign, and is safe to repeat", async () => {
    const c = await liveCampaign(env.h, builder);
    const draft = await createDraft(env.h, builder);
    expect(errorCode(await pause(draft.id))).toBe("not_live");
    expect(errorCode(await resume(draft.id))).toBe("not_live");
    expect((await pause(c.id, {}, await env.h.login("builder"))).status).toBe(403);
    expect((await pause(c.id, {}, await makeTester(env.h))).status).toBe(403);
    // Going on without a pause changes nothing.
    expect((await resume(c.id)).status).toBe(200);
    expect((await ledger(c.id)).filter((e) => e.type === "campaign.resumed")).toHaveLength(0);

    const first = await pause(c.id, { note: "One" });
    const again = await pause(c.id, { note: "Two" });
    expect(again.body.pause).toEqual({ ...first.body.pause!, note: "Two" });
    expect(await db().selectFrom("campaign_pause").selectAll().where("campaign_id", "=", c.id).execute()).toHaveLength(1);
    await resume(c.id);
    await resume(c.id);
    expect((await ledger(c.id)).filter((e) => e.type === "campaign.resumed")).toHaveLength(1);
    await close(c.id);
    expect(errorCode(await pause(c.id))).toBe("not_live");
  });

  it("holds the builder's words to the same line as the steps", async () => {
    const c = await liveCampaign(env.h, builder);
    expect(errorCode(await pause(c.id, { note: "Leave a 5 star review while you wait." }))).toBe("policy_breach");
    expect((await row(c.id)).paused_at).toBeNull();
    expect((await pause(c.id, { note: "x".repeat(500) })).status).toBe(400);
  });

  it("moves the end by the length of the pause, as far as the locked money lasts", async () => {
    const c = await liveCampaign(env.h, builder);
    const closes = (await row(c.id)).closes_at!.getTime();
    await pause(c.id);
    await pausedFor(c.id, DAY);
    await resume(c.id);
    expect(Math.abs((await row(c.id)).closes_at!.getTime() - closes - DAY)).toBeLessThan(5000);

    // The hold ends three days and three hours after the old end; reviews take two days, and testers two hours.
    const at = (await row(c.id)).closes_at!.getTime();
    await db().updateTable("tranche").set({ settle_deadline_at: new Date(at + 2 * DAY + 5 * HOUR) }).where("campaign_id", "=", c.id).execute();
    await pause(c.id);
    await pausedFor(c.id, DAY);
    await resume(c.id);
    expect((await row(c.id)).closes_at!.getTime() - at).toBe(3 * HOUR);
    // A hold that is already too short never moves the end forward in time.
    const now = (await row(c.id)).closes_at!.getTime();
    await db().updateTable("tranche").set({ settle_deadline_at: new Date(now) }).where("campaign_id", "=", c.id).execute();
    await pause(c.id);
    await pausedFor(c.id, HOUR);
    await resume(c.id);
    expect((await row(c.id)).closes_at!.getTime()).toBe(now);
  });

  it("does not count paused days for steps done every day", async () => {
    const daily: StepInput = {
      kind: "custom",
      title: "Open it every day",
      instructions: "Open the app and write what you see.",
      priceUsd: 0.2,
      maxPerTester: 3,
      custom: { doneRule: "You wrote what you saw.", proofs: [{ id: "p1", type: "text", label: "What you saw", format: "free" }], review: "builder", claimWindowS: 7200, reviewWindowS: 86_400, device: "any", daily: true },
    };
    const c = await liveCampaign(env.h, builder, { template: "custom", testers: 2, steps: [daily], durationDays: 4 });
    const t = await joined(c.id);
    const d1 = await claim(env.h, t, c.steps[0]!.id);
    expect(d1.occurrenceKey).toBe("d1");
    // They began two and a half days ago; the campaign was paused for two of them.
    await db().updateTable("claim").set({ created_at: new Date(Date.now() - 2.5 * DAY), status: "released" }).where("id", "=", d1.id).execute();
    await db().insertInto("campaign_pause").values({ campaign_id: c.id, started_at: new Date(Date.now() - 2.4 * DAY), ended_at: new Date(Date.now() - 0.4 * DAY) }).execute();
    const s = await feedStep(t, c.id, c.steps[0]!.id);
    expect(s.nextOccurrenceKey).toBe("d1");
    // Without the pause this would be day three.
    await db().deleteFrom("campaign_pause").where("campaign_id", "=", c.id).execute();
    expect((await feedStep(t, c.id, c.steps[0]!.id)).nextOccurrenceKey).toBe("d3");
  });

  it("ends the campaign after three days, and running steps still get their half hour", async () => {
    const c = await liveCampaign(env.h, builder);
    const t = await joined(c.id);
    const cl = await claim(env.h, t, stepOf(c, "first_run").id);
    await setClaim(cl.id, new Date(Date.now() + 60_000));
    await pause(c.id);
    expect(await endDueCampaigns(env.h.ctx, new Date(Date.now() + PAUSE_MAX_S * 1000 - 60_000))).not.toContain(c.id);
    const now = new Date(Date.now() + PAUSE_MAX_S * 1000 + 1000);
    expect(await endDueCampaigns(env.h.ctx, now)).toContain(c.id);
    const after = await row(c.id);
    expect(after.status).toBe("closing");
    expect(after.paused_at).toBeNull();
    const k = await claimRow(cl.id);
    expect(k.status).toBe("active");
    expect(k.expires_at.getTime() - now.getTime()).toBe(RESUME_MIN_S * 1000);
    expect((await ledger(c.id)).find((e) => e.type === "campaign.closing")?.data.by).toBe("pause");
  });

  it("can be closed by its builder while paused", async () => {
    const c = await liveCampaign(env.h, builder);
    const t = await joined(c.id);
    const cl = await claim(env.h, t, stepOf(c, "first_run").id);
    await pause(c.id);
    const res = await close(c.id);
    expect(res.body.status).toBe("closing");
    expect(res.body.pause).toBeNull();
    const k = await claimRow(cl.id);
    expect(k.frozen_left_ms).toBeNull();
    expect(k.expires_at.getTime()).toBeLessThanOrEqual(Date.now() + 2 * HOUR);
    expect(k.expires_at.getTime()).toBeGreaterThan(Date.now() + RESUME_MIN_S * 1000 - 5000);
    expect(errorCode(await resume(c.id))).toBe("not_live");
  });
});

describe("ending by itself", () => {
  const timed = (body: Partial<CreateCampaignBody> = {}) => liveCampaign(env.h, builder, body);

  it("ends on its day, keeps steps in progress for two hours, then closes", async () => {
    const c = await timed();
    expect(c.closesAt).not.toBeNull();
    const t = await joined(c.id);
    const cl = await claim(env.h, t, stepOf(c, "first_run").id);
    const end = new Date(c.closesAt!).getTime();
    await setClaim(cl.id, new Date(end + 90 * 60_000));
    expect(await endDueCampaigns(env.h.ctx, new Date(end - 1000))).not.toContain(c.id);
    expect(await endDueCampaigns(env.h.ctx, new Date(end + 1000))).toContain(c.id);
    expect((await row(c.id)).status).toBe("closing");
    expect((await ledger(c.id)).find((e) => e.type === "campaign.closing")?.data.by).toBe("schedule");
    expect((await runCampaignCloser(env.h.ctx, new Date(end + HOUR))).closed).not.toContain(c.id);
    expect((await runCampaignCloser(env.h.ctx, new Date(end + 2 * HOUR))).closed).toContain(c.id);
    // Twice is once.
    expect(await endDueCampaigns(env.h.ctx, new Date(end + 3 * HOUR))).not.toContain(c.id);
  });

  it("leaves campaigns from before this rule, and those on the demo clock, to their builder", async () => {
    const old = await liveCampaign(env.h, builder);
    await db().updateTable("campaign").set({ auto_end: false }).where("id", "=", old.id).execute();
    const demo = await timed({ demoClock: true });
    expect(demo.closesAt).toBeNull();
    const ended = await endDueCampaigns(env.h.ctx, new Date(Date.now() + 100 * DAY));
    expect(ended).not.toContain(old.id);
    expect(ended).not.toContain(demo.id);
    // They stay open for joining, whatever the calendar says.
    await db().updateTable("campaign").set({ closes_at: new Date(Date.now() - DAY) }).where("id", "in", [old.id, demo.id]).execute();
    await joined(old.id);
    await joined(demo.id);
  });

  it("takes nobody new in the seconds between its end and the job that closes it", async () => {
    const c = await liveCampaign(env.h, builder);
    const t = await joined(c.id);
    await db().updateTable("campaign").set({ closes_at: new Date(Date.now() - 1000) }).where("id", "=", c.id).execute();
    expect(errorCode(await call(env.h, "POST", `/api/campaigns/${c.id}/enroll`, { user: await makeTester(env.h) }))).toBe("not_live");
    expect(errorCode(await call(env.h, "POST", "/api/claims", { user: t, body: { stepId: stepOf(c, "first_run").id } }))).toBe("not_live");
    expect((await feedStep(t, c.id, stepOf(c, "first_run").id)).blocked).toBe("not_live");
  });

  it("shows the real time a step has when the end comes first", async () => {
    const c = await liveCampaign(env.h, builder);
    const t = await joined(c.id);
    const end = new Date(Date.now() - 60 * 60_000 + 3 * 60_000 * 20 + 60_000);
    await db().updateTable("campaign").set({ closes_at: end }).where("id", "=", c.id).execute();
    const cl = await claim(env.h, t, stepOf(c, "first_run").id);
    expect(new Date(cl.expiresAt).getTime()).toBeLessThanOrEqual(end.getTime() + 2 * HOUR);
  });

  it("lets Play pass testers finish the days they began, and nobody else start", async () => {
    const c = await liveCampaign(env.h, builder, { template: "play_pass", testers: 5 });
    const daily = stepOf(c, "daily_open");
    const [going, stopped, idle] = [await joined(c.id), await joined(c.id), await joined(c.id)];
    const at = (days: number) => new Date(Date.now() - days * DAY);
    for (const [t, days] of [[going, [3, 2, 1]], [stopped, [9, 8]]] as const) {
      for (const [i, d] of days.entries()) {
        const enrollment = await db().selectFrom("enrollment").select("id").where("tester_id", "=", t.accountId).where("campaign_id", "=", c.id).executeTakeFirstOrThrow();
        await db()
          .insertInto("claim")
          .values({ enrollment_id: enrollment.id, step_def_id: daily.id, occurrence_key: `d${i + 1}`, reserved_shannons: 1n, session_code: `PRB-${t.accountId.slice(0, 4)}${i}`, status: "expired", expires_at: at(d - 0.1), created_at: at(d) })
          .execute();
      }
    }
    await db().updateTable("campaign").set({ closes_at: new Date(Date.now() - 1000) }).where("id", "=", c.id).execute();
    expect(await endDueCampaigns(env.h.ctx, new Date())).not.toContain(c.id);
    expect((await claim(env.h, going, daily.id)).occurrenceKey).toBe("d4");
    expect(errorCode(await call(env.h, "POST", "/api/claims", { user: idle, body: { stepId: daily.id } }))).toBe("not_live");
    expect((await feedStep(going, c.id, daily.id)).activeClaim).not.toBeNull();
    // Once the last of them has stopped coming, or finished, it closes.
    expect(await endDueCampaigns(env.h.ctx, new Date(Date.now() + 4 * DAY))).toContain(c.id);
  });
});

describe("the app isn't working", () => {
  it("reaches the builder once per step, and the answer reaches the tester", async () => {
    const c = await liveCampaign(env.h, builder);
    const fr = stepOf(c, "first_run");
    const t = await joined(c.id);
    const cl = await claim(env.h, t, fr.id);
    expect((await problem(t, cl.id)).status).toBe(204);
    expect((await problem(t, cl.id, { kind: "error", note: "Now it says error 500." })).status).toBe(204);
    const list = await call<{ problems: AppProblemDto[] }>(env.h, "GET", `/api/campaigns/${c.id}/problems`, { user: builder });
    expect(list.body.problems).toHaveLength(1);
    expect(list.body.problems[0]).toMatchObject({ kind: "error", note: "Now it says error 500.", stepTitle: fr.title, resolvedAt: null });
    expect(JSON.stringify(list.body)).not.toContain(t.accountId);
    expect((await call<BuilderCampaignDto>(env.h, "GET", `/api/campaigns/${c.id}`, { user: builder })).body.openProblems).toBe(1);
    expect((await feedStep(t, c.id, fr.id)).problem).toMatchObject({ kind: "error", resolvedAt: null, answer: null });
    expect(events.some((e) => e.type === "campaign.problem" && e.campaignId === c.id && e.testerId === t.accountId)).toBe(true);

    expect(errorCode(await call(env.h, "POST", `/api/campaigns/${c.id}/problems/resolve`, { user: builder, body: { note: "Rate us 5 stars and try again." } }))).toBe("policy_breach");
    const done = await call(env.h, "POST", `/api/campaigns/${c.id}/problems/resolve`, { user: builder, body: { note: "Fixed, please try again." } });
    expect(done.body).toEqual({ resolved: 1 });
    expect((await feedStep(t, c.id, fr.id)).problem).toMatchObject({ answer: "Fixed, please try again." });
    // It can break again, and then it is a new report.
    await problem(t, cl.id);
    expect((await call<{ problems: AppProblemDto[] }>(env.h, "GET", `/api/campaigns/${c.id}/problems`, { user: builder })).body.problems).toHaveLength(2);
  });

  it("is said by the tester doing the step, in words", async () => {
    const c = await liveCampaign(env.h, builder);
    const [t, other] = [await joined(c.id), await joined(c.id)];
    const cl = await claim(env.h, t, stepOf(c, "first_run").id);
    expect((await problem(other, cl.id)).status).toBe(404);
    expect((await problem(t, cl.id, { kind: "nope", note: "Something is wrong here." })).status).toBe(400);
    expect((await problem(t, cl.id, { kind: "error", note: " " })).status).toBe(400);
    expect((await call(env.h, "GET", `/api/campaigns/${c.id}/problems`, { user: await env.h.login("builder") })).status).toBe(403);
    expect((await call(env.h, "GET", `/api/campaigns/${c.id}/problems`, { user: t })).status).toBe(403);
    await setClaim(cl.id, new Date(Date.now() - 2 * DAY), "expired");
    expect(errorCode(await problem(t, cl.id))).toBe("claim_not_active");
  });
});

describe("late work", () => {
  /** A claim with its recording uploaded, and everything a submission needs. */
  async function ready(c: BuilderCampaignDto, kind: "first_run" | "think_aloud" | "bug_report" = "first_run") {
    const step = stepOf(c, kind);
    const t = await joined(c.id);
    const cl = await claim(env.h, t, step.id);
    const durationS = step.minDurationS ?? 90;
    const up = (await upload(env.h, t, cl.id, fakeWebm(2048), { durationS })).body;
    const inv = testerInvoice(t, c.id, cl.id, up.sha256, BigInt(step.payoutShannons));
    const submit = () => call<SubmissionDetailDto>(env.h, "POST", `/api/claims/${cl.id}/submit`, { user: t, body: { uploadId: up.uploadId, evidenceSha256: up.sha256, durationS, payoutInvoice: inv.invoice } });
    return { t, cl, step, submit };
  }

  it("is taken for a day while the money is there, reviewed by the builder, and paid", async () => {
    const c = await liveCampaign(env.h, builder);
    const { t, cl, step, submit } = await ready(c);
    const over = new Date(Date.now() - HOUR);
    await setClaim(cl.id, over, "expired");
    const f = await feedStep(t, c.id, step.id);
    expect(f.activeClaim).toBeNull();
    expect(f.late).toMatchObject({ claim: { id: cl.id }, until: new Date(over.getTime() + LATE_WINDOW_S * 1000).toISOString() });
    // The recording can still go up, too.
    expect((await upload(env.h, t, cl.id, fakeWebm(900), { durationS: 90 })).status).toBe(201);
    const res = await submit();
    expect(res.status).toBe(201);
    expect(res.body.status).toBe("pending_review");
    expect(res.body.lateByS).toBeGreaterThanOrEqual(3600);
    expect((await ledger(c.id)).find((e) => e.type === "submission.created")?.data.lateByS).toBeGreaterThanOrEqual(3600);
    expect((await feedStep(t, c.id, step.id)).late).toBeNull();
    expect((await call(env.h, "POST", `/api/submissions/${res.body.id}/approve`, { user: builder })).status).toBe(200);
    await env.h.payouts.settle();
    expect((await db().selectFrom("payout").select("status").where("submission_id", "=", res.body.id).executeTakeFirstOrThrow()).status).toBe("paid");
  });

  it("counts a claim whose time is over but that the job has not marked yet", async () => {
    const c = await liveCampaign(env.h, builder);
    const { cl, submit } = await ready(c);
    await setClaim(cl.id, new Date(Date.now() - 2000));
    const res = await submit();
    expect(res.status).toBe(201);
    expect(res.body.lateByS).toBeGreaterThan(0);
  });

  it("is over after a day, and when the step was started again", async () => {
    const c = await liveCampaign(env.h, builder);
    const old = await ready(c);
    await setClaim(old.cl.id, new Date(Date.now() - LATE_WINDOW_S * 1000 - 1000), "expired");
    expect((await feedStep(old.t, c.id, old.step.id)).late).toBeNull();
    expect(errorCode(await old.submit())).toBe("claim_expired");

    const again = await ready(c);
    await setClaim(again.cl.id, new Date(Date.now() - 1000), "expired");
    const second = await claim(env.h, again.t, again.step.id);
    expect(second.sessionCode).not.toBe(again.cl.sessionCode);
    expect(second.id).toBe(again.cl.id);
    expect(second.startedAt).not.toBe(again.cl.startedAt);
    // The recording shows the first code, and it was deleted when the step was started again.
    expect((await again.submit()).status).toBe(400);
  });

  it("does not take work the tester gave up", async () => {
    const c = await liveCampaign(env.h, builder);
    const { t, cl, step, submit } = await ready(c);
    await db().updateTable("claim").set({ status: "released", expires_at: new Date(Date.now() - 1000) }).where("id", "=", cl.id).execute();
    expect((await feedStep(t, c.id, step.id)).late).toBeNull();
    expect(errorCode(await submit())).toBe("claim_not_active");
  });

  it("is refused when the money went to somebody else, and two cannot take the last of it", async () => {
    const draft = await createDraft(env.h, builder);
    const pay = BigInt(stepOf(draft, "first_run").payoutShannons);
    // Money for one first run and a bit.
    await fund(env.h, draft.id, pay + pay / 2n);
    const c = (await call<BuilderCampaignDto>(env.h, "POST", `/api/campaigns/${draft.id}/publish`, { user: builder, body: { policyAttested: true } })).body;
    const a = await ready(c);
    await setClaim(a.cl.id, new Date(Date.now() - 1000), "expired");
    const b = await ready(c);
    expect((await feedStep(a.t, c.id, a.step.id)).late).toBeNull();
    expect(errorCode(await a.submit())).toBe("budget_exhausted");
    await setClaim(b.cl.id, new Date(Date.now() - 1000), "expired");
    const both = await Promise.all([a.submit(), b.submit()]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    expect((await campaignBudget(db(), c.id)).available).toBeGreaterThanOrEqual(0n);
  });

  it("counts its own reservation as its own, also before the job has marked it as over", async () => {
    const draft = await createDraft(env.h, builder);
    const pay = BigInt(stepOf(draft, "first_run").payoutShannons);
    await fund(env.h, draft.id, pay + pay / 2n);
    const c = (await call<BuilderCampaignDto>(env.h, "POST", `/api/campaigns/${draft.id}/publish`, { user: builder, body: { policyAttested: true } })).body;
    const { t, cl, step, submit } = await ready(c);
    await setClaim(cl.id, new Date(Date.now() - 1000));
    expect((await feedStep(t, c.id, step.id)).late).not.toBeNull();
    // Nobody else is told the campaign is full because of it either.
    const other = await ready(await liveCampaign(env.h, builder));
    expect(other.cl.status).toBe("active");
    expect((await submit()).status).toBe(201);
  });

  it("promises no more time than the campaign has", async () => {
    const c = await liveCampaign(env.h, builder);
    const { t, cl, step } = await ready(c);
    await setClaim(cl.id, new Date(Date.now() - 1000), "expired");
    const end = new Date(Date.now() + 5 * HOUR);
    await db().updateTable("campaign").set({ closes_at: end }).where("id", "=", c.id).execute();
    expect((await feedStep(t, c.id, step.id)).late!.until).toBe(end.toISOString());
    // Somebody else is still working when it ends, so it is open, and nobody can say for how long.
    await ready(c);
    expect((await close(c.id)).body.status).toBe("closing");
    expect((await feedStep(t, c.id, step.id)).late).toMatchObject({ claim: { id: cl.id }, until: null });
  });

  it("is still a person's decision on a step that checks itself, with an appeal, and paid if nobody decides", async () => {
    const steps: StepInput[] = [
      {
        kind: "custom",
        title: "Enter the code",
        instructions: "The app shows a code after sign-up.",
        priceUsd: 0.2,
        maxPerTester: 1,
        custom: { doneRule: "The code is one of ours.", proofs: [{ id: "p1", type: "text", label: "The code", format: "codes", answers: ["ALPHA-11", "BRAVO-22", "CHARLIE-33", "DELTA-44"] }], review: "automatic", claimWindowS: 7200, reviewWindowS: 86_400, device: "any", daily: false },
      },
    ];
    const c = await liveCampaign(env.h, builder, { template: "custom", testers: 4, steps });
    const { customEvidenceSha256 } = await import("@proba/shared");
    const hand = async (value: string, late: boolean) => {
      const t = await joined(c.id);
      const cl = await claim(env.h, t, c.steps[0]!.id);
      if (late) await setClaim(cl.id, new Date(Date.now() - HOUR), "expired");
      const evidenceSha256 = await customEvidenceSha256(cl.id, [{ id: "p1", type: "text", value }]);
      const inv = testerInvoice(t, c.id, cl.id, evidenceSha256, BigInt(c.steps[0]!.payoutShannons));
      const r = await call<SubmissionDetailDto>(env.h, "POST", `/api/claims/${cl.id}/submit`, { user: t, body: { evidenceSha256, payoutInvoice: inv.invoice, proofs: [{ id: "p1", text: value }] } });
      return { t, r };
    };
    expect((await hand("ALPHA-11", false)).r.body.status).toBe("approved");
    const wrong = await hand("ZULU-99", true);
    expect(wrong.r.status).toBe(400);
    const late = await hand("BRAVO-22", true);
    expect(late.r.body.status).toBe("pending_review");
    expect(late.r.body.rules).toMatchObject({ reviewer: "builder", disputeRule: "one_appeal_operator", timeoutS: 86_400 });
    expect(late.r.body.reviewDueAt).not.toBeNull();
    expect((await call(env.h, "POST", `/api/submissions/${late.r.body.id}/reject`, { user: builder, body: { reason: "step_not_completed", note: "Too late for us." } })).status).toBe(200);
    const appeal = await call<SubmissionDetailDto>(env.h, "POST", `/api/submissions/${late.r.body.id}/appeal`, { user: late.t, body: { note: "The code is right, I was an hour late." } });
    expect(appeal.status).toBeLessThan(300);

    // Another one that nobody looks at is paid when the day is over.
    const quiet = await hand("CHARLIE-33", true);
    expect(quiet.r.body.status).toBe("pending_review");
    await runReviewTimeouts(env.h.ctx, new Date(Date.now() + DAY + 60_000));
    expect((await db().selectFrom("submission").select("status").where("id", "=", quiet.r.body.id).executeTakeFirstOrThrow()).status).toBe("approved");
  });

  it("is not offered for a day that has passed", async () => {
    const c = await liveCampaign(env.h, builder, { template: "play_pass", testers: 2 });
    const t = await joined(c.id);
    const daily = stepOf(c, "daily_open");
    const cl = await claim(env.h, t, daily.id);
    await setClaim(cl.id, new Date(Date.now() - 1000), "expired");
    expect((await feedStep(t, c.id, daily.id)).late).toBeNull();
  });

  it("is taken while the campaign finishes, never after", async () => {
    const c = await liveCampaign(env.h, builder);
    const keep = await joined(c.id);
    const open = await claim(env.h, keep, stepOf(c, "first_run").id);
    const [a, b] = [await ready(c), await ready(c)];
    await close(c.id);
    await setClaim(a.cl.id, new Date(Date.now() - 1000), "expired");
    await setClaim(b.cl.id, new Date(Date.now() - 1000), "expired");
    const res = await a.submit();
    expect(res.status).toBe(201);
    await call(env.h, "POST", `/api/submissions/${res.body.id}/approve`, { user: builder });
    await setClaim(open.id, new Date(Date.now() - 1000), "expired");
    expect((await runCampaignCloser(env.h.ctx, new Date())).closed).toContain(c.id);
    expect(errorCode(await b.submit())).toBe("not_live");
  });
});

describe("the daily open on real money", () => {
  it("becomes a daily step with a screenshot, and the demo one is refused", async () => {
    const main = await setup({ env: { PROBA_POLICY: "mainnet" } });
    try {
      const b = await main.h.login("builder");
      const c = await createDraft(main.h, b, { template: "play_pass", testers: 5 });
      expect(c.steps.map((s) => s.kind)).not.toContain("daily_open");
      const day = c.steps.find((s) => s.daily)!;
      expect(day).toMatchObject({ kind: "custom", reviewer: "builder", maxPerTester: 14 });
      expect(day.proofs?.[0]).toMatchObject({ type: "screenshot" });
      const steps: StepInput[] = [{ kind: "daily_open", title: "Daily open", instructions: "Open the app once a day.", priceUsd: 0.12, maxPerTester: 14 }];
      const demo = await call(main.h, "POST", "/api/campaigns", { user: b, body: { template: "play_pass", title: "Closed test", appUrl: "https://app.example", testers: 5, demoClock: false, steps } });
      expect(errorCode(demo)).toBe("demo_step");
    } finally {
      await main.close();
    }
  });
});
