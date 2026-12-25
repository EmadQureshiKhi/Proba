/** The public list of campaigns: what is on it, tags, reports that something is wrong, and what operators do about both. */
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  MARKET_PAGE,
  MAX_TAGS,
  MarketQuery,
  STEP_RULES,
  SUGGESTED_TAGS,
  checkStepPolicy,
  deviceOf,
  marketPage,
  proofTypesOf,
  tagProblem,
  tagSlug,
  toTag,
  toTags,
  type BuilderCampaignDto,
  type CreateCampaignBody,
  type MarketCampaignDto,
  type MarketDto,
  type OperatorAction,
  type OpsCampaignsDto,
  type OpsOverviewDto,
  type OpsTagDto,
  type PublicCampaignDto,
  type StatsDto,
  type StepInput,
  type SubmissionDetailDto,
} from "@proba/shared";
import { ALL_ROUTES, CKB, call, claim, createDraft, enroll, errorCode, fakeWebm, fund, liveCampaign, makeTester, recordAndSubmit, setup, stepOf, testerInvoice, upload, type Res, type TestEnv, type Tester, type User } from "./fixtures.js";
import { mcpRoutes } from "../src/http/routes/mcp.js";
import { computeStats } from "../src/http/routes/stats.js";
import { forgetVisitors } from "../src/services/moderation.js";
import { setTags } from "../src/services/tags.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

let env: TestEnv;
let builder: User;
let operator: User;
beforeAll(async () => {
  env = await setup({ routes: [...ALL_ROUTES, mcpRoutes] });
  operator = await env.h.login("operator");
});
beforeEach(async () => {
  builder = await env.h.login("builder", "Harbor Labs");
});
afterAll(async () => env.close());

const db = () => env.h.db;
const ago = (ms: number) => new Date(Date.now() - ms);
/** The list is read at most every few seconds; a change of a campaign reads it again. */
const changed = () => env.h.ctx.bus.publish({ type: "campaign.updated", campaignId: "test" });
async function list(query = "", user?: User): Promise<MarketDto> {
  changed();
  const r = await call<MarketDto>(env.h, "GET", `/api/market${query ? `?${query}` : ""}`, { user });
  expect(r.status).toBe(200);
  return r.body;
}
const onList = async (c: { id: string }, user?: User) => (await list(`q=${mark}`, user)).campaigns.some((x) => x.id === c.id);
const mark = `m${randomBytes(4).toString("hex")}`;
/** Live and on the list, with a word only this file's campaigns have. */
const open = (body: Partial<CreateCampaignBody> = {}, amount?: bigint, by: User = builder) => liveCampaign(env.h, by, { listed: true, title: `Lantern ${mark}`, ...body }, amount);
const patch = (c: { id: string }, body: unknown, user: User = builder) => call<BuilderCampaignDto>(env.h, "PATCH", `/api/campaigns/${c.id}`, { user, body });
const own = (c: { id: string }) => call<BuilderCampaignDto>(env.h, "GET", `/api/campaigns/${c.id}`, { user: builder });
const card = async (c: { slug: string }) => (await call<PublicCampaignDto>(env.h, "GET", `/api/c/${c.slug}`)).body;
const labels = (c: { tags?: Array<{ label: string }> }) => c.tags?.map((t) => t.label);
const message = (r: Res<unknown>) => (r.body as { error?: { message?: string } }).error?.message ?? "";
async function joined(c: { id: string }): Promise<Tester> {
  const t = await makeTester(env.h);
  await enroll(env.h, t, c.id);
  return t;
}
const custom = (patchStep: Partial<StepInput["custom"]> = {}, step: Partial<StepInput> = {}): StepInput => ({
  kind: "custom",
  title: "Say what you saw",
  instructions: "Open the app and look around for a minute.",
  priceUsd: 0.5,
  maxPerTester: 1,
  custom: { proofs: [{ id: "p1", type: "text", label: "What did you see?", format: "free" }], doneRule: "Two sentences about the first screen.", review: "builder", reviewWindowS: 86_400, claimWindowS: 7200, device: "any", daily: false, ...patchStep },
  ...step,
});

