/** Browser notifications: who can subscribe with what, and which reminder goes out when, once. */
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { BuilderCampaignDto, MarketWatchDto, PushMessage } from "@proba/shared";
import { ALL_ROUTES, call, claim, enroll, errorCode, liveCampaign, makeTester, recordAndSubmit, setup, stepOf, type TestEnv, type Tester, type User } from "./fixtures.js";
import { pushRoutes } from "../src/http/routes/push.js";
import { isPushEndpoint, loadVapidKeys, type PushOutcome, type PushSender } from "../src/services/push.js";
import { runReminders } from "../src/services/reminders.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

class FakePush implements PushSender {
  readonly publicKey = "BFakeKey";
  outcome: PushOutcome = "delivered";
  readonly sent: Array<{ endpoint: string; message: PushMessage; ttlS: number }> = [];
  async send(to: { endpoint: string }, message: PushMessage, ttlS: number): Promise<PushOutcome> {
    if (this.outcome === "delivered") this.sent.push({ endpoint: to.endpoint, message, ttlS });
    return this.outcome;
  }
}

const push = new FakePush();
let env: TestEnv;
let builder: User;
const db = () => env.h.db;

beforeAll(async () => {
  env = await setup({ routes: [...ALL_ROUTES, pushRoutes], push });
});
beforeEach(async () => {
  push.sent.length = 0;
  push.outcome = "delivered";
  await db().deleteFrom("push_subscription").execute();
  builder = await env.h.login("builder");
});
afterAll(async () => env.close());

const endpoint = () => `https://fcm.googleapis.com/fcm/send/${randomBytes(12).toString("hex")}`;
const subscription = (at = endpoint()) => ({ endpoint: at, keys: { p256dh: "B".repeat(87), auth: "a".repeat(22) } });
async function on(user: User): Promise<string> {
  const s = subscription();
  const r = await call(env.h, "POST", "/api/me/push", { user, body: s });
  if (r.status !== 204) throw new Error(r.raw);
  return s.endpoint;
}
/** What one person was sent, by running the job as if it were `at`. */
async function run(at: Date, to?: string): Promise<PushMessage[]> {
  const before = push.sent.length;
  await runReminders(env.h.ctx, at);
  return push.sent.slice(before).filter((s) => !to || s.endpoint === to).map((s) => s.message);
}
const soon = (ms = 0) => new Date(Date.now() + ms);

async function joined(c: BuilderCampaignDto): Promise<Tester> {
  const t = await makeTester(env.h);
  await enroll(env.h, t, c.id);
  return t;
}

