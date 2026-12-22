/** "Your app confirms it": the signed message, every way it can go wrong, and who is paid when nobody is watching. */
import { execFile } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  APP_TEST_CODE,
  confirmSnippet,
  customEvidenceSha256,
  type AppConfirmDto,
  type AppKeyDto,
  type AppLinkDto,
  type BuilderCampaignDto,
  type ClaimDto,
  type CreateCampaignBody,
  type ProofConfig,
  type StepInput,
  type SubmissionDetailDto,
  type TaskFeedDetailDto,
} from "@proba/shared";
import { appRoutes } from "../src/http/routes/app.js";
import { finishAllConfirmed, receiveConfirmation } from "../src/services/app-confirm.js";
import { relevant, type ProbaEvent } from "../src/services/events.js";
import { registerNode } from "../src/services/nodes.js";
import { ALL_ROUTES, CKB, call, claim, createDraft, enroll, errorCode, fund, makeTester, setup, testerInvoice, type Res, type TestEnv, type Tester, type User } from "./fixtures.js";

const HOUR = 3600;
let env: TestEnv;
let builder: User;

beforeAll(async () => {
  env = await setup({ routes: [...ALL_ROUTES, appRoutes] });
});
afterAll(async () => env.close());
beforeEach(async () => {
  builder = await env.h.login("builder");
});

type Custom = NonNullable<StepInput["custom"]>;
const says = (event: string, id = "p1"): ProofConfig => ({ id, type: "confirm", label: `The app sees ${event}`, event });
const answer = (id = "p2"): ProofConfig => ({ id, type: "text", label: "What was it like", format: "free" });

function step(proofs: ProofConfig[], custom: Partial<Custom> = {}, patch: Partial<StepInput> = {}): StepInput {
  return {
    kind: "custom",
    title: "Reach the next level",
    instructions: "Play until the level ends.",
    priceUsd: 0.5,
    maxPerTester: 1,
    custom: { doneRule: "The level is finished.", proofs, review: "automatic", claimWindowS: 2 * HOUR, reviewWindowS: 24 * HOUR, device: "any", daily: false, ...custom },
    ...patch,
  };
}
const own = (steps: StepInput[], body: Partial<CreateCampaignBody> = {}): Partial<CreateCampaignBody> => ({ template: "custom", title: "Arcade", appUrl: "https://arcade.example", testers: 5, steps, ...body });
const draftRes = (steps: StepInput[], body: Partial<CreateCampaignBody> = {}) => call<BuilderCampaignDto>(env.h, "POST", "/api/campaigns", { user: builder, body: { demoClock: false, ...own(steps), ...body } });

const keyOf = async (id: string, replace = false) => (await call<AppKeyDto>(env.h, "POST", `/api/campaigns/${id}/app-key`, { user: builder, body: { replace } })).body.key;
const linkOf = async (id: string) => (await call<AppLinkDto>(env.h, "GET", `/api/campaigns/${id}/app-link`, { user: builder })).body;
const publish = (id: string) => call<BuilderCampaignDto>(env.h, "POST", `/api/campaigns/${id}/publish`, { user: builder, body: { policyAttested: true } });

const nowS = () => Math.floor(Date.now() / 1000);
const sign = (key: string, body: string, t = nowS()) => `t=${t},v1=${createHmac("sha256", key).update(`${t}.${body}`).digest("hex")}`;

function send(id: string, key: string, body: Record<string, unknown> | string, headers: Record<string, string> = {}): Promise<Res<AppConfirmDto>> {
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  return call<AppConfirmDto>(env.h, "POST", `/api/app/confirm/${id}`, { payload: raw, headers: { "content-type": "application/json", "proba-signature": sign(key, raw), ...headers } });
}

/** A live campaign whose app has sent its tests. */
async function live(steps: StepInput[], body: Partial<CreateCampaignBody> = {}): Promise<{ c: BuilderCampaignDto; key: string }> {
  const draft = await createDraft(env.h, builder, own(steps, body));
  await fund(env.h, draft.id);
  const key = await keyOf(draft.id);
  for (const { event } of (await linkOf(draft.id)).events) expect((await send(draft.id, key, { code: APP_TEST_CODE, event })).body.status).toBe("test_received");
  const res = await publish(draft.id);
  expect(res.status).toBe(200);
  return { c: res.body, key };
}

