/** The Google Play run: 12 testers in a closed test for 14 days in a row, with drop-outs, replacements and money that lasts. */
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  PLAY_DAYS,
  PLAY_JOIN_DAYS,
  TEMPLATES,
  customEvidenceSha256,
  optInFromStoreLink,
  playCsv,
  playHoldsOpen,
  playLinkProblem,
  playReadyAt,
  playStanding,
  sameGoogleAccount,
  templateStepsFor,
  type ApproveManyDto,
  type BuilderCampaignDto,
  type CreateCampaignBody,
  type PlayFacts,
  type PlayRunDto,
  type PublicCampaignDto,
  type PushMessage,
  type StepInput,
  type SubmissionDetailDto,
  type TaskFeedDetailDto,
} from "@proba/shared";
import { campaignBudget } from "../src/services/budget.js";
import { registerNode } from "../src/services/nodes.js";
import { pauseCampaign, resumeCampaign, endDueCampaigns } from "../src/services/running.js";
import { playOwed, playPlaces } from "../src/services/play.js";
import { runReminders } from "../src/services/reminders.js";
import { TrancheService } from "../src/services/tranches.js";
import { runCampaignCloser } from "../src/workers/campaign-closer.js";
import { runEvidenceRetention } from "../src/workers/evidence-retention.js";
import type { PushSender } from "../src/services/push.js";
import { pushRoutes } from "../src/http/routes/push.js";
import { mcpRoutes } from "../src/http/routes/mcp.js";
import { ALL_ROUTES, CKB, call, claim, createDraft, enroll, errorCode, fund, liveCampaign, makeTester, passTime, setup, testerInvoice, type Res, type TestEnv, type Tester, type User } from "./fixtures.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const LINK = "https://play.google.com/apps/testing/com.acme.notes";

const sent: PushMessage[] = [];
const push: PushSender = { publicKey: "BFakeKey", send: async (_to: unknown, message: PushMessage) => (sent.push(message), "delivered") } as PushSender;

let env: TestEnv;
let builder: User;
beforeAll(async () => {
  env = await setup({ routes: [...ALL_ROUTES, pushRoutes, mcpRoutes], push });
  builder = await env.h.login("builder");
});
afterAll(async () => env.close());

// ---------- Short ways ----------

const answer = (label: string) => ({ id: "p1", type: "text" as const, label, format: "free" as const });
const rules = { doneRule: "The answer says what happened.", review: "builder" as const, claimWindowS: 2 * 3600, reviewWindowS: 24 * 3600, device: "any" as const };
/** The template's two steps, with a written answer instead of pictures. */
const STEPS: StepInput[] = [
  { kind: "custom", title: "Join the test", instructions: "Join the closed test and open the app.", priceUsd: 0.5, maxPerTester: 1, custom: { ...rules, daily: false, proofs: [answer("What did you expect?")] } },
  { kind: "custom", title: "Open the app today", instructions: "Open the app and use it.", priceUsd: 0.12, maxPerTester: PLAY_DAYS, custom: { ...rules, daily: true, proofs: [answer("What did you do today?")] } },
];
const PLAY: Partial<CreateCampaignBody> = { template: "play_pass", appUrl: LINK, steps: STEPS, testers: 3 };
const live = (body: Partial<CreateCampaignBody> = {}, amount?: bigint) => liveCampaign(env.h, builder, { ...PLAY, ...body }, amount);

const giveEmail = (t: User, campaignId: string, email: string) => call(env.h, "POST", `/api/campaigns/${campaignId}/play/email`, { user: t, body: { email } });
const board = async (campaignId: string, user: User = builder) => (await call<PlayRunDto>(env.h, "GET", `/api/campaigns/${campaignId}/play`, { user })).body;
async function addAll(campaignId: string): Promise<void> {
  const waiting = (await board(campaignId)).testers.filter((t) => t.state === "to_add" && t.place === "held");
  const r = await call(env.h, "POST", `/api/campaigns/${campaignId}/play/added`, { user: builder, body: { testers: waiting.map((t) => ({ testerId: t.testerId, emailAt: t.emailAt })) } });
  if (r.status !== 200) throw new Error(r.raw);
}
let people = 0;
async function joined(c: { id: string }, how: "joined" | "email" | "added" = "joined"): Promise<Tester> {
  const t = await makeTester(env.h);
  await enroll(env.h, t, c.id);
  if (how !== "joined" && (await giveEmail(t, c.id, `tester${++people}@gmail.com`)).status !== 204) throw new Error("no email");
  if (how === "added") await addAll(c.id);
  return t;
}
async function handIn(t: Tester, c: BuilderCampaignDto, n: number, text = "I wrote a note and searched for it."): Promise<Res<SubmissionDetailDto>> {
  const s = c.steps[n]!;
  const k = await claim(env.h, t, s.id);
  const evidenceSha256 = await customEvidenceSha256(k.id, [{ id: "p1", type: "text", value: text }]);
  const inv = testerInvoice(t, c.id, k.id, evidenceSha256, BigInt(s.payoutShannons));
  const r = await call<SubmissionDetailDto>(env.h, "POST", `/api/claims/${k.id}/submit`, { user: t, body: { evidenceSha256, payoutInvoice: inv.invoice, proofs: [{ id: "p1", text }], form: {} } });
  if (r.status !== 201) throw new Error(`${r.status} ${r.raw}`);
  return r;
}
const start = (t: User, c: BuilderCampaignDto, n: number) => call(env.h, "POST", "/api/claims", { user: t, body: { stepId: c.steps[n]!.id } });
const feed = async (t: User, c: { id: string }) => (await call<TaskFeedDetailDto>(env.h, "GET", "/api/me/tasks", { user: t })).body.campaigns.find((x) => x.campaign.id === c.id)!;
const card = async (slug: string, user: User | null = null) => (await call<PublicCampaignDto>(env.h, "GET", `/api/c/${slug}`, { user })).body;
const waitingIds = async (campaignId: string) => (await env.h.db.selectFrom("submission").select("id").where("campaign_id", "=", campaignId).where("status", "=", "pending_review").execute()).map((s) => s.id);
const approveAll = async (campaignId: string) => {
  const submissionIds = await waitingIds(campaignId);
  return submissionIds.length ? (await call<ApproveManyDto>(env.h, "POST", `/api/campaigns/${campaignId}/approve`, { user: builder, body: { submissionIds } })).body : { approved: 0, skipped: 0 };
};

// ---------- The rules on their own ----------