describe("tags", () => {
  it("are one tag however they are written", () => {
    for (const raw of ["CKB", "ckb", " Nervos ", "#nervos", "NERVOS CKB"]) expect(toTag(raw)).toEqual({ slug: "ckb", label: "CKB" });
    expect(toTag("rgb++")).toEqual({ slug: "rgbpp", label: "RGB++" });
    expect(toTag("Play Store")).toEqual({ slug: "google-play", label: "Google Play" });
    expect(toTag("  Yoga   classes ")).toEqual({ slug: "yoga-classes", label: "Yoga classes" });
    expect(toTag("Ünïcode Café")).toEqual({ slug: "ünïcode-café", label: "Ünïcode Café" });
    expect(toTags(["nervos", "Yoga", "ckb", "yoga!", ""])).toEqual([{ slug: "ckb", label: "CKB" }, { slug: "yoga", label: "Yoga" }]);
  });

  it("have one name each among Proba's own", () => {
    const names = SUGGESTED_TAGS.flatMap((t) => [t.slug, ...(t.also ?? [])]);
    expect(new Set(names).size).toBe(names.length);
    for (const t of SUGGESTED_TAGS) {
      expect(toTag(t.label)).toEqual({ slug: t.slug, label: t.label });
      expect(tagProblem(t.label)).toBeNull();
    }
  });

  it("say why one cannot be used", () => {
    for (const ok of ["Yoga", "2048 game", "日本語", "Web3", "学習"]) expect(tagProblem(ok), ok).toBeNull();
    for (const bad of ["", "a", "!!", "2024", "x".repeat(25)]) expect(tagProblem(bad), bad).toMatch(/^A tag/);
    for (const bad of ["5 star review", "follow us", "upvote"]) expect(tagProblem(bad), bad).toMatch(/not a tag Proba allows/);
  });

  it("cannot hide a word behind characters that show nothing", () => {
    for (const hidden of ["ra\u200bting", "rat\u00ading", "\u202erating", "rating\ufe0f", "\u2060#rating"]) {
      expect(toTag(hidden).label, JSON.stringify(hidden)).toBe("rating");
      expect(tagProblem(hidden)).toMatch(/not a tag Proba allows/);
    }
    expect(checkStepPolicy({ instructions: "Leave a re\u200bview for us" })).toHaveLength(1);
    expect(checkStepPolicy({ instructions: "Send us your pass\u00adword" })).toHaveLength(1);
  });

  it("stay different words in scripts that write vowels as signs", () => {
    expect(new Set(["กิน", "กัน", "खेल", "खोल"].map(tagSlug)).size).toBe(4);
    expect(toTag("เกม").label).toBe("เกม");
  });

  it("are kept with the campaign, in the builder's order", async () => {
    const c = await createDraft(env.h, builder, { tags: ["yoga", "nervos", "#CKB", "Google play"] });
    expect(labels(c)).toEqual(["yoga", "CKB", "Google Play"]);
    expect(c.listed).toBe(false);
    const r = await patch(c, { tags: ["Game", "Yoga"], listed: true });
    // An own tag keeps the spelling it was first written in.
    expect([labels(r.body), r.body.listed]).toEqual([["Game", "yoga"], true]);
    expect(labels((await patch(c, { title: "Another name" })).body)).toEqual(["Game", "yoga"]);
    expect(labels((await patch(c, { tags: [] })).body)).toEqual([]);
  });

  it("are refused with a reason, and nothing is saved", async () => {
    const c = await createDraft(env.h, builder, { tags: ["Game"] });
    const six = await patch(c, { tags: ["one", "two", "three", "four", "five", "six"], title: "Changed" });
    expect([errorCode(six), message(six)]).toEqual(["too_many_tags", `A campaign has at most ${MAX_TAGS} tags.`]);
    expect(errorCode(await patch(c, { tags: ["leave a review"] }))).toBe("bad_tag");
    expect(errorCode(await call(env.h, "POST", "/api/campaigns", { user: builder, body: { template: "validation_pack", title: "Acme", appUrl: "https://a.example", testers: 3, tags: ["rate us 5 stars"] } }))).toBe("bad_tag");
    expect((await patch(c, { tags: ["x".repeat(61)] })).status).toBe(400);
    const now = (await own(c)).body;
    expect([now.title, labels(now)]).toEqual(["Acme wallet beta", ["Game"]]);
  });

  it("can be new ones in many campaigns at the same moment", async () => {
    const tags = Array.from({ length: 5 }, () => `t${randomBytes(4).toString("hex")}x`);
    const res = await Promise.all(Array.from({ length: 8 }, (_, i) => createDraft(env.h, builder, { tags: i % 2 ? tags : [...tags].reverse() })));
    expect(res.every((c) => c.tags?.length === 5)).toBe(true);
  });
});