async function joined(c: BuilderCampaignDto, opts: { node?: boolean } = {}): Promise<Tester> {
  const t = await makeTester(env.h, undefined, opts);
  await enroll(env.h, t, c.id);
  return t;
}
const submissions = async (t: User) => (await call<{ submissions: SubmissionDetailDto[] }>(env.h, "GET", "/api/me/submissions", { user: t })).body.submissions;
const claimOf = async (t: User, id: string) => (await call<ClaimDto>(env.h, "GET", `/api/claims/${id}`, { user: t })).body;

/** What the tester's wallet does when Proba is next open: sign an invoice for each payout that waits for one. */
async function openWallet(t: Tester): Promise<number> {
  const { requests } = (await call<{ requests: Array<{ payoutId: string; amountShannons: string; description: string }> }>(env.h, "GET", "/api/me/invoice-requests", { user: t })).body;
  for (const r of requests) {
    const inv = testerInvoice(t, "", "", "", BigInt(r.amountShannons), { description: r.description });
    expect((await call(env.h, "POST", `/api/payouts/${r.payoutId}/invoice`, { user: t, body: { invoice: inv.invoice } })).status).toBe(200);
  }
  await env.h.payouts.settle(10_000);
  return requests.length;
}

describe("writing the step", () => {
  it("is something Proba can check alone, once per step and with a name of its own", async () => {
    expect((await draftRes([step([says("level_3")])])).status).toBe(201);
    const two = await draftRes([step([says("level_3"), says("level_4", "p2")])]);
    expect([two.status, errorCode(two)]).toEqual([400, "invalid_step"]);
    const same = await draftRes([step([says("done")]), step([says("done")], {}, { title: "Another" })]);
    expect([same.status, errorCode(same)]).toEqual([400, "invalid_step"]);
    expect((same.body as unknown as { error: { details: { problems: Array<{ field: string }> } } }).error.details.problems[0]!.field).toBe("steps.1.custom.proofs.0.event");
    expect((await draftRes([step([says("Level 3")])])).status).toBe(400);
  });

  it("keeps the policy: the app may not confirm a rating or a review", async () => {
    for (const event of ["left_a_review", "rated-app", "app.review"]) {
      const res = await draftRes([step([says(event)])]);
      expect([event, res.status, errorCode(res)]).toEqual([event, 400, "policy_breach"]);
    }
  });

  it("cannot be published before the app has been heard for every event", async () => {
    const draft = await createDraft(env.h, builder, own([step([says("level_3")]), step([says("paid_minute")], {}, { title: "Buy a minute" })]));
    await fund(env.h, draft.id);
    expect(draft.untestedEvents).toEqual(["level_3", "paid_minute"]);
    let res = await publish(draft.id);
    expect([res.status, errorCode(res)]).toEqual([409, "app_not_tested"]);
    const key = await keyOf(draft.id);
    await send(draft.id, key, { code: APP_TEST_CODE, event: "level_3" });
    res = await publish(draft.id);
    expect(errorCode(res)).toBe("app_not_tested");
    expect(res.raw).toContain("paid_minute");
    expect(res.raw).not.toContain("level_3");
    await send(draft.id, key, { code: APP_TEST_CODE.toLowerCase(), event: "paid_minute" });
    expect((await publish(draft.id)).status).toBe(200);
  });

  it("asks for a new test after a new key while it is a draft, and the old key stops at once", async () => {
    const draft = await createDraft(env.h, builder, own([step([says("level_3")])]));
    const old = await keyOf(draft.id);
    expect(await keyOf(draft.id)).toBe(old);
    await send(draft.id, old, { code: APP_TEST_CODE, event: "level_3" });
    expect((await linkOf(draft.id)).events[0]!.testedAt).not.toBeNull();
    const fresh = await keyOf(draft.id, true);
    expect(fresh).not.toBe(old);
    expect((await linkOf(draft.id)).events[0]!.testedAt).toBeNull();
    const refused = await send(draft.id, old, { code: APP_TEST_CODE, event: "level_3" });
    expect([refused.status, errorCode(refused)]).toEqual([401, "signature_wrong"]);
    expect((await send(draft.id, fresh, { code: APP_TEST_CODE, event: "level_3" })).body.status).toBe("test_received");
  });

  it("shows the key to the campaign's builder only, and never anywhere else", async () => {
    const draft = await createDraft(env.h, builder, own([step([says("level_3")])]));
    const key = await keyOf(draft.id);
    expect(key).toMatch(/^proba_testnet_[0-9a-f]{64}$/);
    for (const who of [await env.h.login("builder"), await env.h.login("operator"), await env.h.login("tester")]) {
      expect((await call(env.h, "POST", `/api/campaigns/${draft.id}/app-key`, { user: who, body: {} })).status).toBe(403);
    }
    expect((await call(env.h, "POST", `/api/campaigns/${draft.id}/app-key`, { body: {} })).status).toBe(401);
    const secret = key.split("_")[2]!;
    for (const url of [`/api/campaigns/${draft.id}`, `/api/campaigns/${draft.id}/app-link`]) expect((await call(env.h, "GET", url, { user: builder })).raw).not.toContain(secret);
    const row = await env.h.db.selectFrom("campaign").select("app_key_sealed").where("id", "=", draft.id).executeTakeFirstOrThrow();
    expect(row.app_key_sealed!.toString("latin1")).not.toContain(secret);
  });
});