describe("the shared rules", () => {
  it("knows the closed test's link", () => {
    expect(playLinkProblem(LINK)).toBeNull();
    expect(playLinkProblem(`${LINK}/`)).toBeNull();
    expect(playLinkProblem("https://play.google.com/store/apps/details?id=com.acme.notes&hl=en")).toMatch(/com\.acme\.notes$/);
    expect(playLinkProblem("https://play.google.com/apps/internaltest/4700000000")).toMatch(/internal test/);
    for (const bad of ["https://acme.example", "https://play.google.com/apps/testing/", "https://play.google.com.evil.example/apps/testing/com.acme.notes", "http://play.google.com/apps/testing/com.acme.notes", "https://play.google.com/apps/testing/acme"]) expect(playLinkProblem(bad), bad).not.toBeNull();
    expect(optInFromStoreLink("https://play.google.com/store/apps/details?id=com.acme.notes")).toBe(LINK);
    expect(optInFromStoreLink("https://play.google.com/store/apps/details?id=%22%3E")).toBeNull();
  });

  it("sees one Google account however it is written", () => {
    expect(sameGoogleAccount("Ada.Love.Lace+play@Gmail.com")).toBe("adalovelace@gmail.com");
    expect(sameGoogleAccount("adalovelace@googlemail.com")).toBe("adalovelace@gmail.com");
    expect(sameGoogleAccount("ada.lovelace@company.example")).toBe("ada.lovelace@company.example");
  });

  it("writes the list the way Play Console reads it", () => {
    expect(playCsv(["a@gmail.com", "b@gmail.com"])).toBe("a@gmail.com\nb@gmail.com\n");
  });

  it("moves a tester from the account to the last day", () => {
    const at = (d: number) => d * DAY;
    const f = (p: Partial<PlayFacts>): PlayFacts => ({ since: 0, emailAt: null, addedAt: null, firstAt: null, lastAt: null, runEndsAt: null, resumedAt: null, ...p });
    expect(playStanding(f({}), at(0.5))).toEqual({ state: "needs_email", keptUntil: at(1), day: 0 });
    // The builder's turn costs the tester nothing.
    expect(playStanding(f({ emailAt: at(0.5) }), at(9))).toEqual({ state: "to_add", keptUntil: null, day: 0 });
    expect(playStanding(f({ emailAt: at(0.5), addedAt: at(2) }), at(3))).toEqual({ state: "invited", keptUntil: at(4), day: 0 });
    const testing = f({ emailAt: 0, addedAt: 0, firstAt: at(1), lastAt: at(5), runEndsAt: at(16) });
    expect(playStanding(testing, at(5.5))).toEqual({ state: "testing", keptUntil: at(8), day: 5 });
    expect(playStanding({ ...testing, resumedAt: at(7) }, at(7.5))).toEqual({ state: "testing", keptUntil: at(10), day: 7 });
    // Nobody can miss days that are not there any more.
    expect(playStanding({ ...testing, lastAt: at(13.5) }, at(15))).toEqual({ state: "testing", keptUntil: null, day: 15 });
    expect(playStanding({ ...testing, lastAt: at(13.5) }, at(16))).toMatchObject({ state: "done", keptUntil: null });
    // Somebody who stopped on day 5 never gets there.
    expect(playStanding(testing, at(20))).toMatchObject({ state: "testing", keptUntil: at(8) });
    expect(playHoldsOpen(testing, at(20))).toBe(false);
    expect(playHoldsOpen({ ...testing, lastAt: at(14) }, at(18))).toBe(true);
    expect(playHoldsOpen({ ...testing, lastAt: at(14) }, at(19.1))).toBe(false);
    expect(playHoldsOpen(f({ emailAt: at(1) }), at(3))).toBe(true);
    expect(playHoldsOpen(f({ emailAt: at(1) }), at(4.1))).toBe(false);
  });

  it("counts to the twelfth tester", () => {
    const eleven = Array.from({ length: 11 }, (_, i) => i * HOUR);
    expect(playReadyAt(eleven)).toBeNull();
    expect(playReadyAt([...eleven, 3 * DAY, 9 * DAY])).toBe(17 * DAY);
  });
});

// ---------- Setting it up ----------

describe("setting up a run", () => {
  it("has real steps on the real clock and the attested open on the demo clock", async () => {
    const real = await createDraft(env.h, builder, { template: "play_pass", appUrl: LINK, testers: 14 });
    expect(real.steps.map((s) => [s.kind, s.daily, s.maxPerTester, s.device])).toEqual([["custom", false, 1, "phone"], ["custom", true, PLAY_DAYS, "phone"]]);
    expect(real.durationDays).toBe(PLAY_JOIN_DAYS);
    const demo = await createDraft(env.h, builder, { template: "play_pass", appUrl: "https://acme.example", testers: 14, demoClock: true });
    expect(demo.steps.map((s) => s.kind)).toEqual(["daily_open"]);
    // Mainnet pays for nothing a demo proves.
    expect(templateStepsFor("play_pass", "mainnet", true)).toEqual(TEMPLATES.play_pass.steps);
  });

  it.each<[string, Partial<CreateCampaignBody>, string, RegExp]>([
    ["a website", { appUrl: "https://acme.example" }, "play_link", /apps\/testing/],
    ["the store page", { appUrl: "https://play.google.com/store/apps/details?id=com.acme.notes" }, "policy_breach", /not allowed/],
    ["an internal test", { appUrl: "https://play.google.com/apps/internaltest/47" }, "play_link", /internal test/],
    ["no daily step", { steps: [STEPS[0]!] }, "play_steps", /once a day/],
    ["two daily steps", { steps: [STEPS[1]!, STEPS[1]!] }, "play_steps", /once a day/],
    ["ten days", { steps: [STEPS[0]!, { ...STEPS[1]!, maxPerTester: 10 }] }, "play_steps", /14 days/],
    ["the demo's daily open", { steps: [{ kind: "daily_open", title: "Daily open", instructions: "Open the app.", priceUsd: 0.12, maxPerTester: 14 }] }, "play_steps", /demo clock/],
  ])("refuses %s", async (_what, body, code, says) => {
    const r = await call(env.h, "POST", "/api/campaigns", { user: builder, body: { title: "Notes", demoClock: false, ...PLAY, ...body } });
    expect(r.status).toBe(400);
    expect(errorCode(r)).toBe(code);
    expect(r.raw).toMatch(says);
  });

  it("names the right link when the store page was pasted", async () => {
    const r = await call(env.h, "POST", "/api/campaigns", { user: builder, body: { title: "Notes", demoClock: false, ...PLAY, appUrl: "https://play.google.com/store/apps/details?id=com.acme.notes" } });
    expect(r.raw).toContain(LINK);
  });
});