describe("listed or by link only", () => {
  it("starts by link only, unless the builder says otherwise", async () => {
    const [quiet, shown] = [await liveCampaign(env.h, builder, { title: `Quiet ${mark}` }), await open()];
    expect([quiet.listed, shown.listed]).toEqual([false, true]);
    expect([await onList(quiet), await onList(shown)]).toEqual([false, true]);
    // By its link everything works as before.
    expect((await card(quiet)).status).toBe("live");
    expect((await call(env.h, "POST", `/api/campaigns/${quiet.id}/enroll`, { user: await makeTester(env.h) })).status).toBe(201);
  });

  it("changes while the budget is locked, without letting go of it", async () => {
    const c = await createDraft(env.h, builder);
    await fund(env.h, c.id);
    const r = await patch(c, { listed: true, tags: ["Game"] });
    expect([r.status, r.body.status, r.body.listed, labels(r.body)]).toEqual([200, "funding", true, ["Game"]]);
    expect(r.body.tranches.map((t) => t.status)).toEqual(["received"]);
    const both = await patch(c, { listed: false, title: "New name" });
    expect(errorCode(both)).toBe("funding");
    expect((await own(c)).body).toMatchObject({ listed: true, title: "Acme wallet beta" });
  });

  it("changes while it is live, together with the wording, and is on the ledger", async () => {
    const c = await liveCampaign(env.h, builder, { title: `Live ${mark}` });
    await joined(c);
    const r = await patch(c, { listed: true, tags: ["fiber"], title: `Renamed ${mark}` });
    expect([r.status, r.body.listed, r.body.title, labels(r.body)]).toEqual([200, true, `Renamed ${mark}`, ["Fiber"]]);
    expect(await onList(c)).toBe(true);
    expect((await patch(c, { listed: true, tags: ["Fiber network"] })).status).toBe(200);
    const events = await db().selectFrom("ledger_event").select(["type", "data"]).where("campaign_id", "=", c.id).where("type", "=", "campaign.listing").execute();
    expect(events.map((e) => e.data)).toEqual([{ listed: true, tags: ["fiber"], minApproved: 0 }]);
    // Prices stay locked, and then nothing of the request is kept.
    expect(errorCode(await patch(c, { listed: false, testers: 99 }))).toBe("live_locked");
    expect((await own(c)).body.listed).toBe(true);
    await patch(c, { listed: false });
    expect(await onList(c)).toBe(false);
    expect((await patch(c, { listed: true }, await env.h.login("builder"))).status).toBe(403);
  });

  it("changes on the demo clock too, where only that is sent", async () => {
    const c = await liveCampaign(env.h, builder, { title: `Fast ${mark}`, demoClock: true });
    const r = await patch(c, { listed: true, tags: ["Game"] });
    expect([r.status, r.body.listed, labels(r.body), r.body.demo]).toEqual([200, true, ["Game"], true]);
    expect(errorCode(await patch(c, { listed: false, demoClock: false }))).toBe("live_locked");
  });

  it("does not change once the campaign closes", async () => {
    const c = await open();
    expect((await call(env.h, "POST", `/api/campaigns/${c.id}/close`, { user: builder })).status).toBe(200);
    expect(errorCode(await patch(c, { listed: false }))).toBe("not_draft");
    expect(await onList(c)).toBe(false);
  });

  it("is not given away by the landing page while it runs", async () => {
    const [quiet, shown] = [await liveCampaign(env.h, builder, { title: `Secret ${mark}` }), await open()];
    for (const c of [quiet, shown]) {
      const s = await recordAndSubmit(env.h, await joined(c), c, stepOf(c, "first_run"));
      await call(env.h, "POST", `/api/submissions/${s.res.body.id}/approve`, { user: builder });
    }
    await env.h.payouts.settle(10_000);
    // The builder's own step title could name the app as well.
    expect((await computeStats(env.h.ctx)).recent.slice(0, 2).find((r) => !r.reportSlug)?.stepTitle).toBe(STEP_RULES.first_run.label);
    const recent = async (): Promise<StatsDto["recent"]> => (await computeStats(env.h.ctx)).recent.slice(0, 2);
    expect((await recent()).map((r) => [r.reportSlug, r.campaignTitle]).sort()).toEqual([[null, null], [shown.slug, shown.title]].sort());
    await db().updateTable("campaign").set({ status: "closed", closed_at: new Date() }).where("id", "=", quiet.id).execute();
    expect((await recent()).map((r) => r.reportSlug).sort()).toEqual([quiet.slug, shown.slug].sort());
    // What an operator took down is not advertised either, also once it is closed.
    await db().updateTable("campaign").set({ stopped_at: new Date() }).where("id", "=", quiet.id).execute();
    await db().updateTable("campaign").set({ hidden_at: new Date() }).where("id", "=", shown.id).execute();
    expect((await recent()).map((r) => [r.reportSlug, r.campaignTitle])).toEqual([[null, null], [null, null]]);
  });
});