describe("a tester who closed Proba", () => {
  it("is paid when they come back, without doing anything else", async () => {
    const { c, key } = await live([step([says("level_3")])]);
    const t = await joined(c);
    const mine = await claim(env.h, t, c.steps[0]!.id);
    expect(mine.confirmation).toBeNull();
    const res = await send(c.id, key, { code: mine.sessionCode, event: "level_3", note: "Finished in 4 minutes" });
    expect([res.status, res.body.status]).toEqual([200, "confirmed"]);

    const [s] = await submissions(t);
    expect(s).toMatchObject({ status: "approved", decidedBy: "automatic", payout: { status: "needs_invoice" } });
    expect(s!.proofs![0]).toMatchObject({ type: "confirm", confirm: { event: "level_3", note: "Finished in 4 minutes" }, checks: [{ ok: true }] });
    expect(await openWallet(t)).toBe(1);
    expect((await submissions(t))[0]!.payout!.status).toBe("paid");
    // The invoice names the evidence, and the evidence is what the app signed.
    const confirmation = (await claimOf(t, mine.id)).confirmation!;
    expect(s!.evidenceSha256).toBe(await customEvidenceSha256(mine.id, [{ id: "p1", type: "confirm", ...confirmation }]));
  });

  it("waits for a wallet when there is none yet, and is handed in once there is", async () => {
    const { c, key } = await live([step([says("level_3")])]);
    const t = await joined(c, { node: false });
    const mine = await claim(env.h, t, c.steps[0]!.id);
    expect((await send(c.id, key, { code: mine.sessionCode, event: "level_3" })).body.status).toBe("confirmed");
    expect(await submissions(t)).toEqual([]);
    expect((await claimOf(t, mine.id)).confirmation?.event).toBe("level_3");
    await finishAllConfirmed(env.h.ctx, new Date());
    expect(await submissions(t)).toEqual([]);
    await registerNode(env.h.db, t.accountId, t.pubkey, `ckt1${"p".repeat(46)}`, "testnet");
    expect(await finishAllConfirmed(env.h.ctx, new Date())).toBe(1);
    expect((await submissions(t))[0]).toMatchObject({ status: "approved" });
    expect(await finishAllConfirmed(env.h.ctx, new Date())).toBe(0);
  });

  it("goes to the builder when the step says so, with what the app wrote", async () => {
    const { c, key } = await live([step([says("level_3")], { review: "builder" })]);
    const t = await joined(c);
    const mine = await claim(env.h, t, c.steps[0]!.id);
    await send(c.id, key, { code: mine.sessionCode, event: "level_3", note: "Seed 4711" });
    const [s] = await submissions(t);
    expect(s).toMatchObject({ status: "pending_review", payout: null });
    const queue = (await call<{ submissions: SubmissionDetailDto[] }>(env.h, "GET", `/api/campaigns/${c.id}/review-queue`, { user: builder })).body.submissions;
    expect(queue[0]!.proofs![0]!.confirm).toMatchObject({ event: "level_3", note: "Seed 4711" });
    expect((await call(env.h, "POST", `/api/submissions/${s!.id}/approve`, { user: builder })).status).toBe(200);
    expect(await openWallet(t)).toBe(1);
  });
});

