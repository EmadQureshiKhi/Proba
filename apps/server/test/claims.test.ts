import { sql } from "kysely";
import { CLAIM_REAL_FLOOR_MS } from "../src/services/clock.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CLAIM_WINDOW_S, type ClaimDto, type PublicCampaignDto, type TaskFeedDetailDto } from "@proba/shared";
import { BUG_FORM, CKB, call, claim, createDraft, enroll, errorCode, liveCampaign, makeTester, recordAndSubmit, setup, stepOf, type TestEnv, type User } from "./fixtures.js";
import { campaignBudget } from "../src/services/budget.js";
import { runClaimExpiry } from "../src/workers/claim-expiry.js";

let env: TestEnv;
let builder: User;

beforeAll(async () => {
  env = await setup({ env: { PROBA_DEMO_CLOCK_SPEED: "3600" } });
  builder = await env.h.login("builder", "Acme Labs");
});
afterAll(async () => env.close());

const BUG_BASH = {
  template: "bug_bash" as const,
  steps: [
    { kind: "bug_report" as const, title: "Reproducible bug", instructions: "Report a bug with steps.", priceUsd: 3, maxPerTester: 3 },
    { kind: "reproduction" as const, title: "Reproduce a bug", instructions: "Follow another tester's steps.", priceUsd: 0.5, maxPerTester: 2 },
  ],
};

/** Move a campaign, its enrollments and its claims `ms` into the past (daily days run from a tester's first open). */
async function shiftPublished(campaignId: string, ms: number) {
  const c = await env.h.db.selectFrom("campaign").select("published_at").where("id", "=", campaignId).executeTakeFirstOrThrow();
  await env.h.db.updateTable("campaign").set({ published_at: new Date(c.published_at!.getTime() - ms) }).where("id", "=", campaignId).execute();
  await env.h.db
    .updateTable("enrollment")
    .set((eb) => ({ created_at: eb("created_at", "-", sql<Date>`make_interval(secs => ${ms / 1000})`) }))
    .where("campaign_id", "=", campaignId)
    .execute();
  await env.h.db
    .updateTable("claim")
    .set((eb) => ({ created_at: eb("created_at", "-", sql<Date>`make_interval(secs => ${ms / 1000})`) }))
    .where("enrollment_id", "in", (eb) => eb.selectFrom("enrollment").select("id").where("campaign_id", "=", campaignId))
    .execute();
}

describe("public card and enrollment", () => {
  it("serves a live campaign publicly by slug and hides drafts from everyone but the builder", async () => {
    const live = await liveCampaign(env.h, builder);
    const anon = await call<PublicCampaignDto>(env.h, "GET", `/api/c/${live.slug}`);
    expect(anon.status).toBe(200);
    expect(anon.body).toMatchObject({ id: live.id, builderName: "Acme Labs", slotsLeft: 10, enrolled: false });
    expect(anon.body.fundedUsd).toBeGreaterThan(0);
    const draft = await createDraft(env.h, builder);
    expect((await call(env.h, "GET", `/api/c/${draft.slug}`)).status).toBe(404);
    expect((await call(env.h, "GET", `/api/c/${draft.slug}`, { user: builder })).status).toBe(200);
    expect((await call(env.h, "GET", `/api/c/no-such-campaign`)).status).toBe(404);
  });

  it("enrolls once per tester, records ip and country, and shows the enrolled flag", async () => {
    const live = await liveCampaign(env.h, builder);
    const t = await makeTester(env.h);
    const first = await call<{ id: string }>(env.h, "POST", `/api/campaigns/${live.id}/enroll`, { user: t, headers: { "cf-ipcountry": "ke" } });
    expect(first.status).toBe(201);
    const again = await call<{ id: string }>(env.h, "POST", `/api/campaigns/${live.id}/enroll`, { user: t });
    expect(again.status).toBe(200);
    expect(again.body.id).toBe(first.body.id);
    const row = await env.h.db.selectFrom("enrollment").selectAll().where("id", "=", first.body.id).executeTakeFirstOrThrow();
    expect(row.ip_country).toBe("KE");
    expect(row.ip).toBeTruthy();
    const card = await call<PublicCampaignDto>(env.h, "GET", `/api/c/${live.slug}`, { user: t });
    expect(card.body).toMatchObject({ enrolled: true, slotsLeft: 9 });
  });

  it("enforces the tester cap even under concurrent enrollment", async () => {
    const live = await liveCampaign(env.h, builder, { testers: 2 });
    const testers = await Promise.all(Array.from({ length: 5 }, () => makeTester(env.h)));
    const results = await Promise.all(testers.map((t) => call(env.h, "POST", `/api/campaigns/${live.id}/enroll`, { user: t })));
    expect(results.filter((r) => r.status === 201)).toHaveLength(2);
    expect(results.filter((r) => r.status === 409).map(errorCode)).toEqual(["campaign_full", "campaign_full", "campaign_full"]);
  });

  it("refuses enrollment while not live, by builders, and without a session", async () => {
    const draft = await createDraft(env.h, builder);
    const t = await makeTester(env.h);
    expect(errorCode(await call(env.h, "POST", `/api/campaigns/${draft.id}/enroll`, { user: t }))).toBe("not_live");
    const live = await liveCampaign(env.h, builder);
    expect((await call(env.h, "POST", `/api/campaigns/${live.id}/enroll`, { user: builder })).status).toBe(403);
    expect((await call(env.h, "POST", `/api/campaigns/${live.id}/enroll`)).status).toBe(401);
    expect((await call(env.h, "POST", `/api/campaigns/00000000-0000-4000-8000-000000000001/enroll`, { user: t })).status).toBe(404);
  });
});

