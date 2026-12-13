import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import type { BuilderCampaignDto, ReportDto } from "@proba/shared";
import { call, createDraft, enroll, liveCampaign, makeTester, recordAndSubmit, setup, stepOf, type Tester, type TestEnv, type User } from "./fixtures.js";
import { verifyLedger } from "../src/services/ledger.js";
import { testerLabels } from "../src/services/pseudonym.js";

let env: TestEnv;
let builder: User;
let live: BuilderCampaignDto;
let testers: Tester[];
const ids: Record<string, string> = {};

beforeAll(async () => {
  env = await setup();
  builder = await env.h.login("builder", "Acme Labs");
  live = await liveCampaign(env.h, builder, {
    steps: [{ kind: "first_run", title: '=Sign up, "quickly"', instructions: "Create an account and reach the home screen.", priceUsd: 2, maxPerTester: 1 }],
  });
  testers = [
    await makeTester(env.h, "Alice Realname", { country: "KE" }),
    await makeTester(env.h, "Bob Realname", { country: "NG" }),
    await makeTester(env.h, "Carol Realname"),
    await makeTester(env.h, "Dan Realname", { country: "KE" }),
  ];
  for (const [i, t] of testers.entries()) await enroll(env.h, t, live.id, i === 0 ? { "cf-ipcountry": "KE" } : {});
  const step = stepOf(live, "first_run");
  const shared = randomBytes(1000);
  const [a, b, c, d] = testers as [Tester, Tester, Tester, Tester];
  ids.paidA = (await recordAndSubmit(env.h, a, live, step, { durationS: 90, data: shared })).res.body.id;
  ids.paidB = (await recordAndSubmit(env.h, b, live, step, { durationS: 90 })).res.body.id;
  ids.dup = (await recordAndSubmit(env.h, c, live, step, { durationS: 90, data: shared })).res.body.id;
  ids.pending = (await recordAndSubmit(env.h, d, live, step, { durationS: 90 })).res.body.id;
  for (const id of [ids.paidA, ids.paidB]) await call(env.h, "POST", `/api/submissions/${id}/approve`, { user: builder });
  await env.h.payouts.settle();
  // Known delays for the median: 2 s and 4 s.
  const base = new Date("2026-12-14T10:00:00Z").getTime();
  await env.h.db.updateTable("payout").set({ approved_at: new Date(base), paid_at: new Date(base + 2000) }).where("submission_id", "=", ids.paidA).execute();
  await env.h.db.updateTable("payout").set({ approved_at: new Date(base), paid_at: new Date(base + 4000) }).where("submission_id", "=", ids.paidB).execute();
  // One builder rejection on a fresh tester.
  const e = await makeTester(env.h, "Eve Realname", { country: "NG" });
  await enroll(env.h, e, live.id);
  ids.rejected = (await recordAndSubmit(env.h, e, live, step, { durationS: 90 })).res.body.id;
  await call(env.h, "POST", `/api/submissions/${ids.rejected}/reject`, { user: builder, body: { reason: "app_not_shown", note: "Only the desktop showed." } });
  // Its appeal was decided against the tester: the report keeps both the rejection and the appeal's outcome.
  await env.h.db.insertInto("appeal").values({ submission_id: ids.rejected, route: "operator", status: "upheld", due_at: new Date(), resolved_at: new Date() }).execute();
  testers.push(e);
});
afterAll(async () => env.close());