// ---------- Google accounts ----------

describe("Google accounts", () => {
  it("opens the steps only for a tester the builder has added", async () => {
    const c = await live();
    const t = await joined(c);
    expect((await feed(t, c)).play).toMatchObject({ state: "needs_email", email: null, canChangeEmail: true, link: LINK });
    expect(errorCode(await start(t, c, 0))).toBe("play_email");
    expect((await feed(t, c)).steps.map((s) => s.blocked)).toEqual(["email", "email"]);

    expect((await giveEmail(t, c.id, "not an address")).status).toBe(400);
    expect((await giveEmail(t, c.id, " Kofi.Mensah@Gmail.com ")).status).toBe(204);
    expect(errorCode(await start(t, c, 0))).toBe("play_not_added");
    expect((await feed(t, c)).play).toMatchObject({ state: "to_add", email: "kofi.mensah@gmail.com" });

    await addAll(c.id);
    expect((await feed(t, c)).play).toMatchObject({ state: "invited" });
    expect((await feed(t, c)).steps.map((s) => s.blocked)).toEqual([null, "earlier"]);
    expect(errorCode(await start(t, c, 1))).toBe("play_earlier");
    await handIn(t, c, 0);
    // Waiting for the builder's word would cost the tester a day.
    expect((await start(t, c, 1)).status).toBe(201);
    expect((await feed(t, c)).play).toMatchObject({ state: "testing", canChangeEmail: false });
    expect(errorCode(await giveEmail(t, c.id, "other@gmail.com"))).toBe("play_started");
  });

  it("takes one account once, whatever the dots", async () => {
    const c = await live();
    const [a, b] = [await joined(c), await joined(c)];
    expect((await giveEmail(a, c.id, "ama.boateng@gmail.com")).status).toBe(204);
    expect(errorCode(await giveEmail(b, c.id, "amaboateng+two@gmail.com"))).toBe("email_taken");
    // In another campaign it is another place.
    const other = await live();
    const o = await joined(other);
    expect((await giveEmail(o, other.id, "amaboateng@gmail.com")).status).toBe(204);
  });

  it("asks the builder again for a corrected address, and does not take an old list for it", async () => {
    const c = await live();
    const t = await joined(c, "email");
    const seen = (await board(c.id)).testers[0]!;
    await new Promise((r) => setTimeout(r, 5));
    expect((await giveEmail(t, c.id, "corrected@gmail.com")).status).toBe(204);
    await call(env.h, "POST", `/api/campaigns/${c.id}/play/added`, { user: builder, body: { testers: [{ testerId: seen.testerId, emailAt: seen.emailAt }] } });
    expect((await board(c.id)).testers[0]).toMatchObject({ state: "to_add", email: "corrected@gmail.com" });
    await addAll(c.id);
    expect((await board(c.id)).testers[0]!.state).toBe("invited");
    // The same address again changes nothing, another one starts over.
    await giveEmail(t, c.id, "corrected@gmail.com");
    expect((await board(c.id)).testers[0]!.state).toBe("invited");
    await giveEmail(t, c.id, "again@gmail.com");
    expect((await board(c.id)).testers[0]!.state).toBe("to_add");
  });

  it("lets the builder take back a wrong click until the tester has started", async () => {
    const c = await live();
    const t = await joined(c, "added");
    const [line] = (await board(c.id)).testers;
    const takeBack = () => call<PlayRunDto>(env.h, "POST", `/api/campaigns/${c.id}/play/added`, { user: builder, body: { testers: [{ testerId: line!.testerId, emailAt: line!.emailAt }], added: false } });
    expect((await takeBack()).body.testers[0]!.state).toBe("to_add");
    await addAll(c.id);
    expect((await start(t, c, 0)).status).toBe(201);
    expect((await takeBack()).body.testers[0]!.state).toBe("invited");
  });

  it("shows an address to its tester and the builder of the campaign, to nobody else", async () => {
    const c = await live({ listed: true });
    const t = await makeTester(env.h);
    await enroll(env.h, t, c.id);
    const email = `only.${randomBytes(4).toString("hex")}@gmail.com`;
    await giveEmail(t, c.id, email);
    await addAll(c.id);
    await handIn(t, c, 0);
    const operator = await env.h.login("operator");
    const stranger = await env.h.login("builder");
    expect((await board(c.id)).testers[0]!.email).toBe(email);
    expect((await board(c.id, operator)).testers[0]!.email).toBeNull();
    expect((await call(env.h, "GET", `/api/campaigns/${c.id}/play`, { user: stranger })).status).toBe(403);
    expect((await call(env.h, "POST", `/api/campaigns/${c.id}/play/added`, { user: operator, body: { testers: [{ testerId: t.accountId, emailAt: new Date().toISOString() }] } })).status).toBe(403);
    const places = [`/api/campaigns/${c.id}`, `/api/campaigns/${c.id}/testers`, `/api/campaigns/${c.id}/review-queue`, `/api/campaigns/${c.id}/findings`, `/api/c/${c.slug}`, `/api/c/${c.slug}/report`, "/api/market"];
    for (const url of places) expect((await call(env.h, "GET", url, { user: builder })).raw, url).not.toContain(email);
    // Not in any table in the clear.
    const { rows } = await env.h.db.executeQuery<{ t: string }>({ sql: "SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'", parameters: [], query: { kind: "RawNode" }, queryId: { queryId: "tables" } } as never);
    for (const { t: table } of rows) {
      const hit = await env.h.db.executeQuery<{ n: string }>({ sql: `SELECT count(*) AS n FROM "${table}" x WHERE x::text ILIKE $1 OR x::text ILIKE $2`, parameters: [`%${email}%`, `%${Buffer.from(email).toString("hex")}%`], query: { kind: "RawNode" }, queryId: { queryId: table } } as never);
      expect(Number(hit.rows[0]!.n), table).toBe(0);
    }
  });

  it("deletes the addresses with the place, and 30 days after the campaign closed", async () => {
    const c = await live({ testers: 1 });
    const kept = () => env.h.db.selectFrom("tester_email").select("enrollment_id").where("campaign_id", "=", c.id).execute();
    await joined(c, "added");
    await passTime(env.h, c.id, 2 * DAY + HOUR);
    expect(await kept()).toHaveLength(1);
    const next = await joined(c);
    expect(await kept()).toHaveLength(0);
    await giveEmail(next, c.id, "last@gmail.com");
    await env.h.db.updateTable("campaign").set({ status: "closed", closed_at: new Date(Date.now() - 29 * DAY) }).where("id", "=", c.id).execute();
    await runEvidenceRetention(env.h.ctx, new Date());
    expect(await kept()).toHaveLength(1);
    await runEvidenceRetention(env.h.ctx, new Date(Date.now() + 2 * DAY));
    expect(await kept()).toHaveLength(0);
  });
});