describe("claims", () => {
  it("claims a single step as 'once' with a session code and a claim window with a 30-minute real-time floor", async () => {
    const live = await liveCampaign(env.h, builder, { demoClock: true });
    const t = await makeTester(env.h);
    await enroll(env.h, t, live.id);
    const step = stepOf(live, "first_run");
    const before = Date.now();
    const res = await call<ClaimDto>(env.h, "POST", "/api/claims", { user: t, body: { stepId: step.id } });
    const after = Date.now();
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ occurrenceKey: "once", status: "active", reservedShannons: step.payoutShannons });
    expect(res.body.sessionCode).toMatch(/^[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{6}$/);
    const windowMs = new Date(res.body.expiresAt).getTime() - before;
    // On the demo clock the campaign window (CLAIM_WINDOW_S / 3600, about 2 s) is too short to record, so the floor applies.
    expect((CLAIM_WINDOW_S * 1000) / 3600).toBeLessThan(CLAIM_REAL_FLOOR_MS);
    expect(windowMs).toBeGreaterThanOrEqual(CLAIM_REAL_FLOOR_MS - 50);
    expect(new Date(res.body.expiresAt).getTime()).toBeLessThanOrEqual(after + CLAIM_REAL_FLOOR_MS);
    // Claiming again while active returns the same claim.
    const again = await call<ClaimDto>(env.h, "POST", "/api/claims", { user: t, body: { stepId: step.id } });
    expect(again.status).toBe(200);
    expect(again.body.id).toBe(res.body.id);
  });

  it("shows a claim to its tester only, and refuses step-specific actions on the wrong step", async () => {
    const live = await liveCampaign(env.h, builder);
    const t = await makeTester(env.h);
    const other = await makeTester(env.h);
    await enroll(env.h, t, live.id);
    const c = await claim(env.h, t, stepOf(live, "first_run").id);
    const mine = await call<ClaimDto>(env.h, "GET", `/api/claims/${c.id}`, { user: t });
    expect(mine.body).toMatchObject({ id: c.id, sessionCode: c.sessionCode, status: "active" });
    expect((await call(env.h, "GET", `/api/claims/${c.id}`, { user: other })).status).toBe(404);
    expect((await call(env.h, "GET", `/api/claims/${c.id}`)).status).toBe(401);
    expect((await call(env.h, "GET", `/api/claims/not-a-claim`, { user: t })).status).toBe(404);
    expect(errorCode(await call(env.h, "POST", `/api/claims/${c.id}/attest`, { user: t }))).toBe("not_daily");
    expect(errorCode(await call(env.h, "POST", `/api/claims/${c.id}/payment-invoice`, { user: t }))).toBe("not_payment");
  });

  it("refuses claims without enrollment, on unknown steps and on campaigns that are closing", async () => {
    const live = await liveCampaign(env.h, builder);
    const t = await makeTester(env.h);
    const step = stepOf(live, "first_run");
    expect((await call(env.h, "POST", "/api/claims", { user: t, body: { stepId: step.id } })).status).toBe(403);
    expect((await call(env.h, "POST", "/api/claims", { user: t, body: { stepId: "00000000-0000-4000-8000-00000000000f" } })).status).toBe(404);
    await enroll(env.h, t, live.id);
    await call(env.h, "POST", `/api/campaigns/${live.id}/close`, { user: builder });
    expect(errorCode(await call(env.h, "POST", "/api/claims", { user: t, body: { stepId: step.id } }))).toBe("not_live");
  });

  it("numbers repeatable steps n1..nK and stops at the limit", async () => {
    const live = await liveCampaign(env.h, builder, BUG_BASH);
    const t = await makeTester(env.h);
    await enroll(env.h, t, live.id);
    const bug = stepOf(live, "bug_report");
    const keys: string[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await recordAndSubmit(env.h, t, live, bug, { form: BUG_FORM });
      expect(r.res.status).toBe(201);
      keys.push(r.claim.occurrenceKey);
    }
    expect(keys).toEqual(["n1", "n2", "n3"]);
    const done = await call(env.h, "POST", "/api/claims", { user: t, body: { stepId: bug.id } });
    expect(done.status).toBe(409);
    expect(errorCode(done)).toBe("done");
  });

  it("allows one daily open per campaign day, keyed d1, d2, ...", async () => {
    const live = await liveCampaign(env.h, builder, {
      template: "play_pass",
      appUrl: "https://play.google.com/apps/testing/com.acme",
      steps: [{ kind: "daily_open", title: "Daily open", instructions: "Open the app every day.", priceUsd: 0.12, maxPerTester: 14 }],
    });
    const t = await makeTester(env.h);
    await enroll(env.h, t, live.id);
    const step = stepOf(live, "daily_open");
    const d1 = await claim(env.h, t, step.id);
    expect(d1.occurrenceKey).toBe("d1");
    // The claim never outlives the tester's day, which starts at their first open.
    const opened = await env.h.db.selectFrom("claim").select("created_at").where("id", "=", d1.id).executeTakeFirstOrThrow();
    expect(new Date(d1.expiresAt).getTime()).toBeLessThanOrEqual(opened.created_at.getTime() + 86_400_000 + 1000);
    await env.h.db.updateTable("claim").set({ status: "submitted" }).where("id", "=", d1.id).execute();
    const sameDay = await call(env.h, "POST", "/api/claims", { user: t, body: { stepId: step.id } });
    expect(errorCode(sameDay)).toBe("wait_next_day");
    expect(errorCode(await call(env.h, "POST", "/api/claims", { user: t, body: { stepId: step.id, occurrenceKey: "d5" } }))).toBe("wait_next_day");
    await shiftPublished(live.id, 86_400_000);
    const d2 = await claim(env.h, t, step.id);
    expect(d2.occurrenceKey).toBe("d2");
    await shiftPublished(live.id, 30 * 86_400_000);
    await env.h.db.updateTable("claim").set({ status: "submitted" }).where("id", "=", d2.id).execute();
    // Their 14 days are over with 12 missed: "ended", not "done".
    expect(errorCode(await call(env.h, "POST", "/api/claims", { user: t, body: { stepId: step.id } }))).toBe("ended");
    const feed = await call<TaskFeedDetailDto>(env.h, "GET", "/api/me/tasks", { user: t });
    expect(feed.body.campaigns.find((x) => x.campaign.id === live.id)?.steps.find((x) => x.step.id === step.id)?.blocked).toBe("ended");
  });

  it("starts each tester's daily run at their first open, so a late joiner still gets a full run", async () => {
    const live = await liveCampaign(env.h, builder, {
      template: "play_pass",
      appUrl: "https://play.google.com/apps/testing/com.acme",
      steps: [{ kind: "daily_open", title: "Daily open", instructions: "Open the app every day.", priceUsd: 0.12, maxPerTester: 3 }],
    });
    // The campaign has run for 10 days before this tester joins.
    await env.h.db.updateTable("campaign").set({ published_at: new Date(Date.now() - 10 * 86_400_000) }).where("id", "=", live.id).execute();
    const t = await makeTester(env.h);
    await enroll(env.h, t, live.id);
    const step = stepOf(live, "daily_open");
    expect((await claim(env.h, t, step.id)).occurrenceKey).toBe("d1");
  });

  it("reserves budget so concurrent claims can never over-reserve", async () => {
    const live = await liveCampaign(env.h, builder, { testers: 20 }, 1n);
    const step = stepOf(live, "first_run");
    const payout = BigInt(step.payoutShannons);
    // Exactly three payouts' worth of budget.
    await env.h.db.updateTable("tranche").set({ amount_shannons: payout * 3n }).where("campaign_id", "=", live.id).execute();
    const testers = await Promise.all(Array.from({ length: 8 }, () => makeTester(env.h)));
    for (const t of testers) await enroll(env.h, t, live.id);
    const results = await Promise.all(testers.map((t) => call(env.h, "POST", "/api/claims", { user: t, body: { stepId: step.id } })));
    expect(results.filter((r) => r.status === 201)).toHaveLength(3);
    expect(results.filter((r) => r.status === 409).every((r) => errorCode(r) === "budget_exhausted")).toBe(true);
    const budget = await campaignBudget(env.h.db, live.id);
    expect(budget.reserved).toBe(payout * 3n);
    expect(budget.available).toBe(0n);
  });

  it("releases an expired claim's reservation and revives the claim on the next attempt", async () => {
    const live = await liveCampaign(env.h, builder, {}, 1n);
    const step = stepOf(live, "first_run");
    const payout = BigInt(step.payoutShannons);
    await env.h.db.updateTable("tranche").set({ amount_shannons: payout }).where("campaign_id", "=", live.id).execute();
    const [a, b] = await Promise.all([makeTester(env.h), makeTester(env.h)]);
    await enroll(env.h, a, live.id);
    await enroll(env.h, b, live.id);
    const ca = await claim(env.h, a, step.id);
    expect(errorCode(await call(env.h, "POST", "/api/claims", { user: b, body: { stepId: step.id } }))).toBe("budget_exhausted");
    // The job releases it once the window passes.
    const statusOf = async (id: string) => (await env.h.db.selectFrom("claim").select("status").where("id", "=", id).executeTakeFirstOrThrow()).status;
    await runClaimExpiry(env.h.ctx, new Date(Date.now() + 60_000));
    expect(await statusOf(ca.id)).toBe("active");
    expect(await runClaimExpiry(env.h.ctx, new Date(Date.now() + CLAIM_WINDOW_S * 1000 + 1000))).toBeGreaterThanOrEqual(1);
    expect(await statusOf(ca.id)).toBe("expired");
    expect((await campaignBudget(env.h.db, live.id)).available).toBe(payout);
    const cb = await claim(env.h, b, step.id);
    expect(cb.status).toBe("active");
    // A's own re-claim later revives the same row with a new session code.
    await env.h.db.updateTable("claim").set({ expires_at: new Date(Date.now() - 1000) }).where("id", "=", cb.id).execute();
    const again = await claim(env.h, a, step.id);
    expect(again.id).toBe(ca.id);
    expect(again.sessionCode).not.toBe(ca.sessionCode);
  });

  it("opens reproductions to other testers only, one reproducer per bug at a time", async () => {
    const live = await liveCampaign(env.h, builder, BUG_BASH);
    const [reporter, r1, r2] = await Promise.all([makeTester(env.h), makeTester(env.h), makeTester(env.h)]);
    for (const t of [reporter, r1, r2]) await enroll(env.h, t, live.id);
    const repro = stepOf(live, "reproduction");
    expect(errorCode(await call(env.h, "POST", "/api/claims", { user: r1, body: { stepId: repro.id } }))).toBe("no_target");
    const bug = await recordAndSubmit(env.h, reporter, live, stepOf(live, "bug_report"), { form: BUG_FORM });
    const bugId = bug.res.body.id;
    const own = await call(env.h, "POST", "/api/claims", { user: reporter, body: { stepId: repro.id, occurrenceKey: bugId } });
    expect(own.status).toBe(403);
    const c1 = await claim(env.h, r1, repro.id);
    expect(c1.occurrenceKey).toBe(bugId);
    expect(errorCode(await call(env.h, "POST", "/api/claims", { user: r2, body: { stepId: repro.id, occurrenceKey: bugId } }))).toBe("no_target");
    const feed = await call<TaskFeedDetailDto>(env.h, "GET", "/api/me/tasks", { user: r2 });
    const entry = feed.body.campaigns.find((c) => c.campaign.id === live.id)!.steps.find((s) => s.step.kind === "reproduction")!;
    expect(entry.blocked).toBe("no_target");
    expect(entry.targets).toEqual([]);
  });
});