describe("public report", () => {
  it("is public by id or slug, pseudonymous, and lists every rejection with its reason", async () => {
    const byId = await call<ReportDto>(env.h, "GET", `/api/campaigns/${live.id}/report`);
    const bySlug = await call<ReportDto>(env.h, "GET", `/api/campaigns/${live.slug}/report`);
    expect(byId.status).toBe(200);
    expect(bySlug.body.rows).toEqual(byId.body.rows);
    const r = byId.body;
    expect(r.campaign).toMatchObject({ id: live.id, builderName: "Acme Labs" });
    for (const t of testers) {
      expect(byId.raw).not.toContain(t.accountId);
      expect(byId.raw).not.toContain(t.pubkey);
    }
    expect(byId.raw).not.toMatch(/Realname/);
    expect(byId.raw).not.toContain("Only the desktop showed.");
    const labels = new Set(r.rows.map((x) => x.tester));
    expect(labels.size).toBe(5);
    for (const l of labels) expect(l).toMatch(/^Tester [0-9a-f]{4,}$/);

    const row = (id: string) => r.rows.find((x) => x.submissionId === id)!;
    expect(row(ids.paidA!)).toMatchObject({ status: "approved", reason: null, countryDeclared: "KE", countryByIp: "KE" });
    expect(row(ids.paidA!).paymentHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(row(ids.paidA!).preimage).toMatch(/^0x[0-9a-f]{64}$/);
    expect(row(ids.paidA!).paidAt).not.toBeNull();
    expect(row(ids.dup!)).toMatchObject({ status: "rejected", reason: "duplicate_evidence", paymentHash: null, preimage: null, amountShannons: null });
    expect(row(ids.rejected!)).toMatchObject({ status: "rejected", reason: "app_not_shown", appealOutcome: "upheld", appealedReason: "app_not_shown" });
    expect(row(ids.paidA!).appealOutcome).toBeNull();
    expect(row(ids.pending!)).toMatchObject({ status: "pending_review", paymentHash: null, decidedAt: null });
  });

  it("computes the metrics", async () => {
    const r = (await call<ReportDto>(env.h, "GET", `/api/campaigns/${live.id}/report`)).body;
    expect(r.metrics).toMatchObject({
      submitted: 5,
      approved: 2,
      rejected: 2,
      paid: 2,
      rejectionsByReason: { duplicate_evidence: 1, app_not_shown: 1 },
      medianApprovalToPaySeconds: 3,
      costPerVerifiedStepUsd: 2.4,
      testersByCountry: { KE: 2, NG: 2, unknown: 1 },
    });
    const dash = (await call<BuilderCampaignDto>(env.h, "GET", `/api/campaigns/${live.id}`, { user: builder })).body;
    expect(r.metrics.trancheSummary).toEqual({ locked: dash.budget.lockedShannons, settled: dash.budget.settledShannons, returned: dash.budget.returnedShannons });
    const head = await env.h.db.selectFrom("ledger_event").select(["seq", "hash"]).where("campaign_id", "=", live.id).orderBy("seq", "desc").limit(1).executeTakeFirstOrThrow();
    expect(r.ledgerHead).toEqual({ seq: head.seq, hash: head.hash });
    expect(await verifyLedger(env.h.db, live.id)).toBeNull();
  });

  it("exports CSV with quoting and formula injection neutralised", async () => {
    const res = await call(env.h, "GET", `/api/campaigns/${live.slug}/report.csv`);
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("text/csv; charset=utf-8");
    expect(res.headers["content-disposition"]).toContain(`proba-${live.slug}-report.csv`);
    const lines = res.raw.trimEnd().split("\r\n");
    expect(lines[0]).toBe("submissionId,stepTitle,stepKind,tester,countryDeclared,countryByIp,status,reason,appealOutcome,appealedReason,evidenceSha256,paymentHash,preimage,amountShannons,submittedAt,decidedAt,paidAt");
    expect(lines).toHaveLength(6);
    expect(lines[1]).toContain(`"'=Sign up, ""quickly"""`);
    expect(res.raw).toContain("duplicate_evidence");
  });

  it("hides drafts from the public and unknown campaigns are 404", async () => {
    const draft = await createDraft(env.h, builder);
    expect((await call(env.h, "GET", `/api/campaigns/${draft.id}/report`)).status).toBe(404);
    expect((await call(env.h, "GET", `/api/campaigns/${draft.slug}/report.csv`)).status).toBe(404);
    expect((await call(env.h, "GET", `/api/campaigns/${draft.id}/report`, { user: builder })).status).toBe(200);
    expect((await call(env.h, "GET", `/api/campaigns/nope/report`)).status).toBe(404);
  });
});

describe("tester labels", () => {
  it("are stable per campaign, differ across campaigns, and stay distinct on collisions", () => {
    const a = testerLabels("c1", ["t1", "t2"]);
    expect(testerLabels("c1", ["t2", "t1"]).get("t1")).toBe(a.get("t1"));
    expect(testerLabels("c2", ["t1"]).get("t1")).not.toBe(a.get("t1"));
    const many = testerLabels("c1", Array.from({ length: 2000 }, (_, i) => `tester-${i}`));
    expect(new Set(many.values()).size).toBe(2000);
  });
});
