import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { REFERENCE_CKB_USD_RATE, STEP_RULES, templateStepsFor, usdToShannons, type BuilderCampaignDto } from "@proba/shared";
import { CKB, call, createDraft, errorCode, fund, liveCampaign, setup, stepOf, type TestEnv, type User } from "./fixtures.js";
import { verifyLedger } from "../src/services/ledger.js";
import { clearRateCache, currentCkbUsdRate } from "../src/services/rates.js";

let env: TestEnv;
let builder: User;
const APP_NODE = `02${"c".repeat(64)}`;

beforeAll(async () => {
  env = await setup({ env: { PROBA_DEMO_CLOCK_SPEED: "3600" } });
  builder = await env.h.login("builder", "Acme Labs");
});
afterAll(async () => env.close());

describe("create", () => {
  it("creates a validation pack from template defaults, dropping the payment step without an app node", async () => {
    const c = await createDraft(env.h, builder);
    expect(c.status).toBe("draft");
    expect(c.steps.map((s) => s.kind)).toEqual(["first_run", "think_aloud"]);
    expect(c.slug).toMatch(/^acme-wallet-beta-[a-z2-9]{5}$/);
    expect(c.ckbUsdRate).toBe(REFERENCE_CKB_USD_RATE);
    expect(c.testerCap).toBe(10);
    expect(c.clockSpeed).toBe(1);
    expect(c.demo).toBe(false);
    const fr = stepOf(c, "first_run");
    expect(fr.payoutShannons).toBe(usdToShannons(1, REFERENCE_CKB_USD_RATE).toString());
    expect(fr).toMatchObject({ reviewer: "builder", disputeRule: "none", timeoutS: STEP_RULES.first_run.autoApproveAfterS, minDurationS: 60, maxDurationS: 120 });
    expect(stepOf(c, "think_aloud")).toMatchObject({ disputeRule: "one_appeal_operator", minDurationS: 300, maxDurationS: 600 });
    expect(c.budget.availableShannons).toBe("0");
    expect(c.tranches).toEqual([]);
    const ev = await env.h.db.selectFrom("ledger_event").selectAll().where("campaign_id", "=", c.id).execute();
    expect(ev.map((e) => e.type)).toEqual(["campaign.created"]);
    expect(await verifyLedger(env.h.db, c.id)).toBeNull();
  });

  it("keeps the payment step with an app node and gives every campaign a unique slug", async () => {
    const a = await createDraft(env.h, builder, { appNodePubkey: APP_NODE });
    const b = await createDraft(env.h, builder, { appNodePubkey: APP_NODE });
    expect(a.steps.map((s) => s.kind)).toEqual(["first_run", "make_payment", "think_aloud"]);
    expect(stepOf(a, "make_payment")).toMatchObject({ reviewer: "automatic", timeoutS: null });
    expect(a.appNodePubkey).toBe(APP_NODE);
    expect(a.slug).not.toBe(b.slug);
  });

  it("takes custom steps and prices them at the frozen rate", async () => {
    const c = await createDraft(env.h, builder, {
      template: "bug_bash",
      steps: [
        { kind: "bug_report", title: "Find a crash", instructions: "Report one crash with steps.", priceUsd: 4.5, maxPerTester: 3 },
        { kind: "reproduction", title: "Reproduce", instructions: "Follow the steps of another tester.", priceUsd: 0.5, maxPerTester: 2 },
      ],
    });
    expect(c.steps.map((s) => [s.kind, s.priceUsd, s.maxPerTester])).toEqual([["bug_report", 4.5, 3], ["reproduction", 0.5, 2]]);
    expect(stepOf(c, "bug_report").payoutShannons).toBe(usdToShannons(4.5, REFERENCE_CKB_USD_RATE).toString());
  });

  it("sets the demo clock from the environment", async () => {
    const c = await createDraft(env.h, builder, { demoClock: true });
    expect(c).toMatchObject({ demo: true, clockSpeed: 3600 });
  });

  it.each([
    ["step instructions", { steps: [{ kind: "first_run", title: "First run", instructions: "Then leave us a 5-star review on Google Play.", priceUsd: 1, maxPerTester: 1 }] }, "steps.0.instructions"],
    ["the title", { title: "Rate us five stars" }, "title"],
    ["a public listing link", { appUrl: "https://play.google.com/store/apps/details?id=com.acme" }, "appUrl"],
    ["a public install", { steps: [{ kind: "first_run", title: "Install it", instructions: "Download the app from the Play Store and open it.", priceUsd: 1, maxPerTester: 1 }] }, "steps.0.instructions"],
  ])("rejects a policy breach in %s and lists the violations", async (_label, patch, field) => {
    const res = await call<{ error: { code: string; details: { violations: Array<{ field: string }> } } }>(env.h, "POST", "/api/campaigns", {
      user: builder,
      body: { template: "validation_pack", title: "Acme beta", appUrl: "https://acme.example", testers: 5, ...patch },
    });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("policy_breach");
    expect(res.body.error.details.violations.map((v) => v.field)).toContain(field);
  });

  it("allows installing from a closed-test opt-in link", async () => {
    const c = await createDraft(env.h, builder, {
      template: "play_pass",
      appUrl: "https://play.google.com/apps/testing/com.acme",
      steps: templateStepsFor("play_pass", "testnet").map((s) => (s.custom?.daily ? { ...s, instructions: "Install from the closed-test opt-in link, then open the app daily." } : s)),
    });
    expect(c.steps[1]).toMatchObject({ daily: true, maxPerTester: 14 });
  });

  it.each([
    ["app_node_required", { steps: [{ kind: "make_payment", title: "Pay", instructions: "Pay the invoice.", priceUsd: 1, maxPerTester: 1 }] }],
    ["reproduction_needs_bug_step", { steps: [{ kind: "reproduction", title: "Repro", instructions: "Reproduce a bug.", priceUsd: 1, maxPerTester: 1 }] }],
    ["too_many_days", { steps: [{ kind: "daily_open", title: "Daily", instructions: "Open the app.", priceUsd: 0.12, maxPerTester: 20 }] }],
    ["invalid_request", { testers: 0 }],
  ])("rejects %s", async (code, patch) => {
    const res = await call(env.h, "POST", "/api/campaigns", { user: builder, body: { template: "validation_pack", title: "Acme beta", appUrl: "https://acme.example", testers: 5, ...patch } });
    expect(res.status).toBe(400);
    expect(errorCode(res)).toBe(code);
  });

  it("requires a builder", async () => {
    expect((await call(env.h, "POST", "/api/campaigns", { body: { template: "validation_pack" } })).status).toBe(401);
    const tester = await env.h.login("tester");
    const res = await call(env.h, "POST", "/api/campaigns", { user: tester, body: { template: "validation_pack", title: "x y z", appUrl: "https://a.example", testers: 1 } });
    expect(res.status).toBe(403);
  });
});