// ---------- Places ----------

describe("places", () => {
  it("waits for the builder for as long as it takes, and for a tester only so long", async () => {
    const c = await live({ testers: 1 });
    const t = await joined(c, "email");
    await passTime(env.h, c.id, 5 * DAY);
    const other = await makeTester(env.h);
    expect(errorCode(await call(env.h, "POST", `/api/campaigns/${c.id}/enroll`, { user: other }))).toBe("campaign_full");
    await addAll(c.id);
    await passTime(env.h, c.id, 2 * DAY - HOUR);
    expect((await card(c.slug)).slotsLeft).toBe(0);
    await passTime(env.h, c.id, 2 * HOUR);
    expect((await card(c.slug)).slotsLeft).toBe(1);
    await enroll(env.h, other, c.id);
    expect(errorCode(await start(t, c, 0))).toBe("place_lost");
    // They had not begun, so they can come back while there is a place, and start with their account again.
    expect((await feed(other, c)).play!.state).toBe("needs_email");
    await passTime(env.h, c.id, DAY + HOUR);
    await enroll(env.h, t, c.id);
    expect((await feed(t, c)).play).toMatchObject({ state: "needs_email", email: null });
  });

  it("gives a place away after three days without a hand-in, and a broken run does not go on", async () => {
    const c = await live({ testers: 1 });
    const t = await joined(c, "added");
    await handIn(t, c, 0);
    await handIn(t, c, 1);
    await passTime(env.h, c.id, 3 * DAY - HOUR);
    expect((await card(c.slug)).slotsLeft).toBe(0);
    await passTime(env.h, c.id, 2 * HOUR);
    expect((await board(c.id)).testers[0]).toMatchObject({ place: "away", state: "testing" });
    // Nobody has taken it yet: the tester comes back and goes on.
    await handIn(t, c, 1);
    expect((await board(c.id)).testers[0]).toMatchObject({ place: "held", opens: 2 });
    await passTime(env.h, c.id, 3 * DAY + HOUR);
    await joined(c);
    expect((await board(c.id)).testers.map((x) => x.place).sort()).toEqual(["held", "left"]);
    await passTime(env.h, c.id, DAY + HOUR);
    const back = await call(env.h, "POST", `/api/campaigns/${c.id}/enroll`, { user: t });
    expect(errorCode(back)).toBe("run_over");
    const lost = (await call<TaskFeedDetailDto>(env.h, "GET", "/api/me/tasks", { user: t })).body.lost!;
    expect(lost.find((l) => l.campaignId === c.id)).toMatchObject({ final: "away" });
    expect((await card(c.slug, t)).place).toMatchObject({ state: "released", final: "away" });
  });

  it("does not run while the campaign is paused", async () => {
    const c = await live({ testers: 1 });
    const t = await joined(c, "added");
    await handIn(t, c, 0);
    await passTime(env.h, c.id, 2 * DAY);
    await pauseCampaign(env.h.ctx, c.id, null, new Date());
    await passTime(env.h, c.id, 2 * DAY);
    expect((await board(c.id)).testers[0]!.place).toBe("held");
    await resumeCampaign(env.h.ctx, c.id, new Date());
    await passTime(env.h, c.id, 2 * DAY);
    expect((await board(c.id)).testers[0]!.place).toBe("held");
    await passTime(env.h, c.id, DAY + HOUR);
    expect((await board(c.id)).testers[0]!.place).toBe("away");
  });

  it("closes the daily step when the first step is refused for good, but not days that have begun", async () => {
    const c = await live();
    const reject = async (id: string) => {
      const r = await call(env.h, "POST", `/api/submissions/${id}/reject`, { user: builder, body: { reason: "app_not_shown", note: "The picture shows another app." } });
      if (r.status !== 200) throw new Error(r.raw);
    };
    const [a, b] = [await joined(c, "added"), await joined(c, "added")];
    const first = await handIn(a, c, 0);
    await reject(first.body.id);
    // As long as they can appeal, nothing is lost.
    expect((await feed(a, c)).steps[1]!.blocked).toBeNull();
    const second = await handIn(b, c, 0);
    await handIn(b, c, 1);
    await reject(second.body.id);
    await passTime(env.h, c.id, DAY + HOUR);
    await env.h.db.updateTable("submission").set({ appeal_until: null }).where("campaign_id", "=", c.id).where("status", "=", "rejected").execute();
    expect((await feed(a, c)).steps[1]!.blocked).toBe("earlier_rejected");
    expect(errorCode(await start(a, c, 1))).toBe("play_earlier_rejected");
    expect((await start(b, c, 1)).status).toBe(201);
  });
});

// ---------- Money ----------