describe("messages that repeat, or come early, late or with another step's code", () => {
  it("pays once however often the app says it, also at the same moment", async () => {
    const { c, key } = await live([step([says("level_3")])]);
    const t = await joined(c);
    const mine = await claim(env.h, t, c.steps[0]!.id);
    const all = await Promise.all(Array.from({ length: 6 }, () => send(c.id, key, { code: mine.sessionCode, event: "level_3" })));
    expect(all.map((r) => r.status)).toEqual([200, 200, 200, 200, 200, 200]);
    expect(all.filter((r) => r.body.status === "confirmed")).toHaveLength(1);
    expect((await send(c.id, key, { code: mine.sessionCode.toLowerCase(), event: "LEVEL_3" })).body.status).toBe("already_confirmed");
    expect(await submissions(t)).toHaveLength(1);
    expect(await openWallet(t)).toBe(1);
    expect(await env.h.db.selectFrom("payout").select("id").where("payee_account_id", "=", t.accountId).execute()).toHaveLength(1);
  });

  it("finds the running step from the code of another one", async () => {
    const { c, key } = await live([step([answer("p1")], { review: "builder" }), step([says("level_3")], {}, { title: "Level 3" })]);
    const t = await joined(c);
    const first = await claim(env.h, t, c.steps[0]!.id);
    const second = await claim(env.h, t, c.steps[1]!.id);
    expect((await send(c.id, key, { code: first.sessionCode, event: "level_3" })).body.status).toBe("confirmed");
    expect((await submissions(t))[0]).toMatchObject({ stepId: c.steps[1]!.id, status: "approved" });
    // The same news with the step's own code is not a second time.
    expect((await send(c.id, key, { code: second.sessionCode, event: "level_3" })).body.status).toBe("already_confirmed");
    expect(await submissions(t)).toHaveLength(1);
  });

  it("keeps what the tester did before starting the step", async () => {
    const { c, key } = await live([step([answer("p1")], { review: "builder" }), step([says("level_3")], {}, { title: "Level 3" })]);
    const t = await joined(c);
    const first = await claim(env.h, t, c.steps[0]!.id);
    expect((await send(c.id, key, { code: first.sessionCode, event: "level_3" })).body.status).toBe("early");
    expect((await send(c.id, key, { code: first.sessionCode, event: "level_3" })).body.status).toBe("already_confirmed");
    expect(await submissions(t)).toEqual([]);
    const started = await claim(env.h, t, c.steps[1]!.id);
    expect(started.status).toBe("submitted");
    expect((await submissions(t))[0]).toMatchObject({ stepId: c.steps[1]!.id, status: "approved" });
  });

  it("keeps what arrived after the time ran out, for when they start again", async () => {
    const { c, key } = await live([step([says("level_3")])]);
    const t = await joined(c);
    const mine = await claim(env.h, t, c.steps[0]!.id);
    await env.h.db.updateTable("claim").set({ expires_at: new Date(Date.now() - 1000) }).where("id", "=", mine.id).execute();
    expect((await send(c.id, key, { code: mine.sessionCode, event: "level_3" })).body.status).toBe("late");
    expect(await submissions(t)).toEqual([]);
    const again = await claim(env.h, t, c.steps[0]!.id);
    expect([again.id, again.status]).toEqual([mine.id, "submitted"]);
    expect((await submissions(t))[0]).toMatchObject({ status: "approved" });
  });

  it("counts each day of a daily step by its own code", async () => {
    const { c, key } = await live([step([answer("p1")], { review: "builder" }), step([says("played")], { daily: true }, { title: "Play every day", maxPerTester: 2 })], { durationDays: 3 });
    const t = await joined(c);
    const other = await claim(env.h, t, c.steps[0]!.id);
    const early = await send(c.id, key, { code: other.sessionCode, event: "played" });
    expect([early.status, errorCode(early)]).toEqual([409, "not_started"]);
    const one = await claim(env.h, t, c.steps[1]!.id);
    expect((await send(c.id, key, { code: one.sessionCode, event: "played" })).body.status).toBe("confirmed");
    await env.h.db.updateTable("claim").set({ created_at: new Date(Date.now() - 25 * HOUR * 1000) }).where("id", "=", one.id).execute();
    const two = await claim(env.h, t, c.steps[1]!.id);
    expect(two.occurrenceKey).toBe("d2");
    expect((await send(c.id, key, { code: one.sessionCode, event: "played" })).body.status).toBe("already_confirmed");
    expect(await submissions(t)).toHaveLength(1);
    expect((await send(c.id, key, { code: two.sessionCode, event: "played" })).body.status).toBe("confirmed");
    expect(await submissions(t)).toHaveLength(2);
    // The time for the step ran out but the day goes on: kept, and counted when the tester starts it again.
    const v = await joined(c);
    const slow = await claim(env.h, v, c.steps[1]!.id);
    await env.h.db.updateTable("claim").set({ expires_at: new Date(Date.now() - 1000) }).where("id", "=", slow.id).execute();
    expect((await send(c.id, key, { code: slow.sessionCode, event: "played" })).body.status).toBe("late");
    expect((await claim(env.h, v, c.steps[1]!.id)).id).toBe(slow.id);
    expect(await submissions(v)).toHaveLength(1);
    // A day nobody confirmed in time is lost, and the app is told so instead of "late".
    const u = await joined(c);
    const missed = await claim(env.h, u, c.steps[1]!.id);
    await env.h.db.updateTable("claim").set({ created_at: new Date(Date.now() - 25 * HOUR * 1000), expires_at: new Date(Date.now() - HOUR * 1000) }).where("id", "=", missed.id).execute();
    const over = await send(c.id, key, { code: missed.sessionCode, event: "played" });
    expect([over.status, errorCode(over)]).toEqual([409, "day_over"]);
  });

  it("a confirmation and the start of a step at the same moment never lose each other", async () => {
    const { c, key } = await live([step([answer("p1")], { review: "builder" }), step([says("level_3")], {}, { title: "Level 3" })], { testers: 5 });
    for (let i = 0; i < 5; i++) {
      const t = await joined(c);
      const first = await claim(env.h, t, c.steps[0]!.id);
      const [res] = await Promise.all([send(c.id, key, { code: first.sessionCode, event: "level_3" }), claim(env.h, t, c.steps[1]!.id)]);
      expect(res.status).toBe(200);
      expect((await submissions(t)).filter((s) => s.stepId === c.steps[1]!.id)).toHaveLength(1);
    }
  });
});