describe("turning reminders on", () => {
  it("gives the key and takes only real notification services", async () => {
    expect((await call(env.h, "GET", "/api/push/key")).body).toEqual({ key: "BFakeKey" });
    expect((await call(env.h, "POST", "/api/me/push", { body: subscription() })).status).toBe(401);
    for (const bad of ["https://evil.example/x", "http://fcm.googleapis.com/x", "https://fcm.googleapis.com.evil.example/x", "https://127.0.0.1/x", "https://fcm.googleapis.com:8443/x", "https://user@fcm.googleapis.com/x", "https://notify.windows.com/x"]) {
      expect(errorCode(await call(env.h, "POST", "/api/me/push", { user: builder, body: subscription(bad) })), bad).toBe("unknown_push_service");
    }
    for (const good of ["https://fcm.googleapis.com/fcm/send/x", "https://updates.push.services.mozilla.com/wpush/v2/x", "https://wns2-par02p.notify.windows.com/w/?token=x", "https://web.push.apple.com/x"]) expect(isPushEndpoint(good), good).toBe(true);
    expect((await call(env.h, "POST", "/api/me/push", { user: builder, body: { endpoint: endpoint(), keys: { p256dh: "short", auth: "x" } } })).status).toBe(400);
  });

  it("belongs to whoever turned it on last in that browser", async () => {
    const s = subscription();
    const other = await env.h.login("tester");
    await call(env.h, "POST", "/api/me/push", { user: builder, body: s });
    await call(env.h, "POST", "/api/me/push", { user: builder, body: s });
    await call(env.h, "POST", "/api/me/push", { user: other, body: s });
    const rows = await db().selectFrom("push_subscription").select("account_id").where("endpoint", "=", s.endpoint).execute();
    expect(rows.map((r) => r.account_id)).toEqual([other.accountId]);
    // Turning it off from the first account does nothing to the second.
    await call(env.h, "DELETE", "/api/me/push", { user: builder, body: { endpoint: s.endpoint } });
    expect(await db().selectFrom("push_subscription").select("id").where("endpoint", "=", s.endpoint).execute()).toHaveLength(1);
    expect((await call(env.h, "DELETE", "/api/me/push", { user: other, body: { endpoint: s.endpoint } })).status).toBe(204);
    expect(await db().selectFrom("push_subscription").select("id").where("endpoint", "=", s.endpoint).execute()).toHaveLength(0);
  });

  it("allows ten browsers", async () => {
    for (let i = 0; i < 10; i++) await on(builder);
    expect(errorCode(await call(env.h, "POST", "/api/me/push", { user: builder, body: subscription() }))).toBe("too_many_browsers");
  });

  it("sends a test, and forgets a browser that took its permission back", async () => {
    const at = await on(builder);
    expect((await call(env.h, "POST", "/api/me/push/test", { user: builder })).status).toBe(204);
    expect(push.sent[0]).toMatchObject({ endpoint: at, message: { title: "Reminders are on" } });
    push.outcome = "gone";
    expect(errorCode(await call(env.h, "POST", "/api/me/push/test", { user: builder }))).toBe("not_delivered");
    expect(await db().selectFrom("push_subscription").select("id").execute()).toHaveLength(0);
  });

  it("keeps a browser through a bad hour, not for ever", async () => {
    const at = await on(builder);
    push.outcome = "later";
    await call(env.h, "POST", "/api/me/push/test", { user: builder });
    expect((await db().selectFrom("push_subscription").select("failures").where("endpoint", "=", at).executeTakeFirstOrThrow()).failures).toBe(1);
    await db().updateTable("push_subscription").set({ failures: 19 }).where("endpoint", "=", at).execute();
    await call(env.h, "POST", "/api/me/push/test", { user: builder });
    expect(await db().selectFrom("push_subscription").select("id").execute()).toHaveLength(1);
    // Nothing was due for a week, and then the service was down for an hour: that is no week of failing.
    const old = new Date(Date.now() - 8 * 24 * HOUR);
    await db().updateTable("push_subscription").set({ last_ok_at: old, created_at: old }).where("endpoint", "=", at).execute();
    await call(env.h, "POST", "/api/me/push/test", { user: builder });
    expect(await db().selectFrom("push_subscription").select("id").execute()).toHaveLength(1);
    // Nothing got through for over a week, though it was tried.
    await db().updateTable("push_subscription").set({ failing_since: old }).where("endpoint", "=", at).execute();
    await call(env.h, "POST", "/api/me/push/test", { user: builder });
    expect(await db().selectFrom("push_subscription").select("id").execute()).toHaveLength(0);
  });

  it("makes its key pair once and keeps it to itself", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "proba-vapid-"));
    try {
      const first = loadVapidKeys(dir);
      expect(loadVapidKeys(dir)).toEqual(first);
      expect(first.publicKey).toMatch(/^B[A-Za-z0-9_-]{86}$/);
      expect(statSync(path.join(dir, "vapid.json")).mode & 0o077).toBe(0);
      expect(readFileSync(path.join(dir, "vapid.json"), "utf8")).toContain(first.privateKey);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("reminders for builders", () => {
  it("say once that work waits, again for new work, and before the time to decide is over", async () => {
    const c = await liveCampaign(env.h, builder);
    const fr = stepOf(c, "first_run");
    await recordAndSubmit(env.h, await joined(c), c, fr, { durationS: 90 });
    // Nobody asked for reminders yet.
    expect(await run(soon(MIN))).toEqual([]);
    const at = await on(builder);
    const first = await run(soon(MIN), at);
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ title: "1 step to review", url: `/build/${c.id}/review` });
    expect(await run(soon(2 * MIN), at)).toEqual([]);

    // More work in the same half hour waits, and is then one message.
    await recordAndSubmit(env.h, await joined(c), c, fr, { durationS: 90 });
    await recordAndSubmit(env.h, await joined(c), c, fr, { durationS: 90 });
    await db().updateTable("submission").set({ created_at: soon(5 * MIN) }).where("campaign_id", "=", c.id).execute();
    expect(await run(soon(10 * MIN), at)).toEqual([]);
    expect((await run(soon(35 * MIN), at)).map((m) => m.title)).toEqual(["3 steps to review"]);
    expect(await run(soon(80 * MIN), at)).toEqual([]);

    const due = (await db().selectFrom("submission").select("review_due_at").where("campaign_id", "=", c.id).executeTakeFirstOrThrow()).review_due_at!;
    const warn = await run(new Date(due.getTime() - 5 * HOUR), at);
    expect(warn.map((m) => m.title)).toEqual(["Decide within 5 hours"]);
    expect(warn[0]!.body).toMatch(/3 steps are approved and paid by themselves/);
    expect(await run(new Date(due.getTime() - 4 * HOUR), at)).toEqual([]);
    expect(await run(new Date(due.getTime() - 1.9 * HOUR), at)).toEqual([]);
  });

  it("say that testers cannot use the app, and count people, not messages", async () => {
    const c = await liveCampaign(env.h, builder);
    const at = await on(builder);
    const [a, b] = [await joined(c), await joined(c)];
    for (const t of [a, b]) {
      const cl = await claim(env.h, t, stepOf(c, "first_run").id);
      await call(env.h, "POST", `/api/claims/${cl.id}/problem`, { user: t, body: { kind: "error", note: "It crashes at the start." } });
    }
    const got = await run(soon(MIN), at);
    expect(got.map((m) => m.title)).toEqual(["2 testers say your app isn't working"]);
    await call(env.h, "POST", `/api/campaigns/${c.id}/problems/resolve`, { user: builder, body: {} });
    expect(await run(soon(3 * HOUR), at)).toEqual([]);
  });

  it("ask for the wallet while a settlement waits: once a day, four times at most", async () => {
    const c = await liveCampaign(env.h, builder);
    const at = await on(builder);
    await db().updateTable("tranche").set({ status: "settling", settle_requested_at: new Date() }).where("campaign_id", "=", c.id).execute();
    expect(await run(soon(2 * MIN), at)).toEqual([]);
    expect((await run(soon(6 * MIN), at)).map((m) => m.title)).toEqual(["Open Proba for a minute"]);
    let n = 0;
    for (let h = 1; h < 24 * 8; h += 3) n += (await run(soon(h * HOUR), at)).filter((m) => m.title === "Open Proba for a minute").length;
    expect(n).toBe(3);
  });

  it("say the day before that a campaign ends, and when it has", async () => {
    const c = (await liveCampaign(env.h, builder)) as BuilderCampaignDto & { closesAt: string };
    const at = await on(builder);
    const end = new Date(c.closesAt).getTime();
    expect(await run(new Date(end - 25 * HOUR), at)).toEqual([]);
    expect((await run(new Date(end - 23 * HOUR), at)).map((m) => m.title)).toEqual(["Your campaign ends in 23 hours"]);
    expect(await run(new Date(end - 2 * HOUR), at)).toEqual([]);
    await db().updateTable("campaign").set({ status: "closing", ended_itself_at: new Date(end) }).where("id", "=", c.id).execute();
    expect((await run(new Date(end + MIN), at)).map((m) => m.title)).toEqual(["Your campaign has ended"]);
    expect(await run(new Date(end + 5 * MIN), at)).toEqual([]);
  });

  it("say that a long pause is about to end the campaign", async () => {
    const c = await liveCampaign(env.h, builder);
    const at = await on(builder);
    await call(env.h, "POST", `/api/campaigns/${c.id}/pause`, { user: builder, body: {} });
    expect(await run(soon(DAY), at)).toEqual([]);
    expect((await run(soon(2 * DAY + MIN), at)).map((m) => m.title)).toEqual(["Your paused campaign ends tomorrow"]);
  });
});

