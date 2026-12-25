/** Fair places and steps: unused places, running steps, repeated tries, accounts in one browser, blocked testers, track records. */
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { customEvidenceSha256, type BuilderCampaignDto, type CampaignTesterDto, type ClaimDto, type CreateCampaignBody, type MarketDto, type PublicCampaignDto, type ReportDto, type StepInput, type SubmissionDetailDto, type TaskFeedDetailDto, type TrackRecordDto } from "@proba/shared";
import { call, claim, createDraft, enroll, errorCode, fakeWebm, fund, liveCampaign, makeTester, recordAndSubmit, setup, stepOf, testerInvoice, upload, type TestEnv, type Tester, type User } from "./fixtures.js";
import { campaignBudget } from "../src/services/budget.js";
import { networkKey } from "../src/services/testers.js";
import { runEvidenceRetention } from "../src/workers/evidence-retention.js";
import { runClaimExpiry } from "../src/workers/claim-expiry.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

let env: TestEnv;
let builder: User;
beforeAll(async () => {
  env = await setup();
  builder = await env.h.login("builder");
});
afterAll(async () => env.close());

const db = () => env.h.db;
const ago = (ms: number) => new Date(Date.now() - ms);
const join = (t: User, id: string, headers: Record<string, string> = {}) => call(env.h, "POST", `/api/campaigns/${id}/enroll`, { user: t, headers });
const start = (t: User, stepId: string, occurrenceKey?: string) => call<ClaimDto>(env.h, "POST", "/api/claims", { user: t, body: { stepId, occurrenceKey } });
const stop = (t: User, claimId: string) => call<ClaimDto>(env.h, "POST", `/api/claims/${claimId}/stop`, { user: t });
const card = async (c: { slug: string }, t?: User) => (await call<PublicCampaignDto>(env.h, "GET", `/api/c/${c.slug}`, { user: t })).body;
const feed = async (t: User) => (await call<TaskFeedDetailDto>(env.h, "GET", "/api/me/tasks", { user: t })).body;
const feedStep = async (t: User, stepId: string) => (await feed(t)).campaigns.flatMap((c) => c.steps).find((s) => s.step.id === stepId)!;
const testers = async (c: { id: string }, u: User = builder) => (await call<{ testers: CampaignTesterDto[] }>(env.h, "GET", `/api/campaigns/${c.id}/testers`, { user: u })).body.testers;
const block = (c: { id: string }, t: User, body: unknown = {}, u: User = builder) => call(env.h, "POST", `/api/campaigns/${c.id}/testers/${t.accountId}/block`, { user: u, body });
const unblock = (c: { id: string }, t: User) => call(env.h, "DELETE", `/api/campaigns/${c.id}/testers/${t.accountId}/block`, { user: builder });
const place = (c: { id: string }, t: User) => db().selectFrom("enrollment").selectAll().where("campaign_id", "=", c.id).where("tester_id", "=", t.accountId).executeTakeFirstOrThrow();
const joinedAgo = (c: { id: string }, t: User, ms: number) => db().updateTable("enrollment").set({ active_since: ago(ms) }).where("campaign_id", "=", c.id).where("tester_id", "=", t.accountId).execute();
/** The step's time ran out this long ago. */
const ranOut = (id: string, ms: number) => db().updateTable("claim").set({ expires_at: ago(ms), status: "expired" }).where("id", "=", id).execute();
async function joined(c: { id: string }): Promise<Tester> {
  const t = await makeTester(env.h);
  await enroll(env.h, t, c.id);
  return t;
}
const small = (testers: number, body: Partial<CreateCampaignBody> = {}) => liveCampaign(env.h, builder, { testers, ...body });
const custom = (patch: Partial<StepInput> = {}): StepInput => ({
  kind: "custom",
  title: "Say what you saw",
  instructions: "Open the app and look around for a minute.",
  priceUsd: 0.5,
  maxPerTester: 1,
  custom: { proofs: [{ id: "p1", type: "text", label: "What did you see?", format: "free" }], doneRule: "Two sentences about the first screen.", review: "builder", reviewWindowS: 86_400, claimWindowS: 7200, device: "any", daily: false },
  ...patch,
});
async function submitText(t: Tester, c: BuilderCampaignDto, k: ClaimDto, text: string) {
  const step = c.steps.find((s) => s.id === k.stepId)!;
  const evidenceSha256 = await customEvidenceSha256(k.id, [{ id: "p1", type: "text", value: text }]);
  const inv = testerInvoice(t, c.id, k.id, evidenceSha256, BigInt(step.payoutShannons));
  return call<SubmissionDetailDto>(env.h, "POST", `/api/claims/${k.id}/submit`, { user: t, body: { evidenceSha256, payoutInvoice: inv.invoice, proofs: [{ id: "p1", text }], form: {} } });
}

