import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import type { BuilderCampaignDto, StatsDto } from "@proba/shared";
import { ALL_ROUTES, call, enroll, liveCampaign, makeTester, recordAndSubmit, setup, stepOf, type Tester, type TestEnv, type User } from "./fixtures.js";
import { statsRoutesWith } from "../src/http/routes/stats.js";

let env: TestEnv;
let clock = 1_000_000;
let builder: User;
let live: BuilderCampaignDto;
let testers: Tester[];

beforeAll(async () => {
  env = await setup({ routes: [...ALL_ROUTES, statsRoutesWith({ now: () => clock })] });
});
afterAll(async () => env.close());

const stats = async () => {
  const res = await call<StatsDto>(env.h, "GET", "/api/stats");
  expect(res.status).toBe(200);
  return res;
};

describe("public stats", () => {
  it("answers zeros and no median before anything happened, without signing in", async () => {
    expect((await stats()).body).toEqual({
      testersPaid: 0,
      stepsApproved: 0,
      medianPayoutSeconds: null,
      countries: 0,
      network: "testnet",
      recent: [],
      budget: { lockedShannons: "0", settledShannons: "0", returnedShannons: "0" },
    });
  });

  it("counts paid testers, approved steps, the median payout time and countries, once the cache expires", async () => {
    builder = await env.h.login("builder", "Acme Labs");
    live = await liveCampaign(env.h, builder, {
      steps: [{ kind: "first_run", title: "Sign up", instructions: "Create an account and reach the home screen.", priceUsd: 2, maxPerTester: 1 }],
    });
    testers = [
      await makeTester(env.h, "Alice", { country: "KE" }),
      await makeTester(env.h, "Bob", { country: "NG" }),
      await makeTester(env.h, "Carol", { country: "KE" }),
      await makeTester(env.h, "Dan"),
      await makeTester(env.h, "Eve", { country: "VN" }),
    ];
    const step = stepOf(live, "first_run");
    const ids: string[] = [];
    for (const t of testers) {
      await enroll(env.h, t, live.id);
      ids.push((await recordAndSubmit(env.h, t, live, step, { durationS: 90 })).res.body.id);
    }
    const [a, b, c, d, e] = ids as [string, string, string, string, string];
    for (const id of [a, b, c, d]) expect((await call(env.h, "POST", `/api/submissions/${id}/approve`, { user: builder })).status).toBe(200);
    expect((await call(env.h, "POST", `/api/submissions/${e}/reject`, { user: builder, body: { reason: "app_not_shown" } })).status).toBe(200);
    await env.h.payouts.settle();

    // Known delays: 2 s, 4 s and 9 s paid; Carol's payout is still waiting for her to come back online.
    const base = new Date("2026-12-14T10:00:00Z").getTime();
    const delay = async (submissionId: string, s: number) =>
      env.h.db.updateTable("payout").set({ approved_at: new Date(base), paid_at: new Date(base + s * 1000) }).where("submission_id", "=", submissionId).execute();
    await delay(a, 2);
    await delay(b, 4);
    await delay(d, 9);
    await env.h.db.updateTable("payout").set({ status: "waiting_payee", paid_at: null, preimage: null }).where("submission_id", "=", c).execute();
    // A paid refund goes to the builder: it is neither a tester paid nor a step payout time.
    await env.h.db
      .insertInto("payout")
      .values({
        campaign_id: live.id,
        payee_account_id: builder.accountId,
        payee_pubkey: `02${randomBytes(32).toString("hex")}`,
        kind: "refund",
        amount_shannons: 100_000_000n,
        payment_hash: `0x${randomBytes(32).toString("hex")}`,
        status: "paid",
        approved_at: new Date(base),
        paid_at: new Date(base + 600_000),
      })
      .execute();

    // Dan declared no country, so his enrolment's country counts; Alice's declared Kenya wins over hers.
    const [alice, , , dan] = testers as [Tester, Tester, Tester, Tester, Tester];
    await env.h.db.updateTable("enrollment").set({ ip_country: "GH" }).where("tester_id", "=", dan.accountId).execute();
    await env.h.db.updateTable("enrollment").set({ ip_country: "US" }).where("tester_id", "=", alice.accountId).execute();

    // Within the minute the cached answer stands.
    expect((await stats()).body.stepsApproved).toBe(0);

    clock += 60_000;
    const res = await stats();
    expect(res.body).toMatchObject({ testersPaid: 3, stepsApproved: 4, medianPayoutSeconds: 4, countries: 3, network: "testnet" });
    // The three paid steps, newest first, with their delay; the refund and Carol's waiting payout are not among them.
    expect(res.body.recent.map((r) => r.seconds)).toEqual([9, 4, 2]);
    expect(res.body.recent[0]).toMatchObject({ stepTitle: "First run", campaignTitle: null, reportSlug: null, viaDeposit: false });
    // Shared by link only, a running campaign is not named; once its builder lists it, it is.
    expect(res.raw).not.toContain(live.slug);
    expect(BigInt(res.body.budget.lockedShannons) + BigInt(res.body.budget.settledShannons)).toBeGreaterThan(0n);
    expect(res.headers["cache-control"]).toBe("public, max-age=60");
    // Totals only: no account, campaign or tester identifier leaves the route.
    for (const t of testers) expect(res.raw).not.toContain(t.accountId);
    expect(res.raw).not.toContain(live.id);

    await env.h.db.updateTable("campaign").set({ listed: true }).where("id", "=", live.id).execute();
    clock += 60_000;
    expect((await stats()).body.recent[0]).toMatchObject({ campaignTitle: live.title, reportSlug: live.slug });
    // Closed, its report is public either way.
    await env.h.db.updateTable("campaign").set({ listed: false, status: "closed", closed_at: new Date(clock) }).where("id", "=", live.id).execute();
    clock += 60_000;
    expect((await stats()).body.recent[0]).toMatchObject({ campaignTitle: live.title, reportSlug: live.slug });
  });
});