describe("together with another proof", () => {
  it("waits for the tester's part, and the tester's part waits for the app", async () => {
    const { c, key } = await live([step([says("level_3"), answer()], { review: "both" })]);
    const t = await joined(c);
    const mine = await claim(env.h, t, c.steps[0]!.id);
    const s = c.steps[0]!;
    const hand = async (parts: Parameters<typeof customEvidenceSha256>[1]) => {
      const sha = await customEvidenceSha256(mine.id, parts);
      const inv = testerInvoice(t, c.id, mine.id, sha, BigInt(s.payoutShannons));
      return call<SubmissionDetailDto>(env.h, "POST", `/api/claims/${mine.id}/submit`, { user: t, body: { proofs: [{ id: "p1" }, { id: "p2", text: "Hard but fair" }], evidenceSha256: sha, form: {}, payoutInvoice: inv.invoice } });
    };
    const text = { id: "p2", type: "text" as const, value: "Hard but fair" };
    const before = await hand([text]);
    expect([before.status, errorCode(before)]).toEqual([400, "not_confirmed"]);

    expect((await send(c.id, key, { code: mine.sessionCode, event: "level_3" })).body.status).toBe("confirmed");
    expect(await submissions(t)).toEqual([]);
    const feed = (await call<TaskFeedDetailDto>(env.h, "GET", "/api/me/tasks", { user: t })).body;
    const confirmation = feed.campaigns[0]!.steps[0]!.activeClaim!.confirmation!;
    expect(confirmation.event).toBe("level_3");
    expect(errorCode(await hand([{ id: "p1", type: "confirm", ...confirmation, signature: "0".repeat(64) }, text]))).toBe("hash_mismatch");
    const done = await hand([{ id: "p1", type: "confirm", ...confirmation }, text]);
    expect(done.status).toBe(201);
    expect(done.body).toMatchObject({ status: "pending_review", proofs: [{ type: "confirm" }, { type: "text" }] });
  });
});