describe("the public list", () => {
  it("shows what a tester needs to choose", async () => {
    const c = await open({ appUrl: "https://www.lantern.example/play?ref=1", testers: 4, tags: ["game", "Yoga"] });
    const found = (await list(`q=${mark}&tag=yoga`)).campaigns[0]!;
    expect(found).toMatchObject({ id: c.id, slug: c.slug, title: c.title, builderName: "Harbor Labs", appHost: "lantern.example", groups: ["games"], slotsLeft: 4, testerCap: 4, joined: false, demo: false, device: "any", proofs: ["recording"], perTesterUsd: c.steps.reduce((n, s) => n + s.priceUsd * s.maxPerTester, 0) });
    expect(found.perTesterShannons).toBe(c.steps.reduce((n, s) => n + BigInt(s.payoutShannons) * BigInt(s.maxPerTester), 0n).toString());
    expect(found.steps.map((s) => s.title)).toEqual(c.steps.map((s) => s.title));
    expect(Object.keys(found)).not.toContain("builderId");
  });

  it("has only campaigns somebody could start in and be paid", async () => {
    const c = await open({ testers: 1 });
    expect(await onList(c)).toBe(true);
    const set = (v: Record<string, unknown>) => db().updateTable("campaign").set(v).where("id", "=", c.id).execute();
    await set({ paused_at: new Date() });
    expect(await onList(c)).toBe(false);
    await set({ paused_at: null, closes_at: ago(1000) });
    expect(await onList(c)).toBe(false);
    await set({ closes_at: new Date(Date.now() + DAY), hidden_at: new Date(), hidden_note: "x" });
    expect(await onList(c)).toBe(false);
    await set({ hidden_at: null, hidden_note: null });
    const t = await joined(c);
    expect(await onList(c)).toBe(false);
    // Unused for a day: somebody else can take that place.
    await db().updateTable("enrollment").set({ active_since: ago(25 * HOUR) }).where("campaign_id", "=", c.id).execute();
    expect(await onList(c)).toBe(true);
    await claim(env.h, t, stepOf(c, "first_run").id);
    expect(await onList(c)).toBe(false);
    expect(await onList(await createDraft(env.h, builder, { listed: true, title: `Draft ${mark}` }))).toBe(false);
  });

  it("leaves out a campaign whose money is reserved, until some is free again", async () => {
    const c = await open({ testers: 5, template: "custom", durationDays: 3, steps: [custom()] });
    const price = BigInt(c.steps[0]!.payoutShannons);
    await db().updateTable("tranche").set({ amount_shannons: price + price / 2n }).where("campaign_id", "=", c.id).execute();
    expect(await onList(c)).toBe(true);
    const k = await claim(env.h, await joined(c), c.steps[0]!.id);
    expect(await onList(c)).toBe(false);
    await db().updateTable("claim").set({ status: "expired" }).where("id", "=", k.id).execute();
    expect(await onList(c)).toBe(true);
  });

  it("does not count on a bug somebody else has to find first", async () => {
    const c = await open({ template: "bug_bash", testers: 5 });
    const bug = BigInt(stepOf(c, "bug_report").payoutShannons);
    const repro = BigInt(stepOf(c, "reproduction").payoutShannons);
    const first = c.steps.filter((s) => s.kind !== "reproduction").map((s) => BigInt(s.payoutShannons)).reduce((a, b) => (b < a ? b : a));
    expect(repro).toBeLessThan(bug);
    await db().updateTable("tranche").set({ amount_shannons: repro < first ? repro : first - 1n }).where("campaign_id", "=", c.id).execute();
    expect(await onList(c)).toBe(false);
  });

  it("knows what the viewer joined and who takes no steps from them", async () => {
    const [a, b] = [await open(), await open()];
    const t = await joined(a);
    const seen = (await list(`q=${mark}`, t)).campaigns;
    expect([a, b].map((c) => seen.find((x) => x.id === c.id)?.joined)).toEqual([true, false]);
    expect((await list(`q=${mark}`)).campaigns.every((x) => !x.joined)).toBe(true);
    await call(env.h, "POST", `/api/campaigns/${a.id}/testers/${t.accountId}/block`, { user: builder, body: {} });
    expect([await onList(b, t), await onList(b)]).toEqual([false, true]);
  });

  it("is a little behind at most, and at once after a change", async () => {
    const c = await open();
    const q = () => call<MarketDto>(env.h, "GET", `/api/market?q=${mark}`).then((r) => r.body.campaigns.some((x) => x.id === c.id));
    expect(await q()).toBe(true);
    await db().updateTable("campaign").set({ listed: false }).where("id", "=", c.id).execute();
    expect(await q()).toBe(true);
    changed();
    expect(await q()).toBe(false);
  });

  it("opens with filters that mean nothing", async () => {
    const all = await list();
    const odd = await list("sort=best&proof=dance&min=lots&offset=-4&device=fridge&group=&q=");
    expect(odd.total).toBe(all.total);
  });

  it("is there for agents too", async () => {
    const c = await open({ tags: ["fiber"] });
    changed();
    const r = await call<{ result: { content: Array<{ text: string }> } }>(env.h, "POST", "/api/mcp", { headers: { accept: "application/json, text/event-stream" }, body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "find_campaigns", arguments: { q: mark, tag: "fiber" } } } });
    const found = JSON.parse(r.body.result.content[0]!.text) as MarketDto;
    expect(found.campaigns.map((x) => x.id)).toContain(c.id);
  });
});