describe("reminders for testers", () => {
  it("say how much money waits for the wallet", async () => {
    const c = await liveCampaign(env.h, builder);
    const t = await joined(c);
    const at = await on(t);
    env.h.hub.onlinePeers.delete(t.pubkey);
    await db().updateTable("fiber_node").set({ last_seen_online: soon(-10 * MIN) }).where("pubkey", "=", t.pubkey).execute();
    const r = await recordAndSubmit(env.h, t, c, stepOf(c, "first_run"), { durationS: 90 });
    await call(env.h, "POST", `/api/submissions/${r.res.body.id}/approve`, { user: builder });
    await env.h.payouts.settle();
    expect(await run(soon(MIN), at)).toEqual([]);
    const got = await run(soon(4 * MIN), at);
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ title: "$1.00 is waiting for you", url: "/earnings" });
    expect(await run(soon(3 * HOUR), at)).toEqual([]);
    expect(await run(soon(25 * HOUR), at)).toHaveLength(1);
  });

  it("warn before the time of a step runs out, once, and not during a pause", async () => {
    const c = await liveCampaign(env.h, builder);
    const t = await joined(c);
    const at = await on(t);
    const cl = await claim(env.h, t, stepOf(c, "first_run").id);
    const end = new Date(cl.expiresAt).getTime();
    expect(await run(new Date(end - 40 * MIN), at)).toEqual([]);
    const got = await run(new Date(end - 15 * MIN), at);
    expect(got.map((m) => m.title)).toEqual(["15 minutes left"]);
    expect(await run(new Date(end - 5 * MIN), at)).toEqual([]);

    const p = await joined(c);
    const pAt = await on(p);
    await claim(env.h, p, stepOf(c, "first_run").id);
    await call(env.h, "POST", `/api/campaigns/${c.id}/pause`, { user: builder, body: {} });
    expect(await run(soon(3 * DAY + 50 * MIN), pAt)).toEqual([]);
  });

  it("go out later when the notification service was down, once", async () => {
    const c = await liveCampaign(env.h, builder);
    const at = await on(builder);
    const end = new Date((c as BuilderCampaignDto & { closesAt: string }).closesAt).getTime();
    push.outcome = "later";
    expect(await run(new Date(end - 20 * HOUR), at)).toEqual([]);
    push.outcome = "delivered";
    // Left alone for ten minutes, so a service that is down does not hold up everybody else.
    expect(await run(new Date(end - 20 * HOUR + MIN), at)).toEqual([]);
    expect((await run(new Date(end - 20 * HOUR + 11 * MIN), at)).map((m) => m.title)).toEqual(["Your campaign ends in 20 hours"]);
    expect(await run(new Date(end - 20 * HOUR + 12 * MIN), at)).toEqual([]);
  });

  it("say why work was not approved, and that the campaign goes on", async () => {
    const c = await liveCampaign(env.h, builder);
    const t = await joined(c);
    const at = await on(t);
    const r = await recordAndSubmit(env.h, t, c, stepOf(c, "think_aloud"), { durationS: 400 });
    await call(env.h, "POST", `/api/submissions/${r.res.body.id}/reject`, { user: builder, body: { reason: "low_effort", note: "No talking." } });
    const got = await run(soon(MIN), at);
    expect(got).toHaveLength(1);
    expect(got[0]!.body).toBe("Reason: Low effort. You can appeal once, best within a day.");
    expect(await run(soon(2 * MIN), at)).toEqual([]);

    await call(env.h, "POST", `/api/campaigns/${c.id}/pause`, { user: builder, body: {} });
    await call(env.h, "POST", `/api/campaigns/${c.id}/resume`, { user: builder, body: {} });
    // A pause of a moment is nothing to write about; an hour is.
    expect(await run(soon(3 * MIN), at)).toEqual([]);
    await db().updateTable("campaign_pause").set({ started_at: soon(-HOUR) }).where("campaign_id", "=", c.id).execute();
    expect((await run(soon(4 * MIN), at)).map((m) => m.title)).toEqual(["The campaign goes on"]);
  });

  it("say that a new day is open, once per day, and only to those who began", async () => {
    const c = await liveCampaign(env.h, builder, { testers: 5, steps: [{ kind: "daily_open", title: "Daily open", instructions: "Open the app every day.", priceUsd: 0.12, maxPerTester: 14 }] });
    const daily = stepOf(c, "daily_open");
    const [t, idle] = [await joined(c), await joined(c)];
    const [at, idleAt] = [await on(t), await on(idle)];
    const cl = await claim(env.h, t, daily.id);
    await db().updateTable("claim").set({ status: "submitted" }).where("id", "=", cl.id).execute();
    expect(await run(soon(MIN), at)).toEqual([]);
    const next = soon(DAY + HOUR);
    expect((await run(next, at)).map((m) => m.title)).toEqual(["Day 2 is open"]);
    expect(await run(new Date(next.getTime() + 5 * HOUR), at)).toEqual([]);
    expect(push.sent.filter((s) => s.endpoint === idleAt)).toEqual([]);
  });
});