describe("messages that do not count", () => {
  it("says exactly what is wrong with a signature", async () => {
    const { c, key } = await live([step([says("level_3")])]);
    const t = await joined(c);
    const { sessionCode } = await claim(env.h, t, c.steps[0]!.id);
    const raw = JSON.stringify({ code: sessionCode, event: "level_3" });
    const cases: Array<[string, Record<string, string>, string]> = [
      ["signature_missing", { "proba-signature": "" }, raw],
      ["signature_unreadable", { "proba-signature": "sha256=abc" }, raw],
      ["signature_unreadable", { "proba-signature": `t=${Date.now()},v1=${"a".repeat(64)}` }, raw],
      ["signature_wrong", { "proba-signature": sign("another key", raw) }, raw],
      ["signature_wrong", { "proba-signature": sign(key, raw) }, raw.replace("level_3", "level_4")],
      ["signature_wrong", { "proba-signature": sign(key, raw).replace(/^t=\d+/, `t=${nowS() + 1}`) }, raw],
      ["signature_old", { "proba-signature": sign(key, raw, nowS() - 305) }, raw],
      ["signature_old", { "proba-signature": sign(key, raw, nowS() + 305) }, raw],
    ];
    for (const [code, headers, body] of cases) {
      const res = await send(c.id, key, body, headers);
      expect([code, res.status, errorCode(res)]).toEqual([code, 401, code]);
    }
    expect(await submissions(t)).toEqual([]);
    // Within five minutes either way is fine, and so is a body sent without a type.
    expect((await send(c.id, key, raw, { "proba-signature": sign(key, raw, nowS() - 290), "content-type": "text/plain" })).body.status).toBe("confirmed");
  });

  it("refuses codes and events it does not know, other campaigns and unreadable bodies", async () => {
    const { c, key } = await live([step([says("level_3")])]);
    const other = await live([step([says("level_3")])]);
    const t = await joined(c);
    const { sessionCode } = await claim(env.h, t, c.steps[0]!.id);
    const expectCode = async (res: Promise<Res<unknown>>, status: number, code: string) => {
      const r = await res;
      expect([r.status, errorCode(r)]).toEqual([status, code]);
      return r.raw;
    };
    await expectCode(send(c.id, key, { code: "ZZZZZZ", event: "level_3" }), 404, "unknown_code");
    await expectCode(send(other.c.id, other.key, { code: sessionCode, event: "level_3" }), 404, "unknown_code");
    await expectCode(send(other.c.id, key, { code: sessionCode, event: "level_3" }), 401, "signature_wrong");
    expect(await expectCode(send(c.id, key, { code: sessionCode, event: "levle_3" }), 409, "unknown_event")).toContain("It waits for level_3.");
    await expectCode(send(c.id, key, "code=K7MPQ4"), 400, "bad_body");
    await expectCode(send(c.id, key, { event: "level_3" }), 400, "bad_body");
    await expectCode(send(c.id, key, { code: sessionCode, event: "level_3", note: "x".repeat(201) }), 400, "bad_body");
    await expectCode(send("00000000-0000-0000-0000-000000000000", key, { code: sessionCode, event: "level_3" }), 404, "unknown_campaign");
    await expectCode(send("nonsense", key, { code: sessionCode, event: "level_3" }), 404, "unknown_campaign");
    expect((await send(c.id, key, "x".repeat(9000))).status).toBe(413);
    expect(await submissions(t)).toEqual([]);
  });

  it("stops with the campaign, but not for a step in progress", async () => {
    const { c, key } = await live([step([says("level_3")]), step([says("level_4")], {}, { title: "Level 4" })]);
    const [a, b] = [await joined(c), await joined(c)];
    const mine = await claim(env.h, a, c.steps[0]!.id);
    const over = await claim(env.h, b, c.steps[0]!.id);
    await env.h.db.updateTable("claim").set({ status: "expired" }).where("id", "=", over.id).execute();
    expect((await call(env.h, "POST", `/api/campaigns/${c.id}/close`, { user: builder })).status).toBe(200);
    expect((await send(c.id, key, { code: mine.sessionCode, event: "level_3" })).body.status).toBe("confirmed");
    expect((await submissions(a))[0]).toMatchObject({ status: "approved" });
    for (const [code, event] of [[over.sessionCode, "level_3"], [mine.sessionCode, "level_4"]]) {
      const res = await send(c.id, key, { code, event });
      expect([res.status, errorCode(res)]).toEqual([409, "campaign_over"]);
    }
  });

  it("does not count for somebody removed from the campaign", async () => {
    const { c, key } = await live([step([says("level_3")])]);
    const t = await joined(c);
    const mine = await claim(env.h, t, c.steps[0]!.id);
    await env.h.db.updateTable("enrollment").set({ status: "removed" }).where("tester_id", "=", t.accountId).execute();
    expect(errorCode(await send(c.id, key, { code: mine.sessionCode, event: "level_3" }))).toBe("unknown_code");
  });
});