describe("a place nobody uses", () => {
  it("goes to the next tester after a day, and its tester is told", async () => {
    const c = await small(1);
    const first = await joined(c);
    const before = await card(c, first);
    expect(before.place?.state).toBe("held");
    expect(new Date(before.place!.keptUntil!).getTime()).toBeGreaterThan(Date.now() + DAY - 60_000);
    const second = await makeTester(env.h);
    expect(errorCode(await join(second, c.id))).toBe("campaign_full");

    await joinedAgo(c, first, DAY + 60_000);
    expect((await card(c)).slotsLeft).toBe(1);
    expect((await call<BuilderCampaignDto>(env.h, "GET", `/api/campaigns/${c.id}`, { user: builder })).body.counts).toMatchObject({ testers: 1, idle: 1 });
    // Still theirs while nobody else wants it.
    expect((await feed(first)).campaigns).toHaveLength(1);
    expect((await join(second, c.id)).status).toBe(201);

    expect(await place(c, first)).toMatchObject({ status: "released" });
    const mine = await feed(first);
    expect(mine.campaigns).toHaveLength(0);
    expect(mine.lost).toMatchObject([{ campaignId: c.id, slug: c.slug, slotsLeft: 0 }]);
    expect((await card(c, first)).place).toEqual({ state: "released", keptUntil: null });
    expect((await card(c, first)).enrolled).toBe(false);
    expect(errorCode(await start(first, stepOf(c, "first_run").id))).toBe("place_lost");
    expect(errorCode(await join(first, c.id))).toBe("campaign_full");

    // And back again, once the other place is unused too.
    const created = (await place(c, first)).created_at;
    await joinedAgo(c, second, DAY + 60_000);
    expect((await join(first, c.id)).status).toBe(201);
    const back = await place(c, first);
    expect(back).toMatchObject({ status: "active", released_at: null, created_at: created });
    expect(back.active_since.getTime()).toBeGreaterThan(Date.now() - 10_000);
    expect((await place(c, second)).status).toBe("released");
  });

  it("is not taken while there is room, and the longest unused goes first", async () => {
    const c = await small(3);
    const [a, b] = [await joined(c), await joined(c)];
    await joinedAgo(c, a, 2 * DAY);
    await joinedAgo(c, b, 3 * DAY);
    expect((await card(c)).slotsLeft).toBe(3);
    await joined(c);
    expect([(await place(c, a)).status, (await place(c, b)).status]).toEqual(["active", "active"]);
    await joined(c);
    expect([(await place(c, a)).status, (await place(c, b)).status]).toEqual(["active", "released"]);
  });

  it("is kept by a step that runs or ran out today, work handed in, a report, and a pause", async () => {
    const c = await small(6);
    const fr = stepOf(c, "first_run");
    const [running, today, done, reported, answered, idle] = await Promise.all(Array.from({ length: 6 }, () => joined(c))) as [Tester, Tester, Tester, Tester, Tester, Tester];
    await claim(env.h, running, fr.id);
    await ranOut((await claim(env.h, today, fr.id)).id, DAY - HOUR);
    expect((await recordAndSubmit(env.h, done, c, fr)).res.status).toBe(201);
    for (const t of [reported, answered]) {
      const k = await claim(env.h, t, fr.id);
      expect((await call(env.h, "POST", `/api/claims/${k.id}/problem`, { user: t, body: { kind: "cannot_open", note: "It stays white." } })).status).toBe(204);
      await ranOut(k.id, 5 * DAY);
    }
    await db().updateTable("app_problem").set({ resolved_at: ago(HOUR) }).where("tester_id", "=", answered.accountId).execute();
    for (const t of [running, today, done, reported, answered, idle]) await joinedAgo(c, t, 9 * DAY);
    expect((await card(c)).slotsLeft).toBe(1);
    expect((await card(c, running)).place).toEqual({ state: "held", keptUntil: null });
    expect((await card(c, done)).place).toEqual({ state: "held", keptUntil: null });
    expect((await card(c, reported)).place).toEqual({ state: "held", keptUntil: null });
    expect(new Date((await card(c, today)).place!.keptUntil!).getTime()).toBeLessThan(Date.now() + HOUR + 60_000);

    // Nobody can do anything in a paused campaign, so the day starts again after it.
    await call(env.h, "POST", `/api/campaigns/${c.id}/pause`, { user: builder, body: {} });
    expect((await card(c)).slotsLeft).toBe(0);
    await call(env.h, "POST", `/api/campaigns/${c.id}/resume`, { user: builder, body: {} });
    expect((await card(c)).slotsLeft).toBe(0);
    expect(errorCode(await join(await makeTester(env.h), c.id))).toBe("campaign_full");
  });

  it("goes to one tester only, however many ask at once", async () => {
    const c = await small(2);
    const [a] = [await joined(c), await joined(c)];
    await joinedAgo(c, a!, 2 * DAY);
    const others = await Promise.all(Array.from({ length: 5 }, () => makeTester(env.h)));
    const res = await Promise.all(others.map((t) => join(t, c.id)));
    expect(res.filter((r) => r.status === 201)).toHaveLength(1);
    expect(res.filter((r) => errorCode(r) === "campaign_full")).toHaveLength(4);
  });

  it("is never both given away and used: a step started at the same moment keeps it", async () => {
    for (let i = 0; i < 8; i++) {
      const c = await small(1);
      const a = await joined(c);
      await joinedAgo(c, a, 2 * DAY);
      const b = await makeTester(env.h);
      const [s, j] = await Promise.all([start(a, stepOf(c, "first_run").id), join(b, c.id)]);
      expect([s.status, j.status].filter((x) => x === 201)).toHaveLength(1);
      if (s.status !== 201) expect(errorCode(s)).toBe("place_lost");
      else expect(errorCode(j)).toBe("campaign_full");
    }
  });
});