describe("filters and sorting", () => {
  const make = (i: number, p: Partial<MarketCampaignDto> = {}): MarketCampaignDto => ({
    id: `id-${String(i).padStart(3, "0")}`, slug: `s-${i}`, title: `Campaign ${i}`, builderName: "Harbor Labs", appHost: "app.example", tags: [], groups: [], publishedAt: new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString(), closesAt: null,
    slotsLeft: 1, testerCap: 5, perTesterShannons: "1", ckbUsdRate: 1, perTesterUsd: 1, steps: [{ title: "First run", kind: "first_run" }], proofs: ["recording"], device: "any", demo: false, sampleMerchant: false, practice: false, joined: false, minApproved: 0, fits: true, ...p,
  });
  const q = (v: Record<string, unknown> = {}) => MarketQuery.parse(v);
  const ids = (all: MarketCampaignDto[], v: Record<string, unknown>) => marketPage(all, q(v)).campaigns.map((c) => Number(c.slug.slice(2)));
  const ckb = { slug: "ckb", label: "CKB" };
  const yoga = { slug: "yoga", label: "Yoga" };
  const all = [
    make(1, { tags: [ckb], groups: ["blockchain"], perTesterUsd: 3, slotsLeft: 2, device: "phone", closesAt: "2026-12-30T00:00:00Z" }),
    make(2, { tags: [yoga], perTesterUsd: 1, slotsLeft: 9, device: "desktop", proofs: ["payment", "text"], title: "Lantern Café", closesAt: "2026-12-25T00:00:00Z" }),
    make(3, { tags: [ckb, yoga], groups: ["blockchain", "games"], perTesterUsd: 3, device: "both", steps: [{ title: "Reach level three", kind: "custom" }] }),
    make(4, { perTesterUsd: 0.4, proofs: ["screenshot"] }),
  ];

  it("find by category, tag, proof, device, pay and words", () => {
    expect(ids(all, {})).toEqual([4, 3, 2, 1]);
    // Proba's own campaigns come after the builders'.
    expect(ids([...all, make(9, { practice: true })], {})).toEqual([4, 3, 2, 1, 9]);
    expect(ids(all, { group: "blockchain" })).toEqual([3, 1]);
    expect(ids(all, { tag: "nervos" })).toEqual([3, 1]);
    expect(ids(all, { tag: "yoga,ckb" })).toEqual([3, 2, 1]);
    // Written the way it is shown, as an agent would.
    for (const tag of ["CKB", "#ckb", " Nervos CKB "]) expect(ids(all, { tag }), tag).toEqual([3, 1]);
    expect(ids(all, { tag: "Yoga, Game" })).toEqual([3, 2]);
    expect(ids(all, { proof: "payment" })).toEqual([2]);
    // Whoever has only a phone cannot finish a campaign that also needs a computer.
    expect(ids(all, { device: "phone" })).toEqual([4, 1]);
    expect(ids(all, { device: "desktop" })).toEqual([4, 2]);
    expect(ids(all, { min: 3 })).toEqual([3, 1]);
    expect(ids(all, { q: "LEVEL three" })).toEqual([3]);
    expect(ids(all, { q: "yoga café" })).toEqual([2]);
    expect(ids(all, { q: "ckb", min: 1, device: "phone" })).toEqual([1]);
    expect(ids(all, { q: "nothing like it" })).toEqual([]);
  });

  it("sort by pay, places and the end, the newest first where they are equal", () => {
    expect(ids(all, { sort: "pay" })).toEqual([3, 1, 2, 4]);
    expect(ids(all, { sort: "places" })).toEqual([2, 1, 4, 3]);
    expect(ids(all, { sort: "ending" })).toEqual([2, 1, 4, 3]);
  });

  it("count what is open, whatever the filters", () => {
    const r = marketPage(all, q({ tag: "yoga", min: 3 }));
    expect([r.total, r.open]).toEqual([1, 4]);
    expect(r.groups).toEqual([{ id: "blockchain", label: "Blockchain", count: 2 }, { id: "games", label: "Games", count: 1 }]);
    expect(r.tags).toEqual([{ ...ckb, count: 2 }, { ...yoga, count: 2 }]);
  });

  it("give every campaign once over all pages", () => {
    const many = Array.from({ length: MARKET_PAGE * 2 + 3 }, (_, i) => make(i, { publishedAt: "2026-12-01T00:00:00Z" }));
    const seen: string[] = [];
    let offset: number | null = 0;
    while (offset !== null) {
      const page: MarketDto = marketPage(many, q({ offset }));
      seen.push(...page.campaigns.map((c) => c.id));
      offset = page.next;
    }
    expect([seen.length, new Set(seen).size]).toEqual([many.length, many.length]);
    expect(marketPage(many, q({ offset: 9999 })).campaigns).toEqual([]);
  });

  it("know what a step asks for", () => {
    expect(proofTypesOf({ kind: "first_run" })).toEqual(["recording"]);
    expect(proofTypesOf({ kind: "make_payment", proofs: null })).toEqual(["payment"]);
    expect(proofTypesOf({ kind: "daily_open" })).toEqual([]);
    expect(proofTypesOf({ kind: "custom", proofs: [{ type: "text" }, { type: "link" }, { type: "text" }] })).toEqual(["text", "link"]);
    expect([deviceOf([{}, { device: "any" }]), deviceOf([{ device: "phone" }, {}]), deviceOf([{ device: "phone" }, { device: "desktop" }])]).toEqual(["any", "phone", "both"]);
  });
});