describe("what the builder sees", () => {
  it("keeps the last calls, and a stranger cannot push them out", async () => {
    const { c, key } = await live([step([says("level_3")])]);
    const t = await joined(c);
    const mine = await claim(env.h, t, c.steps[0]!.id);
    await send(c.id, key, { code: mine.sessionCode, event: "level_3" });
    await send(c.id, key, { code: "ZZZZZZ", event: "level_3" });
    for (let i = 0; i < 12; i++) await send(c.id, "not the key", { code: "AAAAAA", event: "level_3" });
    const { calls } = await linkOf(c.id);
    expect(calls.map((x) => x.result)).toEqual(["signature_wrong", "unknown_code", "confirmed", "test_received"]);
    expect(calls[0]).toMatchObject({ ok: false, code: null, event: null });
    expect(calls[2]).toMatchObject({ ok: true, code: mine.sessionCode, event: "level_3" });
    for (let i = 0; i < 12; i++) await send(c.id, key, { code: `ZZZZ${i}`, event: "level_3" });
    expect((await linkOf(c.id)).calls).toHaveLength(10);
  });

  it("writes it in the ledger without the tester's code", async () => {
    const { c, key } = await live([step([says("level_3")])]);
    const t = await joined(c);
    const mine = await claim(env.h, t, c.steps[0]!.id);
    await send(c.id, key, { code: mine.sessionCode, event: "level_3", note: "private note" });
    const rows = await env.h.db.selectFrom("ledger_event").select(["type", "data"]).where("campaign_id", "=", c.id).orderBy("seq").execute();
    expect(rows.map((r) => r.type).slice(-4)).toEqual(["app.confirmed", "submission.created", "payout.approved", "submission.approved"]);
    expect(JSON.stringify(rows)).not.toContain(mine.sessionCode);
    expect(JSON.stringify(rows)).not.toContain("private note");
  });

  it("tells the tester and the builder at once, and nobody else", async () => {
    const seen: ProbaEvent[] = [];
    const stop = env.h.bus.subscribe((e) => seen.push(e));
    const { c, key } = await live([step([says("level_3")])]);
    const t = await joined(c);
    const mine = await claim(env.h, t, c.steps[0]!.id);
    await send(c.id, key, { code: mine.sessionCode, event: "level_3" });
    stop();
    const said = seen.find((e) => e.type === "claim.confirmed")!;
    const called = seen.find((e) => e.type === "campaign.app_called")!;
    const viewer = (accountId: string, builds: string[] = [], tests: string[] = []) => ({ accountId, role: "tester" as const, builds: new Set(builds), tests: new Set(tests) });
    expect([relevant(said, viewer(t.accountId)), relevant(said, viewer("other", [], [c.id])), relevant(said, viewer("b", [c.id]))]).toEqual([true, false, true]);
    expect([relevant(called, viewer(t.accountId, [], [c.id])), relevant(called, viewer("b", [c.id]))]).toEqual([false, true]);
  });

  it("does not confuse a server fault with a refusal", async () => {
    const { c } = await live([step([says("level_3")])]);
    await expect(receiveConfirmation({ ...env.h.ctx, box: { open: () => { throw new Error("no key"); } } as never }, c.id, "x", Buffer.from("{}"), new Date())).rejects.toThrow("no key");
  });
});