describe("a place that matters to nobody", () => {
  it("is never called unused while the campaign is paused or over", async () => {
    const c = await small(2);
    const t = await joined(c);
    await joinedAgo(c, t, 3 * DAY);
    expect((await testers(c))[0]!.place).toBe("idle");
    await call(env.h, "POST", `/api/campaigns/${c.id}/pause`, { user: builder, body: {} });
    expect((await testers(c))[0]!.place).toBe("held");
    expect((await card(c, t)).place).toEqual({ state: "held", keptUntil: null });
    await db().updateTable("campaign").set({ paused_at: null, auto_end: true, closes_at: ago(MIN) }).where("id", "=", c.id).execute();
    await db().deleteFrom("campaign_pause").where("campaign_id", "=", c.id).execute();
    expect((await testers(c))[0]!.place).toBe("held");
    expect((await card(c, t)).place).toEqual({ state: "held", keptUntil: null });
    expect((await call<BuilderCampaignDto>(env.h, "GET", `/api/campaigns/${c.id}`, { user: builder })).body.counts.idle).toBe(0);
    await db().updateTable("campaign").set({ auto_end: false, status: "closing" }).where("id", "=", c.id).execute();
    expect((await testers(c))[0]!.place).toBe("held");
  });

  it("runs its day from the moment a step was closed after too many wrong answers", async () => {
    const list = custom();
    list.custom!.proofs = [{ id: "p1", type: "text", label: "The word on the last page", format: "list", answers: ["Magenta"] }];
    list.custom!.review = "both";
    list.custom!.claimWindowS = 86_400;
    const c = await small(2, { template: "custom", durationDays: 6, steps: [list] });
    const t = await joined(c);
    const k = await claim(env.h, t, c.steps[0]!.id);
    for (let i = 0; i < 5; i++) {
      expect(errorCode(await submitText(t, c, k, `guess ${i}`))).toBe(i < 4 ? "wrong_answer" : "no_tries");
    }
    const row = await db().selectFrom("claim").select(["status", "expires_at", "wrong_answers"]).where("id", "=", k.id).executeTakeFirstOrThrow();
    expect([row.status, row.wrong_answers]).toEqual(["released", 5]);
    expect(row.expires_at.getTime()).toBeLessThanOrEqual(Date.now());
    const until = new Date((await card(c, t)).place!.keptUntil!).getTime();
    expect(Math.abs(until - (Date.now() + DAY))).toBeLessThan(MIN);
  });
});

describe("running steps", () => {
  it("are three at most over all campaigns, and stopping one makes room", async () => {
    const cs = [await small(5), await small(5), await small(5), await small(5)];
    const t = await makeTester(env.h);
    for (const c of cs) await enroll(env.h, t, c.id);
    const ids = cs.map((c) => stepOf(c, "first_run").id);
    const first = await claim(env.h, t, ids[0]!);
    await claim(env.h, t, ids[1]!);
    await claim(env.h, t, ids[2]!);
    expect(errorCode(await start(t, ids[3]!))).toBe("too_many_open");
    expect((await feedStep(t, ids[3]!)).blocked).toBe("too_many_open");
    // The one that runs is still theirs to open again.
    expect((await start(t, ids[0]!)).body.id).toBe(first.id);
    const stopped = await stop(t, first.id);
    expect(stopped.body.status).toBe("released");
    expect((await start(t, ids[3]!)).status).toBe(201);
  });

  it("of a paused campaign do not count", async () => {
    const [a, b, d] = [await small(5), await small(5), await small(5)];
    const t = await makeTester(env.h);
    for (const c of [a, b, d]) await enroll(env.h, t, c.id);
    for (const s of a.steps.slice(0, 2)) await claim(env.h, t, s.id);
    await claim(env.h, t, stepOf(d, "first_run").id);
    expect(errorCode(await start(t, stepOf(b, "first_run").id))).toBe("too_many_open");
    await call(env.h, "POST", `/api/campaigns/${a.id}/pause`, { user: builder, body: {} });
    expect((await start(t, stepOf(b, "first_run").id)).status).toBe(201);
  });

  it("stay three when many are started at once in different campaigns", async () => {
    const cs = await Promise.all(Array.from({ length: 6 }, () => small(3)));
    const t = await makeTester(env.h);
    for (const c of cs) await enroll(env.h, t, c.id);
    const res = await Promise.all(cs.map((c) => start(t, stepOf(c, "first_run").id)));
    expect(res.filter((r) => r.status === 201)).toHaveLength(3);
    expect(res.filter((r) => errorCode(r) === "too_many_open")).toHaveLength(3);
  });

  it("can be started 30 times a minute from one address", async () => {
    const c = await small(3);
    const t = await joined(c);
    const id = stepOf(c, "first_run").id;
    const codes = [];
    for (let i = 0; i < 31; i++) codes.push((await start(t, id)).status);
    expect(codes[0]).toBe(201);
    expect(new Set(codes.slice(1, 30))).toEqual(new Set([200]));
    expect(codes[30]).toBe(429);
  });
});

describe("stopping a step", () => {
  it("frees its money, deletes its files and lets it start again", async () => {
    const c = await small(5);
    const t = await joined(c);
    const fr = stepOf(c, "first_run");
    const free = (await campaignBudget(db(), c.id)).available;
    const k = await claim(env.h, t, fr.id);
    const up = await upload(env.h, t, k.id, fakeWebm(2048), { durationS: 70 });
    const file = path.join(env.uploadDir, up.body.uploadId);
    expect(existsSync(file)).toBe(true);
    expect((await campaignBudget(db(), c.id)).available).toBeLessThan(free);
    expect(errorCode(await stop(await joined(c), k.id))).toBe("not_found");
    expect((await stop(t, k.id)).status).toBe(200);
    expect(existsSync(file)).toBe(false);
    expect((await campaignBudget(db(), c.id)).available).toBe(free);
    expect(errorCode(await stop(t, k.id))).toBe("claim_not_active");
    // Nothing of a stopped step can be handed in, not even late.
    const inv = testerInvoice(t, c.id, k.id, up.body.sha256, BigInt(fr.payoutShannons));
    expect(errorCode(await call(env.h, "POST", `/api/claims/${k.id}/submit`, { user: t, body: { uploadId: up.body.uploadId, evidenceSha256: up.body.sha256, durationS: 70, form: {}, payoutInvoice: inv.invoice } }))).toBe("claim_not_active");
    const step = await feedStep(t, fr.id);
    expect(step).toMatchObject({ activeClaim: null, late: null, blocked: null });
    const again = await start(t, fr.id);
    expect(again.status).toBe(201);
    expect(again.body.id).toBe(k.id);
    expect(again.body.sessionCode).not.toBe(k.sessionCode);
  });

  it("does nothing to a step that is handed in, also at the same moment", async () => {
    const c = await small(9);
    const fr = stepOf(c, "first_run");
    const done = await joined(c);
    const s = await recordAndSubmit(env.h, done, c, fr);
    expect(errorCode(await stop(done, s.claim.id))).toBe("claim_not_active");
    for (let i = 0; i < 5; i++) {
      const t = await joined(c);
      const k = await claim(env.h, t, fr.id);
      const up = await upload(env.h, t, k.id, fakeWebm(2048), { durationS: 70 });
      const inv = testerInvoice(t, c.id, k.id, up.body.sha256, BigInt(fr.payoutShannons));
      const [sub, st] = await Promise.all([call(env.h, "POST", `/api/claims/${k.id}/submit`, { user: t, body: { uploadId: up.body.uploadId, evidenceSha256: up.body.sha256, durationS: 70, form: {}, payoutInvoice: inv.invoice } }), stop(t, k.id)]);
      const row = await db().selectFrom("claim").select("status").where("id", "=", k.id).executeTakeFirstOrThrow();
      if (sub.status === 201) expect([st.status, row.status]).toEqual([409, "submitted"]);
      else expect([st.status, row.status]).toEqual([200, "released"]);
    }
  });
});