describe("read and edit", () => {
  it("lets only the owner (or an operator) read a campaign, and lists the builder's own", async () => {
    const mine = await createDraft(env.h, builder);
    const other = await env.h.login("builder");
    expect((await call(env.h, "GET", `/api/campaigns/${mine.id}`, { user: other })).status).toBe(403);
    expect((await call(env.h, "GET", `/api/campaigns/not-a-uuid`, { user: builder })).status).toBe(404);
    const op = await env.h.login("operator");
    expect((await call(env.h, "GET", `/api/campaigns/${mine.id}`, { user: op })).status).toBe(200);
    const theirs = await createDraft(env.h, other);
    const list = await call<{ campaigns: BuilderCampaignDto[] }>(env.h, "GET", "/api/campaigns", { user: other });
    expect(list.body.campaigns.map((c) => c.id)).toEqual([theirs.id]);
  });

  it("edits a draft, keeps fields not sent, re-runs the policy check, and refuses while holds are locked", async () => {
    const c = await createDraft(env.h, builder, { demoClock: true });
    const res = await call<BuilderCampaignDto>(env.h, "PATCH", `/api/campaigns/${c.id}`, { user: builder, body: { title: "Acme wallet beta 2", testers: 7 } });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ title: "Acme wallet beta 2", testerCap: 7, demo: true, clockSpeed: 3600 });
    expect(res.body.steps.map((s) => s.kind)).toEqual(["first_run", "think_aloud"]);

    const steps = await call<BuilderCampaignDto>(env.h, "PATCH", `/api/campaigns/${c.id}`, {
      user: builder,
      body: { demoClock: false, steps: [{ kind: "first_run", title: "Sign up", instructions: "Create an account.", priceUsd: 2, maxPerTester: 1 }] },
    });
    expect(steps.body).toMatchObject({ demo: false, clockSpeed: 1 });
    expect(steps.body.steps).toHaveLength(1);
    expect(steps.body.steps[0]!.payoutShannons).toBe(usdToShannons(2, REFERENCE_CKB_USD_RATE).toString());

    const breach = await call(env.h, "PATCH", `/api/campaigns/${c.id}`, { user: builder, body: { title: "Give us a good review" } });
    expect(errorCode(breach)).toBe("policy_breach");

    await fund(env.h, c.id);
    // While holds are locked the builder changes the budget first (POST /unfund), which makes it a draft again.
    const late = await call(env.h, "PATCH", `/api/campaigns/${c.id}`, { user: builder, body: { title: "Too late now" } });
    expect(late.status).toBe(409);
    expect(errorCode(late)).toBe("funding");
  });

  it("shows tranches with exact send params for requested ones, and the budget", async () => {
    const c = await createDraft(env.h, builder);
    await fund(env.h, c.id, 1000n * CKB);
    await env.h.db
      .insertInto("tranche")
      .values({ campaign_id: c.id, idx: 1, amount_shannons: 1000n * CKB, payment_hash: `0x${"ab".repeat(32)}`, preimage_enc: Buffer.alloc(48), invoice: "fibt1requested", final_expiry_delta_ms: 9_600_000n, tlc_expiry_limit_ms: 432_000_000n, hold_ms: 432_000_000n, status: "requested" })
      .execute();
    const res = await call<BuilderCampaignDto>(env.h, "GET", `/api/campaigns/${c.id}`, { user: builder });
    expect(res.body.status).toBe("funding");
    expect(res.body.tranches.map((t) => t.status)).toEqual(["received", "requested"]);
    expect(res.body.tranches[0]!.sendParams).toBeNull();
    expect(res.body.tranches[1]!.sendParams).toEqual({ invoice: "fibt1requested", tlc_expiry_limit: `0x${(432_000_000).toString(16)}` });
    expect(res.body.budget).toMatchObject({ lockedShannons: (1000n * CKB).toString(), availableShannons: (1000n * CKB).toString(), reservedShannons: "0" });
    expect(res.body.counts).toEqual({ testers: 0, idle: 0, pendingReview: 0, approved: 0, rejected: 0, paid: 0 });
  });
});