describe("money", () => {
  const costOf = (c: BuilderCampaignDto) => c.steps.reduce((a, s) => a + BigInt(s.payoutShannons) * BigInt(s.maxPerTester), 0n) + BigInt(Math.floor(0.5 / c.ckbUsdRate)) * CKB;

  it("takes only as many testers as the locked budget pays for to the end", async () => {
    const draft = await createDraft(env.h, builder, { ...PLAY, testers: 5, listed: true });
    const cost = costOf(draft);
    await fund(env.h, draft.id, cost * 2n + CKB);
    const c = (await call<BuilderCampaignDto>(env.h, "POST", `/api/campaigns/${draft.id}/publish`, { user: builder, body: { policyAttested: true } })).body;
    expect((await card(c.slug)).slotsLeft).toBe(2);
    expect((await board(c.id)).money).toMatchObject({ covers: 2, open: 5, missingShannons: (cost * 3n - CKB).toString() });
    const t = await joined(c, "added");
    await joined(c);
    const third = await makeTester(env.h);
    expect(errorCode(await call(env.h, "POST", `/api/campaigns/${c.id}/enroll`, { user: third }))).toBe("campaign_full");
    await handIn(t, c, 0);
    await handIn(t, c, 1);
    await approveAll(c.id);
    // What was paid is not owed any more.
    const b = await board(c.id);
    expect(BigInt(b.money.owedShannons)).toBe(cost * 2n - BigInt(c.steps[0]!.payoutShannons) - BigInt(c.steps[1]!.payoutShannons));
    expect(b.money.covers).toBe(0);
    await fund(env.h, c.id, cost);
    expect((await card(c.slug)).slotsLeft).toBe(1);
    await enroll(env.h, third, c.id);
  });

  it("lets somebody who stopped coming go before it says there is no money", async () => {
    const draft = await createDraft(env.h, builder, { ...PLAY, testers: 3 });
    const cost = costOf(draft);
    await fund(env.h, draft.id, cost * 2n + CKB);
    const c = (await call<BuilderCampaignDto>(env.h, "POST", `/api/campaigns/${draft.id}/publish`, { user: builder, body: { policyAttested: true } })).body;
    const [early, late] = [await joined(c), await joined(c)];
    await giveEmail(late, c.id, "stays@gmail.com");
    await passTime(env.h, c.id, DAY + HOUR);
    expect((await card(c.slug)).slotsLeft).toBe(1);
    await joined(c);
    const states = new Map((await board(c.id)).testers.map((t) => [t.testerId, t.place]));
    expect([states.get(early.accountId), states.get(late.accountId)]).toEqual(["left", "held"]);
  });

  /** A live run with `runs` whole runs locked, to the shannon, in `parts` holds. */
  async function paidFor(testers: number, runs: number, parts = 1) {
    const draft = await createDraft(env.h, builder, { ...PLAY, testers });
    const cost = costOf(draft);
    for (let i = 0; i < parts; i++) await fund(env.h, draft.id, (cost * BigInt(runs)) / BigInt(parts));
    const c = (await call<BuilderCampaignDto>(env.h, "POST", `/api/campaigns/${draft.id}/publish`, { user: builder, body: { policyAttested: true } })).body;
    return { c, cost };
  }
  const tranches = () => new TrancheService(env.h.db, env.h.hub, env.h.bus, env.h.ctx.box, env.h.payouts);
  /** What is left once everybody has earned all they can; below zero somebody's days would stop. */
  const spare = async (id: string) => (await campaignBudget(env.h.db, id)).available - (await playOwed(env.h.db, id, new Date()));
  const block = (c: { id: string }, t: Tester, method: "POST" | "DELETE" = "POST") => call(env.h, method, `/api/campaigns/${c.id}/testers/${t.accountId}/block`, { user: builder, ...(method === "POST" ? { body: {} } : {}) });
  const reject = (id: string) => call(env.h, "POST", `/api/submissions/${id}/reject`, { user: builder, body: { reason: "app_not_shown", note: "The picture shows another app." } });

  it("lets the builder lock what testers are still owed, also with every place taken and after the last day to join", async () => {
    const { c, cost } = await paidFor(3, 3, 3);
    for (let i = 0; i < 3; i++) await joined(c, "added");
    expect((await board(c.id)).money).toMatchObject({ open: 0, missingShannons: "0" });
    await expect(tranches().requestTranches(c.id, builder.accountId, 1)).rejects.toMatchObject({ code: "covered" });
    const lost = await env.h.db.selectFrom("tranche").select("id").where("campaign_id", "=", c.id).orderBy("idx").executeTakeFirstOrThrow();
    await env.h.db.updateTable("tranche").set({ status: "failed" }).where("id", "=", lost.id).execute();
    expect((await board(c.id)).money).toMatchObject({ open: 0, missingShannons: cost.toString() });
    await passTime(env.h, c.id, DAY);
    await env.h.db.updateTable("campaign").set({ closes_at: new Date(Date.now() - HOUR) }).where("id", "=", c.id).execute();
    expect((await board(c.id)).money).toMatchObject({ open: 0, missingShannons: cost.toString() });
    const [asked] = await tranches().requestTranches(c.id, builder.accountId, 1);
    expect(asked!.amount_shannons).toBeGreaterThanOrEqual(cost);
    // Asked for once is enough, but the page still says that the money is not there yet.
    expect((await board(c.id)).money).toMatchObject({ missingShannons: "0", waitingShannons: cost.toString() });
  });

  it("takes no late first step once the place and its money went to somebody else", async () => {
    const { c } = await paidFor(1, 1);
    const a = await joined(c, "added");
    await passTime(env.h, c.id, 2 * DAY - HOUR);
    const k = await claim(env.h, a, c.steps[0]!.id);
    await passTime(env.h, c.id, HOUR + 60_000);
    // Running, it keeps the place, on the builder's page as well as for whoever wants to join.
    expect((await board(c.id)).testers[0]!.place).toBe("held");
    expect((await card(c.slug)).slotsLeft).toBe(0);
    await passTime(env.h, c.id, 2 * HOUR);
    expect((await board(c.id)).testers[0]!.place).toBe("away");
    const late = async () => {
      const evidenceSha256 = await customEvidenceSha256(k.id, [{ id: "p1", type: "text", value: "Late." }]);
      const inv = testerInvoice(a, c.id, k.id, evidenceSha256, BigInt(c.steps[0]!.payoutShannons));
      return call(env.h, "POST", `/api/claims/${k.id}/submit`, { user: a, body: { evidenceSha256, payoutInvoice: inv.invoice, proofs: [{ id: "p1", text: "Late." }], form: {} } });
    };
    const b = await joined(c, "added");
    expect(errorCode(await late())).toBe("place_lost");
    expect(await spare(c.id)).toBe(0n);
    await handIn(b, c, 0);
  });

  it("asks for what is missing when a blocked tester is let in again after somebody took the money", async () => {
    const { c, cost } = await paidFor(2, 1);
    const a = await joined(c, "added");
    await block(c, a);
    // Nothing of theirs is open, so the place and the money are free, and nobody has to add them to the list.
    expect((await board(c.id)).testers[0]).toMatchObject({ place: "away", blocked: true });
    await joined(c, "added");
    await block(c, a, "DELETE");
    expect((await board(c.id)).money).toMatchObject({ open: 0, missingShannons: cost.toString() });
  });

  it("frees the place of a blocked tester who stops coming, on the page and for the next one", async () => {
    const c = await live({ testers: 1 });
    const t = await joined(c, "added");
    await handIn(t, c, 0);
    await handIn(t, c, 1);
    await approveAll(c.id);
    await block(c, t);
    // Days they began go on.
    await passTime(env.h, c.id, 2 * DAY);
    expect((await board(c.id)).testers[0]!.place).toBe("held");
    expect((await card(c.slug)).slotsLeft).toBe(0);
    await passTime(env.h, c.id, DAY + HOUR);
    expect((await board(c.id)).testers[0]!.place).toBe("away");
    expect((await card(c.slug)).slotsLeft).toBe(1);
    await joined(c);
  });

  it("keeps the place while a report about the app is open, on the page too, and gives three days after the answer", async () => {
    const c = await live({ testers: 1 });
    const t = await joined(c, "added");
    await handIn(t, c, 0);
    const k = await claim(env.h, t, c.steps[1]!.id);
    expect((await call(env.h, "POST", `/api/claims/${k.id}/problem`, { user: t, body: { kind: "error", note: "It closes at once." } })).status).toBeLessThan(300);
    await passTime(env.h, c.id, 5 * DAY);
    expect((await board(c.id)).testers[0]!.place).toBe("held");
    expect((await board(c.id)).money.open).toBe(0);
    expect((await card(c.slug)).slotsLeft).toBe(0);
    await env.h.db.updateTable("app_problem").set({ resolved_at: new Date() }).where("campaign_id", "=", c.id).execute();
    await passTime(env.h, c.id, 3 * DAY - HOUR);
    expect((await board(c.id)).testers[0]!.place).toBe("held");
    await passTime(env.h, c.id, 2 * HOUR);
    expect((await board(c.id)).testers[0]!.place).toBe("away");
  });

  it("owes nothing for days that cannot begin, and gives that place away", async () => {
    const c = await live({ testers: 1 });
    const t = await joined(c, "added");
    await reject((await handIn(t, c, 0)).body.id);
    expect((await board(c.id)).testers[0]!.place).toBe("held");
    await passTime(env.h, c.id, DAY + HOUR);
    await env.h.db.updateTable("submission").set({ appeal_until: null }).where("campaign_id", "=", c.id).execute();
    expect(await playOwed(env.h.db, c.id, new Date())).toBe(0n);
    expect((await board(c.id)).testers[0]).toMatchObject({ place: "away", shut: true });
    // Nobody tells them to start a step to keep it.
    expect((await feed(t, c)).campaign.place).toMatchObject({ state: "held", keptUntil: null });
    await joined(c);
    const back = await call(env.h, "POST", `/api/campaigns/${c.id}/enroll`, { user: t });
    expect(errorCode(back)).toBe("run_over");
    expect(back.raw).toContain("not approved");
    expect((await card(c.slug, t)).place).toMatchObject({ state: "released", final: "refused" });
  });

  it("takes a late appeal only with money for all it can lead to", async () => {
    const { c } = await paidFor(2, 2);
    const a = await joined(c, "added");
    await joined(c, "added");
    await handIn(a, c, 0);
    await approveAll(c.id);
    let refused = "";
    for (let d = 1; d <= PLAY_DAYS; d++) {
      const s = await handIn(a, c, 1);
      if (d === 3) {
        await reject(s.body.id);
        refused = s.body.id;
      } else await approveAll(c.id);
      await passTime(env.h, c.id, DAY);
      if (d === 5) await env.h.db.updateTable("submission").set({ appeal_until: null }).where("id", "=", refused).execute();
    }
    // The day and the bonus it would complete are free now. With somebody else's run on that money, the appeal is too late.
    const bonus = BigInt(Math.floor(0.5 / c.ckbUsdRate)) * CKB;
    const day = BigInt(c.steps[1]!.payoutShannons);
    expect(await spare(c.id)).toBeGreaterThanOrEqual(day + bonus);
    const appeal = () => call(env.h, "POST", `/api/submissions/${refused}/appeal`, { user: a, body: { note: "It is the app." } });
    const hold = await env.h.db.selectFrom("tranche").select(["id", "amount_shannons"]).where("campaign_id", "=", c.id).executeTakeFirstOrThrow();
    const free = await spare(c.id);
    await env.h.db.updateTable("tranche").set({ amount_shannons: hold.amount_shannons - (free - day) }).where("id", "=", hold.id).execute();
    expect(errorCode(await appeal())).toBe("budget_exhausted");
    expect((await env.h.db.selectFrom("submission").select("status").where("id", "=", refused).executeTakeFirstOrThrow()).status).toBe("rejected");
    await env.h.db.updateTable("tranche").set({ amount_shannons: hold.amount_shannons - (free - day - bonus) }).where("id", "=", hold.id).execute();
    expect((await appeal()).status).toBeLessThan(300);
    // All of it is set aside, once.
    expect(await spare(c.id)).toBe(0n);
  });

  it("does not let go of a hold somebody has just joined on", async () => {
    const { c } = await paidFor(1, 1);
    const hold = await env.h.db.selectFrom("tranche").select("id").where("campaign_id", "=", c.id).executeTakeFirstOrThrow();
    // The holds of the other tests have no real preimage, so the guard has to leave them alone.
    await env.h.db.updateTable("tranche").set({ settle_deadline_at: new Date(Date.now() + 365 * DAY) }).execute();
    await env.h.db.updateTable("tranche").set({ settle_deadline_at: new Date(Date.now() - 1000) }).where("id", "=", hold.id).execute();
    const service = tranches();
    // Somebody joins after the guard has looked at the money and before it lets go of the hold.
    const own = service as unknown as { hangUpIfAsleep: (t: unknown) => Promise<void> };
    const before = own.hangUpIfAsleep.bind(service);
    let came = false;
    own.hangUpIfAsleep = async (t) => {
      if (!came) await joined(c);
      came = true;
      await before(t);
    };
    await service.guardDeadlines();
    expect(came).toBe(true);
    expect((await env.h.db.selectFrom("tranche").select("status").where("id", "=", hold.id).executeTakeFirstOrThrow()).status).not.toBe("cancelled");
    expect(await spare(c.id)).toBeGreaterThanOrEqual(0n);
  });

  it("approves many at once, and leaves what was decided", async () => {
    const c = await live();
    const [a, b] = [await joined(c, "added"), await joined(c, "added")];
    const one = await handIn(a, c, 0);
    const two = await handIn(b, c, 0);
    await call(env.h, "POST", `/api/submissions/${one.body.id}/approve`, { user: builder });
    const other = await live();
    const foreign = await handIn(await joined(other, "added"), other, 0);
    const many = (user: User) => call<ApproveManyDto>(env.h, "POST", `/api/campaigns/${c.id}/approve`, { user, body: { submissionIds: [one.body.id, two.body.id, foreign.body.id] } });
    expect((await many(await env.h.login("builder"))).status).toBe(403);
    expect((await many(builder)).body).toEqual({ approved: 1, skipped: 2 });
    expect(await waitingIds(other.id)).toEqual([foreign.body.id]);
  });
});