describe("starting again and again", () => {
  it("waits a day after three tries, and says until when", async () => {
    const c = await small(5);
    const t = await joined(c);
    const fr = stepOf(c, "first_run");
    let last = await claim(env.h, t, fr.id);
    for (let i = 0; i < 2; i++) {
      await ranOut(last.id, 60_000);
      expect(await feedStep(t, fr.id)).toMatchObject({ blocked: null, startsLeft: 2 - i });
      last = await claim(env.h, t, fr.id);
    }
    await ranOut(last.id, HOUR);
    const no = await start(t, fr.id);
    expect(errorCode(no)).toBe("try_later");
    const at = (no.body as unknown as { error: { details: { at: string } } }).error.details.at;
    expect(Math.abs(new Date(at).getTime() - (Date.now() + 23 * HOUR))).toBeLessThan(60_000);
    expect(await feedStep(t, fr.id)).toMatchObject({ blocked: "try_later", availableAt: at });
    // Other steps are not held back.
    expect((await feedStep(t, stepOf(c, "think_aloud").id)).blocked).toBeNull();
    // A day later it is three new tries.
    await ranOut(last.id, DAY + 60_000);
    expect((await feedStep(t, fr.id)).blocked).toBeNull();
    const fresh = await claim(env.h, t, fr.id);
    expect(await db().selectFrom("claim").select("starts").where("id", "=", fresh.id).executeTakeFirstOrThrow()).toEqual({ starts: 1 });
  });

  it("does not count tries before the builder said the app works again", async () => {
    const c = await small(5);
    const t = await joined(c);
    const fr = stepOf(c, "first_run");
    let k = await claim(env.h, t, fr.id);
    for (let i = 0; i < 2; i++) {
      await stop(t, k.id);
      k = await claim(env.h, t, fr.id);
    }
    await call(env.h, "POST", `/api/claims/${k.id}/problem`, { user: t, body: { kind: "error", note: "It crashes on start." } });
    await stop(t, k.id);
    expect(errorCode(await start(t, fr.id))).toBe("try_later");
    await call(env.h, "POST", `/api/campaigns/${c.id}/problems/resolve`, { user: builder, body: { note: "Fixed." } });
    expect((await feedStep(t, fr.id)).blocked).toBeNull();
    expect((await start(t, fr.id)).status).toBe(201);
  });

  it("is not got around by another number of the same step, while another day is another step", async () => {
    const c = await small(3, { template: "custom", durationDays: 6, steps: [custom({ title: "Twice", maxPerTester: 2 }), custom({ title: "Each day", maxPerTester: 5, custom: { ...custom().custom!, daily: true } })] });
    const [twice, daily] = c.steps as [BuilderCampaignDto["steps"][number], BuilderCampaignDto["steps"][number]];
    const t = await joined(c);
    for (const key of ["n1", "n1", "n2"]) {
      const k = await start(t, twice.id, key);
      expect(k.body.occurrenceKey).toBe(key);
      await stop(t, k.body.id);
    }
    expect(errorCode(await start(t, twice.id, "n1"))).toBe("try_later");
    expect(errorCode(await start(t, twice.id, "n2"))).toBe("try_later");
    for (let i = 0; i < 3; i++) await stop(t, (await claim(env.h, t, daily.id)).id);
    expect(errorCode(await start(t, daily.id))).toBe("try_later");
    // Tomorrow is another step, so nobody waits longer than until then.
    const wait = await feedStep(t, daily.id);
    expect(wait.blocked).toBe("try_later");
    expect(new Date(wait.availableAt!).getTime() - Date.now()).toBeLessThanOrEqual(DAY);
    // Their first day was yesterday: day two has its own tries.
    await db().updateTable("claim").set({ created_at: ago(DAY + HOUR) }).where("step_def_id", "=", daily.id).execute();
    expect((await start(t, daily.id)).body.occurrenceKey).toBe("d2");
  });

  it("ends when enough of the tries are a day old, not all of them", async () => {
    const c = await small(3, { template: "custom", durationDays: 6, steps: [custom({ title: "Three times", maxPerTester: 3 })] });
    const id = c.steps[0]!.id;
    const t = await joined(c);
    const ids: string[] = [];
    for (const key of ["n1", "n2", "n3"]) {
      ids.push((await start(t, id, key)).body.id);
      await stop(t, ids.at(-1)!);
    }
    for (const [i, h] of [20, 10, 1].entries()) await ranOut(ids[i]!, h * HOUR);
    const wait = await feedStep(t, id);
    expect([wait.blocked, wait.startsLeft]).toEqual(["try_later", 0]);
    expect(Math.abs(new Date(wait.availableAt!).getTime() - (Date.now() + 4 * HOUR))).toBeLessThan(MIN);
    await ranOut(ids[0]!, DAY + MIN);
    expect(await feedStep(t, id)).toMatchObject({ blocked: null, startsLeft: 1 });
    expect((await start(t, id)).status).toBe(201);
  });

  it("is over after the last day of a step done once a day", async () => {
    const c = await small(3, { template: "custom", durationDays: 6, steps: [custom({ title: "Each day", maxPerTester: 2, custom: { ...custom().custom!, daily: true } })] });
    const id = c.steps[0]!.id;
    const t = await joined(c);
    await stop(t, (await claim(env.h, t, id)).id);
    await db().updateTable("claim").set({ created_at: ago(DAY + HOUR), expires_at: ago(DAY) }).where("step_def_id", "=", id).execute();
    for (let i = 0; i < 3; i++) await stop(t, (await claim(env.h, t, id)).id);
    const no = await start(t, id);
    expect(errorCode(no)).toBe("ended");
    expect(no.raw).toContain("today was its last day");
    expect(await feedStep(t, id)).toMatchObject({ blocked: "ended", availableAt: null });
  });

  it("is a wait of seconds on the demo clock", async () => {
    const c = await liveCampaign(env.h, builder, { testers: 3, demoClock: true });
    const t = await joined(c);
    const fr = stepOf(c, "first_run");
    for (let i = 0; i < 3; i++) await stop(t, (await claim(env.h, t, fr.id)).id);
    expect(errorCode(await start(t, fr.id))).toBe("try_later");
    await db().updateTable("claim").set({ expires_at: ago(25_000) }).where("step_def_id", "=", fr.id).execute();
    expect((await start(t, fr.id)).status).toBe(201);
  });
});

