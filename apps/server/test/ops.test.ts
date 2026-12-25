import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { OpsAppealDto, OpsOverviewDto } from "@proba/shared";
import { CKB, call, enroll, liveCampaign, makeTester, recordAndSubmit, setup, stepOf, type TestEnv, type User } from "./fixtures.js";

let env: TestEnv;
let operator: User;
let builder: User;

beforeAll(async () => {
  env = await setup();
  operator = await env.h.login("operator");
  builder = await env.h.login("builder");
});
afterAll(async () => env.close());

describe("ops overview", () => {
  it("is operator-only", async () => {
    expect((await call(env.h, "GET", "/api/ops/overview")).status).toBe(401);
    expect((await call(env.h, "GET", "/api/ops/overview", { user: builder })).status).toBe(403);
    expect((await call(env.h, "GET", "/api/ops/overview", { user: await env.h.login("tester") })).status).toBe(403);
  });

  it("closes an alert that is dealt with, for operators only", async () => {
    const row = { kind: "tranche_lost", message: "Tranche 1 could not be settled", data: "{}" };
    const { id } = await env.h.db.insertInto("ops_alert").values(row).returning("id").executeTakeFirstOrThrow();
    await env.h.db.insertInto("ops_alert").values([row, { ...row, message: "Tranche 2 could not be settled" }]).execute();
    const path = `/api/ops/alerts/${id}/resolve`;
    expect((await call(env.h, "POST", path, { user: await env.h.login("builder") })).status).toBe(403);
    const op = await env.h.login("operator");
    expect((await call(env.h, "POST", path, { user: op })).status).toBe(200);
    // The same finding written twice is one thing on the page.
    expect((await call<OpsOverviewDto>(env.h, "GET", "/api/ops/overview", { user: op })).body.alerts.map((a) => a.message)).toEqual(["Tranche 2 could not be settled"]);
    expect((await call(env.h, "POST", "/api/ops/alerts/00000000-0000-4000-8000-000000000000/resolve", { user: op })).status).toBe(404);
    await env.h.db.deleteFrom("ops_alert").execute();
  });

  it("reports the hub, the outbox, tranches and open alerts", async () => {
    const live = await liveCampaign(env.h, builder);
    const t = await makeTester(env.h);
    await enroll(env.h, t, live.id);
    const r = await recordAndSubmit(env.h, t, live, stepOf(live, "first_run"), { durationS: 90 });
    await call(env.h, "POST", `/api/submissions/${r.res.body.id}/approve`, { user: builder });
    await env.h.payouts.settle();
    await env.h.db.insertInto("ops_alert").values({ kind: "reconcile_mismatch", message: "Payment state differs", data: "{}" }).execute();
    await env.h.db.insertInto("ops_alert").values({ kind: "old", message: "Resolved", data: "{}", resolved_at: new Date() }).execute();
    const res = await call<OpsOverviewDto>(env.h, "GET", "/api/ops/overview", { user: operator });
    expect(res.status).toBe(200);
    expect(res.body.hub).toEqual({
      pubkey: env.h.hub.pubkey,
      peers: env.h.hub.onlinePeers.size,
      channels: env.h.hub.channels.size,
      localShannons: [...env.h.hub.channels.values()].reduce((s, c) => s + c.localBalance, 0n).toString(),
      remoteShannons: [...env.h.hub.channels.values()].reduce((s, c) => s + c.remoteBalance, 0n).toString(),
    });
    expect(BigInt(res.body.hub.localShannons)).toBeGreaterThan(0n * CKB);
    expect(res.body.outbox.paid).toBe(1);
    expect(res.body.tranches.received).toBeGreaterThanOrEqual(1);
    expect(res.body.alerts.map((a) => a.kind)).toEqual(["reconcile_mismatch"]);
    expect(res.body.sponsorPool).toBeNull();
  });

  it("still answers when the hub is unreachable", async () => {
    const original = env.h.hub.listChannels.bind(env.h.hub);
    env.h.hub.listChannels = async () => {
      throw new Error("connect ECONNREFUSED");
    };
    try {
      const res = await call<OpsOverviewDto>(env.h, "GET", "/api/ops/overview", { user: operator });
      expect(res.status).toBe(200);
      expect(res.body.hub).toMatchObject({ pubkey: env.h.ctx.hubIdentity.pubkey, peers: 0, channels: 0 });
      expect(res.body.alerts[0]).toMatchObject({ kind: "hub_unreachable" });
    } finally {
      env.h.hub.listChannels = original;
    }
  });
});

describe("ops appeals", () => {
  it("lists appeals by status and route", async () => {
    const live = await liveCampaign(env.h, builder);
    const t = await makeTester(env.h);
    await enroll(env.h, t, live.id);
    const r = await recordAndSubmit(env.h, t, live, stepOf(live, "think_aloud"), { durationS: 400 });
    await call(env.h, "POST", `/api/submissions/${r.res.body.id}/reject`, { user: builder, body: { reason: "low_effort" } });
    await call(env.h, "POST", `/api/submissions/${r.res.body.id}/appeal`, { user: t, body: { note: "Please watch it again." } });
    const open = await call<{ appeals: OpsAppealDto[] }>(env.h, "GET", "/api/ops/appeals", { user: operator });
    const mine = open.body.appeals.find((a) => a.submission.id === r.res.body.id)!;
    expect(mine).toMatchObject({ status: "open", route: "operator", note: "Please watch it again.", campaignTitle: live.title });
    expect(mine.submission.status).toBe("appealed");
    await call(env.h, "POST", `/api/ops/appeals/${mine.id}/decide`, { user: operator, body: { decision: "uphold" } });
    const stillOpen = await call<{ appeals: OpsAppealDto[] }>(env.h, "GET", "/api/ops/appeals", { user: operator });
    expect(stillOpen.body.appeals.find((a) => a.id === mine.id)).toBeUndefined();
    const all = await call<{ appeals: OpsAppealDto[] }>(env.h, "GET", "/api/ops/appeals?status=all&route=all", { user: operator });
    expect(all.body.appeals.find((a) => a.id === mine.id)?.status).toBe("upheld");
    expect((await call(env.h, "GET", "/api/ops/appeals?status=bogus", { user: operator })).status).toBe(400);
    expect((await call(env.h, "POST", `/api/ops/appeals/00000000-0000-4000-8000-0000000000ab/decide`, { user: operator, body: { decision: "uphold" } })).status).toBe(404);
  });
});
