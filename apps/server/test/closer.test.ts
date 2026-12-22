import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { BuilderCampaignDto, ClaimDto, SubmissionDto } from "@proba/shared";
import { call, claim, enroll, errorCode, liveCampaign, makeTester, recordAndSubmit, setup, stepOf, type TestEnv, type User } from "./fixtures.js";
import type { ProbaEvent } from "../src/services/events.js";
import { runCampaignCloser } from "../src/workers/campaign-closer.js";
import { runReviewTimeouts } from "../src/workers/review-timeouts.js";

let env: TestEnv;
let builder: User;
const events: ProbaEvent[] = [];

beforeAll(async () => {
  env = await setup({ env: { PROBA_DEMO_CLOCK_SPEED: "3600" } });
  builder = await env.h.login("builder");
  env.h.bus.subscribe((e) => events.push(e));
});
afterAll(async () => env.close());

const close = (id: string) => call<BuilderCampaignDto>(env.h, "POST", `/api/campaigns/${id}/close`, { user: builder });
const finalizedCount = (id: string) => env.h.funding.finalized.filter((x) => x === id).length;
const campaignRow = (id: string) => env.h.db.selectFrom("campaign").selectAll().where("id", "=", id).executeTakeFirstOrThrow();

describe("campaign closer", () => {
  it("stops new work, lets in-progress claims finish, waits for decisions, then finalizes once", async () => {
    const live = await liveCampaign(env.h, builder);
    const fr = stepOf(live, "first_run");
    const [a, b, late] = await Promise.all([makeTester(env.h), makeTester(env.h), makeTester(env.h)]);
    await enroll(env.h, a, live.id);
    await enroll(env.h, b, live.id);
    const active: ClaimDto = await claim(env.h, a, fr.id);
    await env.h.db.updateTable("claim").set({ expires_at: new Date(Date.now() + 10 * 3600_000) }).where("id", "=", active.id).execute();
    const pending = await recordAndSubmit(env.h, b, live, fr, { durationS: 90 });

    expect((await close(live.id)).body.status).toBe("closing");
    const closedBy = Date.now();
    // In-progress claims keep at most 2 hours from the close.
    const capped = await env.h.db.selectFrom("claim").select("expires_at").where("id", "=", active.id).executeTakeFirstOrThrow();
    expect(capped.expires_at.getTime()).toBeLessThanOrEqual(closedBy + 2 * 3600_000);
    expect(errorCode(await call(env.h, "POST", `/api/campaigns/${live.id}/enroll`, { user: late }))).toBe("not_live");
    expect(errorCode(await call(env.h, "POST", "/api/claims", { user: b, body: { stepId: stepOf(live, "think_aloud").id } }))).toBe("not_live");

    expect((await runCampaignCloser(env.h.ctx, new Date())).closed).not.toContain(live.id);
    expect(finalizedCount(live.id)).toBe(0);

    // The tester abandons the running claim; B's submission is still undecided.
    await env.h.db.updateTable("claim").set({ status: "released" }).where("id", "=", active.id).execute();
    await runCampaignCloser(env.h.ctx, new Date());
    expect(finalizedCount(live.id)).toBe(0);
    expect((await call(env.h, "POST", `/api/submissions/${pending.res.body.id}/approve`, { user: builder })).status).toBe(200);
    // The approval pays in the background; let it land so the ledger order below is deterministic.
    await env.h.payouts.settle();

    const res = await runCampaignCloser(env.h.ctx, new Date());
    expect(res.closed).toContain(live.id);
    expect(finalizedCount(live.id)).toBe(1);
    const row = await campaignRow(live.id);
    expect(row.status).toBe("closed");
    expect(row.closed_at).not.toBeNull();
    expect(row.finalizing_at).not.toBeNull();
    expect(events.some((e) => e.type === "campaign.closed" && e.campaignId === live.id)).toBe(true);
    const types = (await env.h.db.selectFrom("ledger_event").select("type").where("campaign_id", "=", live.id).orderBy("seq").execute()).map((e) => e.type);
    expect(types.at(-1)).toBe("campaign.closed");

    await runCampaignCloser(env.h.ctx, new Date());
    expect(finalizedCount(live.id)).toBe(1);
    expect((await close(live.id)).body.status).toBe("closed");
  });

  it("accepts a submission on a claim that was running when the campaign started closing", async () => {
    const live = await liveCampaign(env.h, builder);
    const t = await makeTester(env.h);
    await enroll(env.h, t, live.id);
    const fr = stepOf(live, "first_run");
    const c = await claim(env.h, t, fr.id);
    await close(live.id);
    // recordAndSubmit reuses the active claim.
    const r = await recordAndSubmit(env.h, t, live, fr, { durationS: 90 });
    expect(r.claim.id).toBe(c.id);
    expect(r.res.status).toBe(201);
    expect(r.res.body.status).toBe("pending_review");
  });

  it("expires claims past their grace on its own", async () => {
    const live = await liveCampaign(env.h, builder);
    const t = await makeTester(env.h);
    await enroll(env.h, t, live.id);
    const c = await claim(env.h, t, stepOf(live, "first_run").id);
    await close(live.id);
    await runCampaignCloser(env.h.ctx, new Date());
    expect(finalizedCount(live.id)).toBe(0);
    const res = await runCampaignCloser(env.h.ctx, new Date(Date.now() + 2 * 3600_000 + 1000));
    expect(res.closed).toContain(live.id);
    expect((await env.h.db.selectFrom("claim").select("status").where("id", "=", c.id).executeTakeFirstOrThrow()).status).toBe("expired");
  });

  it("never finalizes twice when closers race", async () => {
    const live = await liveCampaign(env.h, builder);
    await close(live.id);
    await Promise.all([runCampaignCloser(env.h.ctx, new Date()), runCampaignCloser(env.h.ctx, new Date()), runCampaignCloser(env.h.ctx, new Date())]);
    expect(finalizedCount(live.id)).toBe(1);
    expect((await campaignRow(live.id)).status).toBe("closed");
  });

  it("keeps a campaign closing when finalize fails, refuses new appeals, and retries", async () => {
    const live = await liveCampaign(env.h, builder);
    const t = await makeTester(env.h);
    await enroll(env.h, t, live.id);
    const r = await recordAndSubmit(env.h, t, live, stepOf(live, "think_aloud"), { durationS: 400 });
    await call(env.h, "POST", `/api/submissions/${r.res.body.id}/reject`, { user: builder, body: { reason: "low_effort" } });
    await close(live.id);
    // The tester has a day to appeal, and nothing is settled before that.
    expect((await runCampaignCloser(env.h.ctx, new Date(Date.now() + 23 * 3600_000))).closed).not.toContain(live.id);
    const original = env.h.funding.finalize.bind(env.h.funding);
    env.h.funding.finalize = async () => {
      throw new Error("hub unreachable");
    };
    const nextDay = new Date(Date.now() + 24 * 3600_000 + 60_000);
    await expect(runCampaignCloser(env.h.ctx, nextDay)).rejects.toThrow(/campaign closes failed/);
    env.h.funding.finalize = original;
    const row = await campaignRow(live.id);
    expect(row.status).toBe("closing");
    expect(row.finalizing_at).not.toBeNull();
    const late = await call(env.h, "POST", `/api/submissions/${r.res.body.id}/appeal`, { user: t, body: { note: "Please look again." } });
    expect(late.status).toBe(409);
    expect(errorCode(late)).toBe("campaign_closed");
    expect((await call<{ submissions: SubmissionDto[] }>(env.h, "GET", "/api/me/submissions", { user: t })).body.submissions[0]!.canAppeal).toBe(false);
    await runCampaignCloser(env.h.ctx, nextDay);
    expect(finalizedCount(live.id)).toBe(1);
    expect((await campaignRow(live.id)).status).toBe("closed");
  });

  it("holds the close for an appeal filed while closing, until it resolves for the tester", async () => {
    const live = await liveCampaign(env.h, builder);
    const t = await makeTester(env.h);
    await enroll(env.h, t, live.id);
    const r = await recordAndSubmit(env.h, t, live, stepOf(live, "think_aloud"), { durationS: 400 });
    await call(env.h, "POST", `/api/submissions/${r.res.body.id}/reject`, { user: builder, body: { reason: "low_effort" } });
    await close(live.id);
    expect((await call(env.h, "POST", `/api/submissions/${r.res.body.id}/appeal`, { user: t, body: { note: "I did talk the whole time." } })).status).toBe(201);
    await runCampaignCloser(env.h.ctx, new Date());
    expect(finalizedCount(live.id)).toBe(0);
    const appeal = await env.h.db.selectFrom("appeal").selectAll().where("submission_id", "=", r.res.body.id).executeTakeFirstOrThrow();
    const later = new Date(appeal.due_at.getTime() + 1000);
    await runReviewTimeouts(env.h.ctx, later);
    const res = await runCampaignCloser(env.h.ctx, later);
    expect(res.closed).toContain(live.id);
    expect(finalizedCount(live.id)).toBe(1);
    const payout = await env.h.db.selectFrom("payout").selectAll().where("submission_id", "=", r.res.body.id).executeTakeFirstOrThrow();
    expect(payout.kind).toBe("base");
  });
});