describe("publish and close", () => {
  it("publishes only a funded campaign with the attestation, and scales closes_at by the demo clock", async () => {
    const c = await createDraft(env.h, builder, { demoClock: true });
    const url = `/api/campaigns/${c.id}/publish`;
    expect(errorCode(await call(env.h, "POST", url, { user: builder, body: {} }))).toBe("invalid_request");
    expect(errorCode(await call(env.h, "POST", url, { user: builder, body: { policyAttested: true } }))).toBe("not_funding");
    await env.h.db.updateTable("campaign").set({ status: "funding" }).where("id", "=", c.id).execute();
    expect(errorCode(await call(env.h, "POST", url, { user: builder, body: { policyAttested: true } }))).toBe("not_funded");
    const other = await env.h.login("builder");
    expect((await call(env.h, "POST", url, { user: other, body: { policyAttested: true } })).status).toBe(403);
    await fund(env.h, c.id);
    const before = Date.now();
    const res = await call<BuilderCampaignDto & { closesAt: string | null }>(env.h, "POST", url, { user: builder, body: { policyAttested: true } });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("live");
    expect(res.body.publishedAt).not.toBeNull();
    // validation_pack runs 5 days; at 3600x that is 120 real seconds.
    const row = await env.h.db.selectFrom("campaign").selectAll().where("id", "=", c.id).executeTakeFirstOrThrow();
    expect(row.closes_at!.getTime() - row.published_at!.getTime()).toBe(120_000);
    // On the demo clock only its builder ends it, so no end is promised.
    expect(res.body.closesAt).toBeNull();
    expect(row.policy_attested_at!.getTime()).toBeGreaterThanOrEqual(before - 1000);
    // Publishing again is a no-op.
    expect((await call(env.h, "POST", url, { user: builder, body: { policyAttested: true } })).status).toBe(200);
  });

  it("refuses to publish when a step breaches policy even if it slipped into the database", async () => {
    const c = await createDraft(env.h, builder);
    await fund(env.h, c.id);
    await env.h.db.updateTable("step_def").set({ instructions: "Leave a review on the Play Store." }).where("campaign_id", "=", c.id).execute();
    const res = await call(env.h, "POST", `/api/campaigns/${c.id}/publish`, { user: builder, body: { policyAttested: true } });
    expect(errorCode(res)).toBe("policy_breach");
  });

  it("closes a live campaign once and refuses to close a draft", async () => {
    const c = await liveCampaign(env.h, builder);
    const res = await call<BuilderCampaignDto>(env.h, "POST", `/api/campaigns/${c.id}/close`, { user: builder });
    expect(res.body.status).toBe("closing");
    expect((await call<BuilderCampaignDto>(env.h, "POST", `/api/campaigns/${c.id}/close`, { user: builder })).body.status).toBe("closing");
    const types = (await env.h.db.selectFrom("ledger_event").select("type").where("campaign_id", "=", c.id).orderBy("seq").execute()).map((e) => e.type);
    expect(types).toEqual(["campaign.created", "campaign.published", "campaign.closing"]);
    const draft = await createDraft(env.h, builder);
    expect(errorCode(await call(env.h, "POST", `/api/campaigns/${draft.id}/close`, { user: builder }))).toBe("not_published");
  });
});

describe("rates", () => {
  it("uses the reference rate by default and falls back to it when the live source fails", async () => {
    clearRateCache();
    expect(await currentCkbUsdRate()).toEqual({ rate: REFERENCE_CKB_USD_RATE, source: "reference" });
    const failing = (async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    expect(await currentCkbUsdRate({ source: "coingecko", fetchImpl: failing })).toEqual({ rate: REFERENCE_CKB_USD_RATE, source: "reference" });
    const ok = (async () => new Response(JSON.stringify({ "nervos-network": { usd: 0.0042 } }), { status: 200 })) as unknown as typeof fetch;
    expect(await currentCkbUsdRate({ source: "coingecko", fetchImpl: ok })).toEqual({ rate: 0.0042, source: "coingecko" });
    clearRateCache();
  });
});