describe("the code Proba gives to paste", () => {
  it("works as written, in every language offered", async () => {
    const { c, key } = await live([step([says("level_3")]), step([says("level_4")], {}, { title: "Level 4" }), step([says("level_5")], {}, { title: "Level 5" })]);
    const t = await joined(c);
    const address = await env.h.app.listen({ host: "127.0.0.1", port: 0 });
    const url = `${address}/api/app/confirm/${c.id}`;
    const dir = mkdtempSync(path.join(tmpdir(), "proba-snippets-"));
    const run = async (cmd: string, args: string[]) => (await promisify(execFile)(cmd, args, { env: { ...process.env, PROBA_APP_KEY: key }, timeout: 20_000 })).stdout;
    try {
      const [three, four] = [await claim(env.h, t, c.steps[0]!.id), await claim(env.h, t, c.steps[1]!.id)];
      writeFileSync(path.join(dir, "node.mjs"), `${confirmSnippet("node", url, "level_3")}\nconsole.log((await confirmOnProba("${three.sessionCode}", "level_3")).status);\n`);
      expect(await run(process.execPath, [path.join(dir, "node.mjs")])).toBe("confirmed\n");
      writeFileSync(path.join(dir, "say.py"), `${confirmSnippet("python", url, "level_4")}\nprint(confirm_on_proba("${four.sessionCode}", "level_4")["status"])\n`);
      expect(await run("python3", [path.join(dir, "say.py")])).toBe("confirmed\n");
      expect(await run("sh", ["-c", confirmSnippet("shell", url, "level_5")])).toContain('"status":"test_received"');
      expect((await submissions(t)).map((s) => s.status)).toEqual(["approved", "approved"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("budget", () => {
  it("one tester's confirmation never spends another's reservation", async () => {
    const draft = await createDraft(env.h, builder, own([step([says("level_3")])], { testers: 2 }));
    await fund(env.h, draft.id, BigInt(draft.steps[0]!.payoutShannons));
    const key = await keyOf(draft.id);
    await send(draft.id, key, { code: APP_TEST_CODE, event: "level_3" });
    const c = (await publish(draft.id)).body;
    const [a, b] = [await joined(c), await joined(c)];
    const mine = await claim(env.h, a, c.steps[0]!.id);
    expect(errorCode(await call(env.h, "POST", "/api/claims", { user: b, body: { stepId: c.steps[0]!.id } }))).toBe("budget_exhausted");
    await send(c.id, key, { code: mine.sessionCode, event: "level_3" });
    const { budget } = (await call<BuilderCampaignDto>(env.h, "GET", `/api/campaigns/${c.id}`, { user: builder })).body;
    expect(BigInt(budget.availableShannons)).toBe(0n);
    expect(BigInt(c.steps[0]!.payoutShannons)).toBeGreaterThan(CKB);
  });
});