describe("one browser", () => {
  const cookieOf = (r: { headers: Record<string, unknown> }) => String([r.headers["set-cookie"]].flat().find((c) => String(c).startsWith("proba_device=")) ?? "");
  const browser = () => ({ cookie: `proba_device=${randomBytes(16).toString("base64url")}` });

  it("gets a cookie no script can read, once", async () => {
    const t = await env.h.login("tester");
    const first = await call(env.h, "GET", "/api/me", { user: t });
    const set = cookieOf(first);
    expect(set).toMatch(/^proba_device=[A-Za-z0-9_-]{22}; Max-Age=34560000; Path=\/; HttpOnly; SameSite=Strict/);
    const again = await call(env.h, "GET", "/api/me", { user: t, headers: { cookie: set.split(";")[0]! } });
    expect(cookieOf(again)).toBe("");
    expect(cookieOf(await call(env.h, "GET", "/api/me", { user: t, headers: { cookie: "proba_device=made-up" } }))).not.toBe("");
    const rows = await db().selectFrom("account_device").select("device_hash").where("account_id", "=", t.accountId).execute();
    expect(rows).toHaveLength(2);
    // The value itself is not stored.
    expect(rows.map((r) => r.device_hash)).not.toContain(set.split(";")[0]!.split("=")[1]);
  });

  it("brings three accounts to a testnet campaign, and any number to different ones", async () => {
    const c = await small(9);
    const headers = browser();
    const people = await Promise.all(Array.from({ length: 4 }, () => makeTester(env.h)));
    for (const t of people.slice(0, 3)) expect((await join(t, c.id, headers)).status).toBe(201);
    const no = await join(people[3]!, c.id, headers);
    expect(errorCode(no)).toBe("browser_limit");
    expect((await join(people[3]!, (await small(3)).id, headers)).status).toBe(201);
    // Joining again changes nothing, and a place that moved on makes room.
    expect((await join(people[0]!, c.id, headers)).status).toBe(200);
    await db().updateTable("enrollment").set({ status: "released", released_at: new Date() }).where("campaign_id", "=", c.id).where("tester_id", "=", people[0]!.accountId).execute();
    expect((await join(people[3]!, c.id, headers)).status).toBe(201);
    const seen = await testers(c);
    expect(seen.find((t) => t.testerId === people[1]!.accountId)?.flags.sameBrowser).toBe(3);
  });
});

describe("one browser on mainnet rules", () => {
  it("brings one account", async () => {
    const strict = await setup({ env: { PROBA_POLICY: "mainnet" } });
    try {
      const b = await strict.h.login("builder");
      const c = await liveCampaign(strict.h, b, { testers: 5 });
      const headers = { cookie: `proba_device=${randomBytes(16).toString("base64url")}` };
      const [x, y] = [await strict.h.login("tester"), await strict.h.login("tester")];
      expect((await call(strict.h, "POST", `/api/campaigns/${c.id}/enroll`, { user: x, headers })).status).toBe(201);
      const no = await call(strict.h, "POST", `/api/campaigns/${c.id}/enroll`, { user: y, headers });
      expect(errorCode(no)).toBe("browser_limit");
      expect(no.raw).toContain("Each person tests it once.");
      // Clearing the cookie does not help an account that was used there, and a browser of one's own is fine.
      expect(errorCode(await call(strict.h, "POST", `/api/campaigns/${c.id}/enroll`, { user: y }))).toBe("browser_limit");
      expect((await call(strict.h, "POST", `/api/campaigns/${c.id}/enroll`, { user: await strict.h.login("tester") })).status).toBe(201);
    } finally {
      await strict.close();
    }
  });
});