describe("saying something is wrong", () => {
  const report = (c: { slug: string }, body: unknown, opts: { user?: User; headers?: Record<string, string> } = {}) => call(env.h, "POST", `/api/c/${c.slug}/report`, { body, ...opts });
  const ops = async () => (await call<OpsCampaignsDto>(env.h, "GET", "/api/ops/campaigns", { user: operator })).body;
  const decide = (c: { id: string }, action: OperatorAction, note?: string, user: User = operator) => call<OpsCampaignsDto>(env.h, "POST", `/api/ops/campaigns/${c.id}/decide`, { user, body: { action, note } });
  const reportsOf = async (c: { id: string }) => (await ops()).reported.find((x) => x.id === c.id)?.reports ?? [];
  const from = (n: number) => ({ headers: { "x-forwarded-for": `198.51.100.${n}` } });

  it("works for testers, other accounts and visitors, once each", async () => {
    const c = await open();
    const t = await joined(c);
    expect((await report(c, { reason: "unfair", note: "It rejects everything." }, { user: t })).status).toBe(204);
    expect((await report(c, { reason: "asks_secret" }, { user: await env.h.login("tester") })).status).toBe(204);
    expect((await report(c, { reason: "spam" }, from(1))).status).toBe(204);
    expect((await report(c, { reason: "harmful", note: "It copies my bank." }, from(1))).status).toBe(204);
    const seen = await reportsOf(c);
    expect(seen.map((r) => [r.from, r.reason, r.note])).toEqual([["visitor", "harmful", "It copies my bank."], ["account", "asks_secret", null], ["tester", "unfair", "It rejects everything."]]);
    expect(JSON.stringify(await ops())).not.toContain("198.51.100");
  });

  it("needs a reason, words for something else, and a campaign that runs", async () => {
    const c = await open();
    expect((await report(c, { reason: "boring" }, from(2))).status).toBe(400);
    expect((await report(c, { reason: "other" }, from(2))).status).toBe(400);
    expect((await report(c, { reason: "other", note: "x".repeat(501) }, from(2))).status).toBe(400);
    expect(errorCode(await report(c, { reason: "spam" }, { user: builder }))).toBe("own_campaign");
    expect((await report(await createDraft(env.h, builder), { reason: "spam" }, from(2))).status).toBe(404);
    expect((await report({ slug: "nowhere" }, { reason: "spam" }, from(2))).status).toBe(404);
    await db().updateTable("campaign").set({ status: "closed" }).where("id", "=", c.id).execute();
    expect(errorCode(await report(c, { reason: "spam" }, from(3)))).toBe("not_live");
  });

  it("is limited to a few an hour from one address", async () => {
    const c = await open();
    const codes: number[] = [];
    for (let i = 0; i < 12; i++) codes.push((await report(c, { reason: "spam" }, from(77))).status);
    expect([codes.slice(0, 10).every((s) => s === 204), codes.at(-1)]).toEqual([true, 429]);
    expect(await reportsOf(c)).toHaveLength(1);
  });

  it("is for operators only to read and decide", async () => {
    const c = await open();
    for (const user of [builder, await makeTester(env.h)]) {
      expect((await call(env.h, "GET", "/api/ops/campaigns", { user })).status).toBe(403);
      expect((await decide(c, "stop", "Not allowed.", user)).status).toBe(403);
      expect((await call(env.h, "GET", "/api/ops/tags", { user })).status).toBe(403);
      expect((await call(env.h, "POST", "/api/ops/tags/yoga", { user, body: { action: "remove" } })).status).toBe(403);
    }
    expect((await call(env.h, "GET", "/api/ops/campaigns")).status).toBe(401);
    expect((await decide({ id: "0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f" }, "dismiss")).status).toBe(404);
  });

  it("can take a campaign off the list and put it back", async () => {
    const c = await open();
    await report(c, { reason: "rewards" }, from(4));
    expect((await decide(c, "hide")).status).toBe(400);
    const waiting = (await call<OpsOverviewDto>(env.h, "GET", "/api/ops/overview", { user: operator })).body.openReports;
    const r = await decide(c, "hide", "Step two pays for a follow.");
    expect(r.body.reported.some((x) => x.id === c.id)).toBe(false);
    expect(r.body.hidden.find((x) => x.id === c.id)).toMatchObject({ hidden: { note: "Step two pays for a follow." }, changedAt: null });
    expect((await call<OpsOverviewDto>(env.h, "GET", "/api/ops/overview", { user: operator })).body.openReports).toBe(waiting - 1);
    expect(await onList(c)).toBe(false);
    expect((await own(c)).body.hidden?.note).toBe("Step two pays for a follow.");
    // The public page says nothing about it, and the link still works.
    expect(JSON.stringify(await card(c))).not.toContain("pays for a follow");
    await joined(c);
    // The builder cannot put it back by listing it again; changing it brings it to the operators.
    await patch(c, { listed: false });
    await patch(c, { listed: true });
    expect(await onList(c)).toBe(false);
    expect((await ops()).hidden[0]).toMatchObject({ id: c.id });
    expect((await ops()).hidden[0]!.changedAt).not.toBeNull();
    expect((await call<OpsOverviewDto>(env.h, "GET", "/api/ops/overview", { user: operator })).body.openReports).toBe(waiting);
    // Still not right: hidden again, with a new word about it.
    await new Promise((res) => setTimeout(res, 5));
    expect((await decide(c, "hide", "The follow is still there.")).body.hidden.find((x) => x.id === c.id)).toMatchObject({ changedAt: null, hidden: { note: "The follow is still there." } });
    await decide(c, "show");
    expect(await onList(c)).toBe(true);
    expect((await own(c)).body.hidden).toBeNull();
    expect((await decide(c, "show")).status).toBe(200);
  });

  it("can stop a campaign, and testers keep what they earned", async () => {
    const c = await open();
    const [done, running] = [await joined(c), await joined(c)];
    const s = await recordAndSubmit(env.h, done, c, stepOf(c, "first_run"));
    const k = await claim(env.h, running, stepOf(c, "first_run").id);
    await report(c, { reason: "asks_secret" }, from(5));
    expect((await decide(c, "stop", "It asks for a seed phrase.")).status).toBe(200);
    expect(await card(c)).toMatchObject({ status: "closing", stopped: { note: "It asks for a seed phrase." } });
    expect((await own(c)).body.stopped?.note).toBe("It asks for a seed phrase.");
    expect(errorCode(await call(env.h, "POST", `/api/campaigns/${c.id}/enroll`, { user: await makeTester(env.h) }))).toBe("not_live");
    const up = await upload(env.h, running, k.id, fakeWebm(2048), { durationS: 70 });
    const inv = testerInvoice(running, c.id, k.id, up.body.sha256, BigInt(stepOf(c, "first_run").payoutShannons));
    expect((await call(env.h, "POST", `/api/claims/${k.id}/submit`, { user: running, body: { uploadId: up.body.uploadId, evidenceSha256: up.body.sha256, durationS: 70, form: {}, payoutInvoice: inv.invoice } })).status).toBe(201);
    expect((await call<SubmissionDetailDto>(env.h, "POST", `/api/submissions/${s.res.body.id}/approve`, { user: builder })).body.status).toBe("approved");
    expect(await reportsOf(c)).toEqual([]);
    expect(errorCode(await decide(c, "stop", "Once more."))).toBe("not_live");
    expect(errorCode(await decide(c, "hide", "Once more."))).toBe("not_live");
    const types = (await db().selectFrom("ledger_event").select("type").where("campaign_id", "=", c.id).orderBy("seq").execute()).map((e) => e.type);
    expect(types).toEqual(expect.arrayContaining(["campaign.closing", "campaign.stopped"]));
  });

  it("can find nothing wrong, and hears about it again when somebody else reports it", async () => {
    const c = await open();
    await report(c, { reason: "spam" }, from(6));
    expect((await decide(c, "dismiss")).body.reported.some((x) => x.id === c.id)).toBe(false);
    expect(await onList(c)).toBe(true);
    await report(c, { reason: "spam" }, from(6));
    expect(await reportsOf(c)).toHaveLength(1);
    const row = await db().selectFrom("campaign_report").select("resolution").where("campaign_id", "=", c.id).where("resolved_at", "is not", null).execute();
    expect(row).toEqual([{ resolution: "dismissed" }]);
  });

  it("points out steps approved in the builder's own browser", async () => {
    const c = await open();
    const headers = { cookie: `proba_device=${randomBytes(16).toString("base64url")}` };
    await call(env.h, "GET", "/api/me", { user: builder, headers });
    const alt = await makeTester(env.h);
    await enroll(env.h, alt, c.id, headers);
    const s = await recordAndSubmit(env.h, alt, c, stepOf(c, "first_run"));
    expect((await ops()).listed.some((x) => x.id === c.id)).toBe(true);
    await call(env.h, "POST", `/api/submissions/${s.res.body.id}/approve`, { user: builder });
    expect((await ops()).worthALook.find((x) => x.id === c.id)).toMatchObject({ ownBrowser: { testers: 1, steps: 1 }, approved: 1, testers: 1 });
  });

  it("forgets a visitor's address after a month, and keeps the report", async () => {
    const c = await open();
    await report(c, { reason: "spam" }, from(8));
    const key = async () => (await db().selectFrom("campaign_report").select("reporter_key").where("campaign_id", "=", c.id).executeTakeFirstOrThrow()).reporter_key;
    expect(await key()).toMatch(/^visitor:[0-9a-f]{64}$/);
    await forgetVisitors(db(), new Date(Date.now() + 29 * DAY));
    expect(await key()).toMatch(/^visitor:/);
    await forgetVisitors(db(), new Date(Date.now() + 31 * DAY));
    expect(await key()).not.toMatch(/^visitor:/);
    expect(await reportsOf(c)).toHaveLength(1);
  });
});