describe("task feed", () => {
  it("shows enrolled campaigns with active claims, next keys and blocked reasons", async () => {
    const live = await liveCampaign(env.h, builder, {}, 1n);
    const fr = stepOf(live, "first_run");
    const ta = stepOf(live, "think_aloud");
    await env.h.db.updateTable("tranche").set({ amount_shannons: BigInt(fr.payoutShannons) * 2n }).where("campaign_id", "=", live.id).execute();
    const t = await makeTester(env.h);
    const other = await makeTester(env.h);
    const empty = await call<TaskFeedDetailDto>(env.h, "GET", "/api/me/tasks", { user: t });
    expect(empty.body.campaigns.find((c) => c.campaign.id === live.id)).toBeUndefined();
    await enroll(env.h, t, live.id);
    await enroll(env.h, other, live.id);
    const active = await claim(env.h, t, fr.id);
    await claim(env.h, other, fr.id);
    const feed = await call<TaskFeedDetailDto>(env.h, "GET", "/api/me/tasks", { user: t });
    const entry = feed.body.campaigns.find((c) => c.campaign.id === live.id)!;
    expect(entry.campaign.enrolled).toBe(true);
    const frEntry = entry.steps.find((s) => s.step.id === fr.id)!;
    expect(frEntry).toMatchObject({ completed: 0, remaining: 1, blocked: null, nextOccurrenceKey: "once" });
    expect(frEntry.activeClaim?.id).toBe(active.id);
    // Budget is fully reserved: the think-aloud step cannot start, and nothing cheaper exists.
    expect(entry.steps.find((s) => s.step.id === ta.id)!.blocked).toBe("campaign_full");
    await call(env.h, "POST", `/api/campaigns/${live.id}/close`, { user: builder });
    const closing = await call<TaskFeedDetailDto>(env.h, "GET", "/api/me/tasks", { user: t });
    const after = closing.body.campaigns.find((c) => c.campaign.id === live.id)!;
    expect(after.steps.find((s) => s.step.id === ta.id)!.blocked).toBe("not_live");
    // An active claim stays workable while the campaign closes.
    expect(after.steps.find((s) => s.step.id === fr.id)!.blocked).toBeNull();
  });

  it("marks a finished single step as done", async () => {
    const live = await liveCampaign(env.h, builder, { demoClock: false }, 1000n * CKB);
    const t = await makeTester(env.h);
    await enroll(env.h, t, live.id);
    const fr = stepOf(live, "first_run");
    const r = await recordAndSubmit(env.h, t, live, fr, { durationS: 90 });
    expect(r.res.status).toBe(201);
    const feed = await call<TaskFeedDetailDto>(env.h, "GET", "/api/me/tasks", { user: t });
    const s = feed.body.campaigns.find((c) => c.campaign.id === live.id)!.steps.find((x) => x.step.id === fr.id)!;
    expect(s).toMatchObject({ blocked: "done", remaining: 0, activeClaim: null, nextOccurrenceKey: null });
  });
});