describe("a blocked tester", () => {
  it("starts nothing new with this builder, but finishes, is decided and paid", async () => {
    const [c, other] = [await small(5), await small(5)];
    const t = await joined(c);
    const [fr, think] = [stepOf(c, "first_run"), stepOf(c, "think_aloud")];
    const handed = await recordAndSubmit(env.h, t, c, fr);
    const running = await claim(env.h, t, think.id);
    expect((await block(c, t, { note: "Same recording as somebody else" })).status).toBe(204);

    const up = await upload(env.h, t, running.id, fakeWebm(2048), { durationS: 400 });
    const inv = testerInvoice(t, c.id, running.id, up.body.sha256, BigInt(think.payoutShannons));
    expect((await call(env.h, "POST", `/api/claims/${running.id}/submit`, { user: t, body: { uploadId: up.body.uploadId, evidenceSha256: up.body.sha256, durationS: 400, form: {}, payoutInvoice: inv.invoice } })).status).toBe(201);
    const yes = await call<SubmissionDetailDto>(env.h, "POST", `/api/submissions/${handed.res.body.id}/approve`, { user: builder });
    expect(yes.body.status).toBe("approved");
    await env.h.payouts.settle(10_000);
    expect((await db().selectFrom("payout").select("status").where("submission_id", "=", handed.res.body.id).executeTakeFirstOrThrow()).status).toBe("paid");

    for (const s of (await feed(t)).campaigns.find((x) => x.campaign.id === c.id)!.steps) expect(["blocked", "done"]).toContain(s.blocked);
    expect(errorCode(await join(t, other.id))).toBe("blocked");
    expect((await card(other, t)).place).toEqual({ state: "blocked", keptUntil: null });
    // Not a word about why.
    expect((await join(t, other.id)).raw).not.toContain("Same recording");
    // Somebody else's campaign is open to them.
    const b2 = await env.h.login("builder");
    expect((await join(t, (await liveCampaign(env.h, b2)).id)).status).toBe(201);

    expect((await testers(c))[0]).toMatchObject({ testerId: t.accountId, blocked: { note: "Same recording as somebody else" }, place: "held", approved: 1, inReview: 1 });
    expect((await unblock(c, t)).status).toBe(204);
    expect((await join(t, other.id)).status).toBe(201);
    expect((await testers(c))[0]!.blocked).toBeNull();
  });

  it("gives an unused place back at once, and cannot come back as somebody else in the same browser", async () => {
    const c = await small(1);
    const t = await makeTester(env.h);
    const headers = { cookie: `proba_device=${randomBytes(16).toString("base64url")}` };
    await enroll(env.h, t, c.id, headers);
    expect((await card(c)).slotsLeft).toBe(0);
    await block(c, t);
    expect((await card(c)).slotsLeft).toBe(1);
    expect(errorCode(await start(t, stepOf(c, "first_run").id))).toBe("blocked");
    expect(errorCode(await join(await makeTester(env.h), c.id, headers))).toBe("blocked");
    expect((await join(await makeTester(env.h), c.id)).status).toBe(201);
    expect((await place(c, t)).status).toBe("released");
  });

  it("starts nothing through another account that is already in, and neither is told to join again", async () => {
    const [c, full] = [await small(3), await small(2)];
    const headers = { cookie: `proba_device=${randomBytes(16).toString("base64url")}` };
    const [t, other] = [await makeTester(env.h), await makeTester(env.h)];
    for (const x of [t, other]) for (const y of [c, full]) await enroll(env.h, x, y.id, headers);
    await block(c, t);
    const fr = stepOf(c, "first_run");
    expect(errorCode(await start(other, fr.id))).toBe("blocked");
    expect((await feedStep(other, fr.id)).blocked).toBe("blocked");
    // The other account can start nothing either, so both places are free at once.
    expect((await card(full)).slotsLeft).toBe(2);
    for (let i = 0; i < 2; i++) await joined(full);
    expect([(await place(full, t)).status, (await place(full, other)).status]).toEqual(["released", "released"]);
    expect([(await feed(t)).lost, (await feed(other)).lost]).toEqual([[], []]);
    // Only the one the builder blocked is shown as blocked.
    expect((await testers(c)).filter((x) => x.blocked).map((x) => x.testerId)).toEqual([t.accountId]);
  });

  it("holds a place only while something of theirs is open", async () => {
    const c = await small(1, { template: "custom", durationDays: 6, steps: [custom(), custom({ title: "Each day", maxPerTester: 2, custom: { ...custom().custom!, daily: true } })] });
    const [once, daily] = c.steps as [BuilderCampaignDto["steps"][number], BuilderCampaignDto["steps"][number]];
    const t = await joined(c);
    const free = async () => (await card(c)).slotsLeft;
    const k = await claim(env.h, t, once.id);
    const s = (await submitText(t, c, k, "I saw a blue page.")).body;
    await block(c, t);
    expect(await free()).toBe(0);
    expect((await call(env.h, "POST", `/api/submissions/${s.id}/reject`, { user: builder, body: { reason: "step_not_completed" } })).status).toBe(200);
    // The place waits for an appeal as long as the money does.
    expect(await free()).toBe(0);
    await db().updateTable("submission").set({ appeal_until: ago(MIN) }).where("id", "=", s.id).execute();
    expect(await free()).toBe(1);
    // A daily step they began goes on to its last day.
    const d = await db().insertInto("claim").values({ enrollment_id: (await place(c, t)).id, step_def_id: daily.id, occurrence_key: "d1", reserved_shannons: 0n, session_code: "ABCDEF", status: "expired", expires_at: ago(30 * HOUR), started_at: ago(32 * HOUR), created_at: ago(32 * HOUR), starts: 1 }).returning("id").executeTakeFirstOrThrow();
    expect(await free()).toBe(0);
    await db().updateTable("claim").set({ created_at: ago(49 * HOUR), expires_at: ago(47 * HOUR) }).where("id", "=", d.id).execute();
    expect(await free()).toBe(1);
    // A step whose time just ran out can still be handed in late.
    await db().updateTable("claim").set({ expires_at: ago(HOUR) }).where("id", "=", d.id).execute();
    expect(await free()).toBe(0);
    expect((await join(await makeTester(env.h), c.id)).status).toBe(409);
  });

  it("goes on to the last day of a step done once a day", async () => {
    const c = await small(3, { template: "custom", durationDays: 6, steps: [custom(), custom({ title: "Each day", maxPerTester: 5, custom: { ...custom().custom!, daily: true } })] });
    const daily = c.steps.find((s) => s.daily)!;
    const once = c.steps.find((s) => !s.daily)!;
    const t = await joined(c);
    const k = await claim(env.h, t, daily.id);
    await db().updateTable("claim").set({ created_at: ago(DAY + HOUR), expires_at: ago(DAY) }).where("id", "=", k.id).execute();
    await runClaimExpiry(env.h.ctx, new Date());
    await block(c, t);
    expect((await feedStep(t, once.id)).blocked).toBe("blocked");
    expect((await feedStep(t, daily.id)).blocked).toBeNull();
    expect((await start(t, daily.id)).body.occurrenceKey).toBe("d2");
  });

  it("can only be somebody of this builder's own campaign", async () => {
    const c = await small(3);
    const t = await joined(c);
    const stranger = await makeTester(env.h);
    const b2 = await env.h.login("builder");
    expect((await block(c, stranger)).status).toBe(404);
    expect((await block(c, t, {}, b2)).status).toBe(403);
    expect((await block(c, t, {}, t)).status).toBe(403);
    expect((await call(env.h, "POST", `/api/campaigns/${c.id}/testers/nobody/block`, { user: builder, body: {} })).status).toBe(404);
    expect((await call(env.h, "GET", `/api/campaigns/${c.id}/testers`, { user: b2 })).status).toBe(403);
    expect((await call(env.h, "GET", `/api/campaigns/${c.id}/testers`, { user: t })).status).toBe(403);
    expect((await block(c, t, { note: "x".repeat(301) })).status).toBe(400);
  });
});