describe("reminders about a place", () => {
  it("come four hours before it can go to somebody else, and when it did", async () => {
    const c = await liveCampaign(env.h, builder, { testers: 1 });
    const t = await joined(c);
    const at = await on(t);
    expect(await run(soon(19 * HOUR), at)).toEqual([]);
    expect(await run(soon(21 * HOUR), at)).toEqual([expect.objectContaining({ title: "Your place is kept for 3 hours", url: "/tasks" })]);
    expect(await run(soon(22 * HOUR), at)).toEqual([]);
    await db().updateTable("enrollment").set({ active_since: soon(-25 * HOUR) }).where("campaign_id", "=", c.id).execute();
    // Free for others, but nobody took it.
    expect(await run(soon(MIN), at)).toEqual([]);
    await joined(c);
    expect(await run(soon(MIN), at)).toEqual([expect.objectContaining({ title: "Your place went to somebody else", url: `/c/${c.slug}` })]);
    expect(await run(soon(HOUR), at)).toEqual([]);
  });

  it("do not come while a step runs, after work was handed in, or to somebody the builder blocked", async () => {
    const c = await liveCampaign(env.h, builder, { testers: 5 });
    const people = [await joined(c), await joined(c), await joined(c)] as const;
    const fr = stepOf(c, "first_run");
    const k = await claim(env.h, people[0], fr.id);
    await db().updateTable("claim").set({ expires_at: soon(30 * HOUR) }).where("id", "=", k.id).execute();
    await recordAndSubmit(env.h, people[1], c, fr);
    await call(env.h, "POST", `/api/campaigns/${c.id}/testers/${people[2].accountId}/block`, { user: builder, body: {} });
    for (const t of people) await on(t);
    const titles = (await run(soon(21 * HOUR))).map((m) => m.title);
    expect(titles.filter((x) => x.startsWith("Your place"))).toEqual([]);
    // Their place went on: they cannot come back, so nobody tells them to.
    await db().updateTable("enrollment").set({ status: "released", released_at: new Date() }).where("campaign_id", "=", c.id).where("tester_id", "=", people[2].accountId).execute();
    expect((await run(soon(MIN))).map((m) => m.title).filter((x) => x.startsWith("Your place"))).toEqual([]);
  });
});