// ---------- The whole story ----------

describe("a whole run", () => {
  it("brings 12 testers through 14 days, with one who drops out, holds that run out, and money to the last bonus", { timeout: 240_000 }, async () => {
    const node = `02${randomBytes(32).toString("hex")}`;
    const owner = await env.h.login("builder");
    await registerNode(env.h.db, owner.accountId, node, `ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsq${randomBytes(20).toString("hex")}`);
    const tranches = new TrancheService(env.h.db, env.h.hub, env.h.bus, env.h.ctx.box, env.h.payouts);
    // The holds of the tests above have no real preimage: they are not this service's to settle.
    await env.h.db.updateTable("tranche").set({ settle_deadline_at: new Date(Date.now() + 365 * DAY) }).execute();
    env.h.payouts.setGuard(tranches);
    env.h.ctx.funding = tranches;
    const before = builder;
    builder = owner;
    try {
      const lock = async () => {
        for (const t of await env.h.db.selectFrom("tranche").selectAll().where("campaign_id", "=", c.id).where("status", "=", "requested").execute()) env.h.hub.receiveHold(t.payment_hash, node, Number(t.final_expiry_delta_ms) + 4 * HOUR);
        await tranches.watch();
      };
      let c = await createDraft(env.h, owner, { ...PLAY, testers: 12 });
      await tranches.requestTranches(c.id, owner.accountId, 3);
      await lock();
      c = (await call<BuilderCampaignDto>(env.h, "POST", `/api/campaigns/${c.id}/publish`, { user: owner, body: { policyAttested: true } })).body;

      /** What has to hold on every single day: the money for everybody's remaining days is there. */
      const covered = async () => {
        const [b, owed] = [await campaignBudget(env.h.db, c.id), await playOwed(env.h.db, c.id, new Date())];
        expect(b.available >= owed, `${b.available} for ${owed}`).toBe(true);
      };
      const work = async (testers: Tester[]) => {
        for (const t of testers) await handIn(t, c, 1);
        await covered();
        await approveAll(c.id);
        await env.h.payouts.settle(20_000);
        await tranches.flush();
        await tranches.guardDeadlines();
        await tranches.watch();
        await covered();
      };

      const testers: Tester[] = [];
      for (let i = 0; i < 12; i++) testers.push(await joined(c, "email"));
      await addAll(c.id);
      for (const t of testers) await handIn(t, c, 0);
      await approveAll(c.id);
      expect(await board(c.id)).toMatchObject({ inTest: 12, finished: 0, money: { covers: 0, open: 0, missingShannons: "0" } });

      const [quitter, ...rest] = testers;
      let going = testers;
      let replacement: Tester | null = null;
      for (let day = 1; day <= 14; day++) {
        if (day === 5) going = rest;
        await work(going);
        const b = await board(c.id);
        if (day === 7) {
          // Three days without the one who left: a replacement costs a whole run again, more than the days they left over.
          expect(b).toMatchObject({ inTest: 11, readyAt: null, money: { covers: 0, open: 1 } });
          const missing = BigInt(b.money.missingShannons);
          expect(missing > 0n && missing < BigInt(b.money.perRunShannons)).toBe(true);
          const late = await makeTester(env.h);
          expect(errorCode(await call(env.h, "POST", `/api/campaigns/${c.id}/enroll`, { user: late }))).toBe("campaign_full");
          const [asked] = await tranches.requestTranches(c.id, owner.accountId, 1);
          // Only what is missing, not another third of the campaign.
          expect(asked!.amount_shannons - missing < 2n * CKB).toBe(true);
          await expect(tranches.requestTranches(c.id, owner.accountId, 1)).rejects.toMatchObject({ code: "covered" });
          await lock();
          await enroll(env.h, late, c.id);
          await giveEmail(late, c.id, "replacement@gmail.com");
          await addAll(c.id);
          await handIn(late, c, 0);
          await handIn(late, c, 1);
          replacement = late;
          going = [...rest, late];
          await covered();
        }
        await passTime(env.h, c.id, DAY);
      }
      // Every hold of the first day ran out in between: what testers were still owed was collected, nothing was let go.
      const holds = await env.h.db.selectFrom("tranche").selectAll().where("campaign_id", "=", c.id).orderBy("idx").execute();
      expect(holds.slice(0, 3).map((t) => t.status)).toEqual(["settled", "settled", "settled"]);
      expect(await board(c.id)).toMatchObject({ inTest: 12, finished: 11 });

      for (let day = 9; day <= 14; day++) {
        await work([replacement!]);
        await passTime(env.h, c.id, DAY);
      }
      const end = await board(c.id);
      expect(end).toMatchObject({ inTest: 12, finished: 12 });
      expect(end.facts).toMatchObject({ optedIn: 13, opens: 11 * 14 + 14 + 4 });
      expect(end.testers.filter((t) => t.state === "done")).toHaveLength(12);

      // The last ones wait two seconds for the hold they are paid from.
      await expect.poll(async () => (await env.h.payouts.settle(5_000), (await env.h.db.selectFrom("payout").select("id").where("campaign_id", "=", c.id).where("status", "=", "ready").execute()).length), { timeout: 20_000 }).toBe(0);
      const paid = await env.h.db.selectFrom("payout").select(["kind", "status", "payee_account_id"]).where("campaign_id", "=", c.id).execute();
      // A bonus needs an invoice from the tester's own wallet, which these testers do not have open.
      expect(paid.filter((p) => p.status !== "paid" && !(p.kind === "bonus" && p.status === "needs_invoice"))).toEqual([]);
      expect(paid.filter((p) => p.kind === "bonus")).toHaveLength(12);
      expect(paid.filter((p) => p.payee_account_id === quitter!.accountId)).toHaveLength(5);

      // The builder closes it, and what the one who left did not earn comes back.
      const budget = await campaignBudget(env.h.db, c.id);
      await call(env.h, "POST", `/api/campaigns/${c.id}/close`, { user: owner });
      expect((await runCampaignCloser(env.h.ctx, new Date())).closed).toContain(c.id);
      const refund = await env.h.db.selectFrom("payout").select("amount_shannons").where("campaign_id", "=", c.id).where("kind", "=", "refund").executeTakeFirstOrThrow();
      expect(refund.amount_shannons).toBe(budget.available);
    } finally {
      builder = before;
      env.h.payouts.setGuard(null as never);
    }
  });

  it("does not end on somebody who is doing the first step, and not for ever because of them", async () => {
    const c = await live({ testers: 1 });
    const t = await joined(c, "email");
    await passTime(env.h, c.id, (PLAY_JOIN_DAYS - 1) * DAY);
    await addAll(c.id);
    await passTime(env.h, c.id, 2 * DAY - HOUR);
    await claim(env.h, t, c.steps[0]!.id);
    await passTime(env.h, c.id, HOUR + 60_000);
    expect(await endDueCampaigns(env.h.ctx, new Date())).not.toContain(c.id);
    await passTime(env.h, c.id, 2 * HOUR);
    // A new try after the time to join is over keeps nothing open.
    await claim(env.h, t, c.steps[0]!.id);
    expect(await endDueCampaigns(env.h.ctx, new Date())).toContain(c.id);
  });

  it("does not take back somebody whose days began and ran on, with nothing handed in", async () => {
    const c = await live({ testers: 1, steps: [STEPS[1]!] });
    const t = await joined(c, "added");
    await start(t, c, 0);
    await passTime(env.h, c.id, 4 * DAY);
    const other = await joined(c);
    expect(errorCode(await call(env.h, "POST", `/api/campaigns/${c.id}/enroll`, { user: t }))).toBe("run_over");
    expect((await feed(other, c)).play!.state).toBe("needs_email");
  });

  it("lets everybody who joined in time finish, and then ends by itself", async () => {
    const c = await live({ testers: 2 });
    const t = await joined(c, "email");
    await passTime(env.h, c.id, (PLAY_JOIN_DAYS - 1) * DAY);
    await addAll(c.id);
    await handIn(t, c, 0);
    await handIn(t, c, 1);
    await passTime(env.h, c.id, 2 * DAY);
    // The last day to join is over: nobody new, and no end while a tester has days left.
    expect(errorCode(await call(env.h, "POST", `/api/campaigns/${c.id}/enroll`, { user: await makeTester(env.h) }))).toBe("not_live");
    expect(await endDueCampaigns(env.h.ctx, new Date())).not.toContain(c.id);
    for (let i = 0; i < 6; i++) {
      await handIn(t, c, 1);
      await passTime(env.h, c.id, 2 * DAY);
      expect(await endDueCampaigns(env.h.ctx, new Date())).not.toContain(c.id);
    }
    expect((await playPlaces(env.h.db, [c.id], new Date()))[0]!.standing.state).toBe("done");
    // Three days for the builder to apply for production while everybody is still in the test.
    await passTime(env.h, c.id, 2 * DAY);
    expect(await endDueCampaigns(env.h.ctx, new Date())).not.toContain(c.id);
    await passTime(env.h, c.id, 2 * DAY);
    expect(await endDueCampaigns(env.h.ctx, new Date())).toContain(c.id);
  });
});