describe("what a builder sees about testers", () => {
  it("counts their steps, their record elsewhere, and what looks odd", async () => {
    const [c, earlier] = [await small(9), await small(9)];
    const net = { "x-forwarded-for": "203.0.113.7" };
    const [a, b, d] = [await makeTester(env.h, "Amina", { country: "KE" }), await makeTester(env.h), await makeTester(env.h)];
    await enroll(env.h, a, c.id, net);
    await enroll(env.h, b, c.id, net);
    await enroll(env.h, d, c.id);
    await enroll(env.h, a, earlier.id);
    const good = await recordAndSubmit(env.h, a, earlier, stepOf(earlier, "first_run"));
    const bad = await recordAndSubmit(env.h, a, earlier, stepOf(earlier, "think_aloud"), { durationS: 400 });
    await call(env.h, "POST", `/api/submissions/${good.res.body.id}/approve`, { user: builder });
    expect((await call(env.h, "POST", `/api/submissions/${bad.res.body.id}/reject`, { user: builder, body: { reason: "step_not_completed" } })).status).toBe(200);
    await recordAndSubmit(env.h, a, c, stepOf(c, "first_run"));

    const list = await testers(c);
    expect(list).toHaveLength(3);
    const amina = list.find((t) => t.testerId === a.accountId)!;
    expect(list[0]!.testerId).toBe(a.accountId);
    expect(amina).toMatchObject({ displayName: "Amina", country: "KE", place: "held", submitted: 1, inReview: 1, approved: 0, flags: { sameBrowser: 0, sameNetwork: 1, ownBrowser: false }, record: { approved: 1, rejected: 1, campaigns: 1 }, blocked: null });
    expect(amina.tester).toMatch(/^Tester [0-9a-f]{4}/);
    expect(list.find((t) => t.testerId === d.accountId)!.flags.sameNetwork).toBe(0);
    // Addresses stay on the server.
    expect(JSON.stringify(list)).not.toContain("203.0.113");
    expect((await call<TrackRecordDto>(env.h, "GET", "/api/me/record", { user: a })).body).toMatchObject({ approved: 1, rejected: 1, campaigns: 1 });
  });

  it("leaves steps approved in one's own browser out of the record, and says so on the report", async () => {
    const c = await small(5);
    const headers = { cookie: `proba_device=${randomBytes(16).toString("base64url")}` };
    const me = await env.h.login("builder");
    const mine = await liveCampaign(env.h, me, { testers: 5 });
    await db().insertInto("account_device").values({ account_id: me.accountId, device_hash: (await import("../src/services/auth.js")).hashToken(headers.cookie.split("=")[1]!) }).execute();
    const alt = await makeTester(env.h);
    await enroll(env.h, alt, mine.id, headers);
    const s = await recordAndSubmit(env.h, alt, mine, stepOf(mine, "first_run"));
    await call(env.h, "POST", `/api/submissions/${s.res.body.id}/approve`, { user: me });
    const [seen] = await testers(mine, me);
    expect(seen).toMatchObject({ approved: 1, flags: { ownBrowser: true }, record: { approved: 0, rejected: 0, campaigns: 0 } });
    expect((await call<ReportDto>(env.h, "GET", `/api/campaigns/${mine.id}/report`)).body.metrics.ownBrowserTesters).toBe(1);
    expect((await call<ReportDto>(env.h, "GET", `/api/campaigns/${c.id}/report`)).body.metrics.ownBrowserTesters).toBe(0);
  });

  it("knows one connection by its address", () => {
    expect(networkKey("203.0.113.7")).toBe("203.0.113.7");
    expect(networkKey("::ffff:203.0.113.7")).toBe("203.0.113.7");
    expect(networkKey("2001:db8:1:2:a:b:c:d")).toBe("2001:db8:1:2");
    expect(networkKey("2001:0db8:0001:0002::1")).toBe("2001:db8:1:2");
    expect(networkKey("2001:db8::1")).toBe("2001:db8:0:0");
    expect(networkKey("fe80::1%en0")).toBe("fe80:0:0:0");
    expect([networkKey(null), networkKey(""), networkKey("unknown")]).toEqual([null, null, null]);
  });
});