describe("reminders for the operator", () => {
  it("say that something needs a look", async () => {
    const op = await env.h.login("operator");
    const at = await on(op);
    await db().insertInto("ops_alert").values({ kind: "hub_funds", message: "The hub has money for 1 more channel.", data: "{}" }).execute();
    const got = await run(soon(MIN), at);
    expect(got).toEqual([expect.objectContaining({ title: "Proba needs a look", body: "The hub has money for 1 more channel.", url: "/ops" })]);
    expect(await run(soon(2 * MIN), at)).toEqual([]);
  });

  it("say that a campaign was reported, and again for the next one", async () => {
    const op = await env.h.login("operator");
    const at = await on(op);
    await db().updateTable("ops_alert").set({ resolved_at: new Date() }).execute();
    const c = await liveCampaign(env.h, builder, { listed: true });
    expect(await run(soon(), at)).toEqual([]);
    const t = await joined(c);
    await call(env.h, "POST", `/api/c/${c.slug}/report`, { user: t, body: { reason: "spam" } });
    expect(await run(soon(MIN), at)).toEqual([expect.objectContaining({ title: "1 campaign to look at", url: "/ops/campaigns" })]);
    expect(await run(soon(2 * HOUR), at)).toEqual([]);
    await db().updateTable("campaign_report").set({ created_at: soon(3 * HOUR) }).where("campaign_id", "=", c.id).execute();
    expect(await run(soon(3 * HOUR + MIN), at)).toHaveLength(1);
    await call(env.h, "POST", `/api/ops/campaigns/${c.id}/decide`, { user: op, body: { action: "dismiss" } });
    expect(await run(soon(5 * HOUR), at)).toEqual([]);
  });
});

describe("reminders about what Proba decided", () => {
  it("tell the builder why the campaign is off the list, or stopped", async () => {
    const op = await env.h.login("operator");
    const at = await on(builder);
    const c = await liveCampaign(env.h, builder, { listed: true, title: "Harbor shop" });
    const decide = (action: string, note?: string) => call(env.h, "POST", `/api/ops/campaigns/${c.id}/decide`, { user: op, body: { action, note } });
    await decide("hide", "Step two pays for a follow.");
    expect(await run(soon(MIN), at)).toEqual([expect.objectContaining({ title: "Proba took your campaign off the public list", body: "Harbor shop: Step two pays for a follow.", url: `/build/${c.id}` })]);
    expect(await run(soon(2 * HOUR), at)).toEqual([]);
    await decide("stop", "It still pays for a follow.");
    expect(await run(soon(2 * MIN), at)).toEqual([expect.objectContaining({ title: "Proba stopped your campaign", body: "Harbor shop: It still pays for a follow." })]);
  });
});