// ---------- Reminders ----------

describe("reminders", () => {
  const on = async (u: User) => {
    const r = await call(env.h, "POST", "/api/me/push", { user: u, body: { endpoint: `https://fcm.googleapis.com/fcm/send/${randomBytes(12).toString("hex")}`, keys: { p256dh: "B".repeat(87), auth: "a".repeat(22) } } });
    if (r.status !== 204) throw new Error(r.raw);
  };
  const titles = async () => {
    sent.length = 0;
    await runReminders(env.h.ctx, new Date());
    return sent.map((m) => m.title);
  };

  it("tells each side when it is their turn, once", async () => {
    const owner = await env.h.login("builder");
    const c = await liveCampaign(env.h, owner, { ...PLAY, testers: 1 });
    await on(owner);
    const t = await makeTester(env.h);
    await on(t);
    await enroll(env.h, t, c.id);
    expect(await titles()).toEqual([]);
    await giveEmail(t, c.id, "turns@gmail.com");
    expect(await titles()).toEqual(["A tester waits to be added to your test"]);
    expect(await titles()).toEqual([]);
    const [line] = (await board(c.id, owner)).testers;
    await call(env.h, "POST", `/api/campaigns/${c.id}/play/added`, { user: owner, body: { testers: [{ testerId: line!.testerId, emailAt: line!.emailAt }] } });
    expect(await titles()).toEqual(["You are on the test's list"]);
    await handIn(t, c, 0);
    await handIn(t, c, 1);
    await env.h.db.updateTable("submission").set({ status: "approved", review_due_at: null }).where("campaign_id", "=", c.id).execute();
    await env.h.db.updateTable("reminder").set({ sent_at: new Date(Date.now() - 5 * DAY) }).where("ref", "like", `%${c.id}%`).execute();
    await passTime(env.h, c.id, 2 * DAY + HOUR);
    expect((await titles()).sort()).toEqual(["Day 3 is open", "Open the app today to keep your place"]);
    await passTime(env.h, c.id, DAY);
    expect(await titles()).toContain("A tester stopped coming");
    await enroll(env.h, await makeTester(env.h), c.id);
    expect(await titles()).toEqual(["Your place went to somebody else"]);
    expect(sent[0]).toMatchObject({ url: "/campaigns" });
  });

  it("asks nobody to add a tester the builder has blocked, and does not send that tester to the test", async () => {
    const owner = await env.h.login("builder");
    const c = await liveCampaign(env.h, owner, { ...PLAY, testers: 2 });
    await on(owner);
    const [waits, added] = [await makeTester(env.h), await makeTester(env.h)];
    await on(added);
    for (const [i, t] of [waits, added].entries()) {
      await enroll(env.h, t, c.id);
      await giveEmail(t, c.id, `blocked${i}@gmail.com`);
    }
    const line = (await board(c.id, owner)).testers.find((t) => t.testerId === added.accountId)!;
    await call(env.h, "POST", `/api/campaigns/${c.id}/play/added`, { user: owner, body: { testers: [{ testerId: line.testerId, emailAt: line.emailAt }] } });
    for (const t of [waits, added]) await call(env.h, "POST", `/api/campaigns/${c.id}/testers/${t.accountId}/block`, { user: owner, body: {} });
    expect(await titles()).toEqual([]);
  });
});