describe("what is kept", () => {
  it("forgets addresses a month after the campaign closed and browsers not seen for 400 days", async () => {
    const [open, over] = [await small(3), await small(3)];
    const t = await joined(open);
    await enroll(env.h, t, over.id);
    await db().updateTable("campaign").set({ status: "closed", closed_at: ago(31 * DAY) }).where("id", "=", over.id).execute();
    await db().insertInto("account_device").values([{ account_id: t.accountId, device_hash: "old", last_seen: ago(401 * DAY) }, { account_id: t.accountId, device_hash: "new", last_seen: ago(399 * DAY) }]).execute();
    await runEvidenceRetention(env.h.ctx, new Date());
    expect((await place(open, t)).ip).not.toBeNull();
    expect((await place(over, t)).ip).toBeNull();
    const left = (await db().selectFrom("account_device").select("device_hash").where("account_id", "=", t.accountId).execute()).map((r) => r.device_hash);
    expect(left).toContain("new");
    expect(left).not.toContain("old");
  });
});

describe("a builder who asks for a record", () => {
  const approve = async (t: Tester, c: BuilderCampaignDto, kind: "first_run" | "think_aloud" = "first_run") => {
    const s = await recordAndSubmit(env.h, t, c, stepOf(c, kind), kind === "think_aloud" ? { durationS: 400 } : {});
    expect((await call(env.h, "POST", `/api/submissions/${s.res.body.id}/approve`, { user: builder })).status).toBe(200);
  };

  it("takes only testers who have it, and tells the others what is missing", async () => {
    const [open, picky] = [await small(9), await small(9, { minApproved: 1, listed: true, tags: ["picky-one"] })];
    const t = await makeTester(env.h);
    expect(picky.minApproved).toBe(1);
    expect(await card(picky)).toMatchObject({ minApproved: 1, viewerApproved: null });
    expect(await card(picky, t)).toMatchObject({ viewerApproved: 0, enrolled: false });
    expect((await card(open, t)).viewerApproved).toBeNull();
    const no = await join(t, picky.id);
    expect([no.status, errorCode(no)]).toEqual([409, "too_few_approved"]);
    expect(no.raw).toContain("asks for an approved step on Proba, and you have none yet");
    const list = async (q: string) => (await call<MarketDto>(env.h, "GET", `/api/market?tag=picky-one${q}`, { user: t })).body;
    expect((await list("")).campaigns).toEqual([expect.objectContaining({ id: picky.id, minApproved: 1, fits: false })]);
    expect((await list("&for=me")).total).toBe(0);

    await enroll(env.h, t, open.id);
    await approve(t, open);
    expect((await card(picky, t)).viewerApproved).toBe(1);
    expect((await list("&for=me")).campaigns).toEqual([expect.objectContaining({ id: picky.id, fits: true })]);
    expect((await join(t, picky.id)).status).toBe(201);
  });

  it("can change it while the campaign is live, and whoever joined before stays", async () => {
    const c = await small(9);
    const t = await joined(c);
    const change = (body: unknown) => call<BuilderCampaignDto>(env.h, "PATCH", `/api/campaigns/${c.id}`, { user: builder, body });
    expect((await change({ minApproved: 5 })).body.minApproved).toBe(5);
    expect((await join(t, c.id)).status).toBe(200);
    expect(errorCode(await join(await makeTester(env.h), c.id))).toBe("too_few_approved");
    // They lost their place, but not their terms.
    await db().updateTable("enrollment").set({ status: "released", released_at: new Date() }).where("campaign_id", "=", c.id).where("tester_id", "=", t.accountId).execute();
    expect((await join(t, c.id)).status).toBe(201);
    for (const bad of [2, -1, 1.5, "3"]) expect((await change({ minApproved: bad })).status).toBe(400);
    expect((await change({ minApproved: 0 })).body.minApproved).toBe(0);
    expect((await join(await makeTester(env.h), c.id)).status).toBe(201);
    const said = await db().selectFrom("ledger_event").select("data").where("campaign_id", "=", c.id).where("type", "=", "campaign.listing").orderBy("seq").execute();
    expect(said.map((l) => (l.data as { minApproved: number }).minApproved)).toEqual([5, 0]);
  });

  it("changes it without touching a locked budget", async () => {
    const draft = await createDraft(env.h, builder);
    await fund(env.h, draft.id);
    const r = await call<BuilderCampaignDto>(env.h, "PATCH", `/api/campaigns/${draft.id}`, { user: builder, body: { minApproved: 3 } });
    expect([r.status, r.body.status, r.body.minApproved]).toEqual([200, "funding", 3]);
  });

  it("counts the same practice step once, however often it was done", async () => {
    const t = await makeTester(env.h);
    const rounds = [await small(9), await small(9)];
    for (const c of rounds) {
      await enroll(env.h, t, c.id);
      await approve(t, c);
    }
    await approve(t, rounds[0]!, "think_aloud");
    const record = async () => (await call<TrackRecordDto>(env.h, "GET", "/api/me/record", { user: t })).body;
    expect(await record()).toMatchObject({ approved: 3, campaigns: 2 });
    await db().updateTable("campaign").set({ standing_key: "practice", status: "closed" }).where("id", "=", rounds[0]!.id).execute();
    await db().updateTable("campaign").set({ standing_key: "practice" }).where("id", "=", rounds[1]!.id).execute();
    expect(await record()).toMatchObject({ approved: 2, campaigns: 1 });
  });
});