describe("a word when a campaign opens", () => {
  const watch = (user: User, filters: object = {}) => call<MarketWatchDto>(env.h, "PUT", "/api/me/market-watch", { user, body: filters });
  const open = (body: object = {}) => liveCampaign(env.h, builder, { listed: true, ...body });
  /** Only what this test opened counts. */
  beforeEach(async () => {
    await db().updateTable("campaign").set({ listed: false }).execute();
  });

  it("is kept with the filters, for testers only, and can be stopped", async () => {
    const t = await makeTester(env.h);
    expect((await call(env.h, "GET", "/api/me/market-watch", { user: t })).body).toEqual({ watch: null });
    const r = await watch(t, { tag: "ckb", device: "phone", sort: "pay", offset: 48, min: "2", proof: "dance", q: "" });
    expect(r.body.watch?.filters).toEqual({ tag: "ckb", device: "phone", min: 2, q: "" });
    expect((await call<MarketWatchDto>(env.h, "GET", "/api/me/market-watch", { user: t })).body).toEqual(r.body);
    expect((await call(env.h, "DELETE", "/api/me/market-watch", { user: t })).body).toEqual({ watch: null });
    expect((await watch(builder)).status).toBe(403);
    expect((await call(env.h, "PUT", "/api/me/market-watch", { body: {} })).status).toBe(401);
  });

  it("comes once for a campaign that opened since, with what it pays and how many places it has", async () => {
    const t = await makeTester(env.h);
    const at = await on(t);
    const old = await open({ title: "There before" });
    await watch(t);
    expect(await run(soon(MIN), at)).toEqual([]);
    const c = await open({ title: "Brand new" });
    const [m, ...rest] = await run(soon(MIN), at);
    expect(rest).toEqual([]);
    expect(m).toMatchObject({ title: "A new campaign is open", url: `/c/${c.slug}` });
    expect(m!.body).toMatch(/^Brand new: up to \$\d+\.\d\d, 10 places free\.$/);
    expect(await run(soon(5 * HOUR), at)).toEqual([]);
    // Off the list and on it again is no news.
    for (const listed of [false, true]) await call(env.h, "PATCH", `/api/campaigns/${c.id}`, { user: builder, body: { listed } });
    await call(env.h, "PATCH", `/api/campaigns/${old.id}`, { user: builder, body: { listed: true } });
    expect(await run(soon(6 * HOUR), at)).toEqual([]);
  });

  it("puts several into one, at most every four hours, and forgets nothing in between", async () => {
    const t = await makeTester(env.h);
    const at = await on(t);
    await watch(t);
    await open({ title: "One" });
    await open({ title: "Two" });
    expect(await run(soon(), at)).toMatchObject([{ title: "2 new campaigns are open", url: "/campaigns" }]);
    const third = await open({ title: "Three" });
    expect(await run(soon(3 * HOUR), at)).toEqual([]);
    expect(await run(soon(4 * HOUR + MIN), at)).toMatchObject([{ url: `/c/${third.slug}` }]);
  });

  it("tells about a campaign that is listed later than it started", async () => {
    const t = await makeTester(env.h);
    const at = await on(t);
    const c = await open({ listed: false });
    await watch(t);
    expect(await run(soon(MIN), at)).toEqual([]);
    await call(env.h, "PATCH", `/api/campaigns/${c.id}`, { user: builder, body: { listed: true } });
    expect(await run(soon(MIN), at)).toMatchObject([{ url: `/c/${c.slug}` }]);
  });

  it("leaves out what does not match, what one cannot join, and Proba's own practice campaigns", async () => {
    const t = await makeTester(env.h);
    const at = await on(t);
    await watch(t, { tag: "defi", for: "me" });
    await open({ tags: ["game"] });
    await open({ tags: ["defi"], minApproved: 5 });
    const own = await open({ tags: ["defi"] });
    await db().updateTable("campaign").set({ standing_key: "first-payment" }).where("id", "=", own.id).execute();
    const mine = await open({ tags: ["defi"] });
    await enroll(env.h, t, mine.id);
    const blocked = await open({ tags: ["defi"] });
    await db().insertInto("tester_block").values({ builder_id: builder.accountId, tester_id: t.accountId, note: null } as never).execute();
    expect(await run(soon(MIN), at)).toEqual([]);
    await db().deleteFrom("tester_block").execute();
    expect(await run(soon(MIN), at)).toMatchObject([{ url: `/c/${blocked.slug}` }]);
  });
});