describe("tags builders wrote", () => {
  const ops = async (slug: string) => (await call<{ tags: OpsTagDto[] }>(env.h, "GET", "/api/ops/tags", { user: operator })).body.tags.find((t) => t.slug === slug);
  const decide = (slug: string, body: unknown) => call<{ tags: OpsTagDto[] }>(env.h, "POST", `/api/ops/tags/${encodeURIComponent(slug)}`, { user: operator, body });
  const word = (s: string) => `${s} ${randomBytes(3).toString("hex")}x`;

  it("can be merged into another tag, for these campaigns and the next ones", async () => {
    const [a, b] = [word("yoga"), word("jooga")];
    const [ca, cb, both] = [await open({ tags: [a, "Game"] }), await open({ tags: [b] }), await open({ tags: [b, a] })];
    const slug = toTag(b).slug;
    expect(await ops(slug)).toMatchObject({ campaigns: 2, mergedInto: null });
    expect((await decide(slug, { action: "merge", into: a })).status).toBe(200);
    expect([labels((await own(cb)).body), labels((await own(both)).body), labels((await own(ca)).body)]).toEqual([[a], [a], [a, "Game"]]);
    expect(await ops(slug)).toMatchObject({ campaigns: 0, mergedInto: { slug: toTag(a).slug, label: a } });
    expect(labels(await open({ tags: [b, a] }))).toEqual([a]);
    // A link to the merged tag still finds them.
    const found = async (tag: string) => (await list(`q=${mark}&tag=${encodeURIComponent(tag)}`)).campaigns.map((x) => x.id);
    expect(await found(slug)).toEqual(await found(a));
    expect(await found(b)).toContain(cb.id);
    // A merge into a merged tag goes to where that one went, and the first one follows a second merge.
    const third = word("yogi");
    await open({ tags: [third] });
    await decide(toTag(third).slug, { action: "merge", into: b });
    expect((await ops(toTag(third).slug))?.mergedInto?.slug).toBe(toTag(a).slug);
    await decide(toTag(a).slug, { action: "merge", into: "game" });
    expect((await ops(slug))?.mergedInto).toEqual({ slug: "game", label: "Game" });
    expect(labels(await open({ tags: [b, third] }))).toEqual(["Game"]);
    const alone = word("solo");
    await open({ tags: [alone] });
    expect(errorCode(await decide(toTag(alone).slug, { action: "merge", into: alone }))).toBe("same_tag");
  });

  it("can be taken out of use and brought back", async () => {
    const t = word("scam");
    const c = await open({ tags: [t, "Game"] });
    const slug = toTag(t).slug;
    await decide(slug, { action: "remove" });
    expect(labels((await own(c)).body)).toEqual(["Game"]);
    expect(message(await patch(c, { tags: [t] }))).toMatch(/is not used on Proba/);
    const other = word("fine");
    await open({ tags: [other] });
    expect(errorCode(await decide(toTag(other).slug, { action: "merge", into: t }))).toBe("tag_removed");
    await decide(slug, { action: "restore" });
    expect(labels((await patch(c, { tags: [t] })).body)).toEqual([t]);
  });

  it("can be filed under a category", async () => {
    const t = word("chess");
    const c = await open({ tags: [t] });
    const group = async () => (await list(`q=${mark}&tag=${toTag(t).slug}`)).campaigns.find((x) => x.id === c.id)?.groups;
    expect(await group()).toEqual([]);
    await decide(toTag(t).slug, { action: "group", group: "games" });
    expect(await group()).toEqual(["games"]);
    expect((await decide(toTag(t).slug, { action: "group", group: "nonsense" })).status).toBe(400);
  });

  it("are the only ones operators change", async () => {
    await open({ tags: ["CKB"] });
    expect(errorCode(await decide("ckb", { action: "remove" }))).toBe("suggested_tag");
    expect((await decide("never-used", { action: "remove" })).status).toBe(404);
    expect((await call<{ tags: OpsTagDto[] }>(env.h, "GET", "/api/ops/tags", { user: operator })).body.tags.some((t) => t.slug === "ckb")).toBe(false);
  });

  it("never point at a merged tag when a campaign takes it at the same moment", async () => {
    for (let i = 0; i < 10; i++) {
      const [from, into] = [word("from"), word("into")];
      const c = await createDraft(env.h, builder, { tags: [from] });
      const d = await createDraft(env.h, builder);
      await createDraft(env.h, builder, { tags: [into] });
      await Promise.all([decide(toTag(from).slug, { action: "merge", into }), db().transaction().execute((tx) => setTags(tx, d.id, [from], null))]);
      expect([labels((await own(c)).body), labels((await own(d)).body)]).toEqual([[into], [into]]);
    }
  });

  it("can be merged again while campaigns that use either name are saved", async () => {
    for (let i = 0; i < 10; i++) {
      const [first, second, last] = [word("aa"), word("mm"), word("zz")];
      const cs = await Promise.all([first, second, last].map((t) => createDraft(env.h, builder, { tags: [t] })));
      await decide(toTag(first).slug, { action: "merge", into: second });
      const res = await Promise.all([
        decide(toTag(second).slug, { action: "merge", into: last }),
        ...cs.map((c, k) => patch(c, { tags: k % 2 ? [first, second, last] : [last, second, first], listed: true })),
      ]);
      expect(res.map((r) => r.status)).toEqual([200, 200, 200, 200]);
      for (const c of cs) expect(labels((await own(c)).body)).toEqual([last]);
    }
  });
});

describe("money", () => {
  it("counts a campaign's budget the same alone and among others", async () => {
    const c = await open({}, 5_000n * CKB);
    const { campaignBudget, campaignBudgets } = await import("../src/services/budget.js");
    const others = await Promise.all([open(), open()]);
    const many = await campaignBudgets(db(), [c.id, ...others.map((o) => o.id)]);
    expect(many.size).toBe(3);
    expect(many.get(c.id)).toEqual(await campaignBudget(db(), c.id));
    expect(many.get(c.id)?.available).toBe(5_000n * CKB);
    expect((await campaignBudgets(db(), [])).size).toBe(0);
  });
});
