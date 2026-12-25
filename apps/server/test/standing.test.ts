/** Proba's practice campaigns: opened, funded, published, kept, and never at the cost of the campaigns that were there first. */
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { customEvidenceSha256, type MarketDto, type PublicCampaignDto, type TrackRecordDto } from "@proba/shared";
import { loadEnv } from "../src/config/env.js";
import { DemoFunder } from "../src/services/demo-funder.js";
import { registerNode } from "../src/services/nodes.js";
import { PayoutService } from "../src/services/payouts.js";
import { setSampleMerchantPubkey } from "../src/services/sample-merchant.js";
import { SecretBox } from "../src/services/secrets.js";
import { STANDING, StandingCampaigns, fits } from "../src/services/standing.js";
import { TrancheService } from "../src/services/tranches.js";
import { runReviewTimeouts } from "../src/workers/review-timeouts.js";
import { CKB, call, claim, enroll, makeTester, setup, testerInvoice, type TestEnv, type Tester, type User } from "./fixtures.js";

const NODE = "02".padEnd(66, "9");
const MERCHANT = "03".padEnd(66, "5");
const HOUR = 3_600_000;
const hex = (n: bigint) => `0x${n.toString(16)}`;

let env: TestEnv;
let builder: User;
let tranches: TrancheService;
/** What the demo builder's channels can send, in CKB. */
let free: bigint[];
let room = 50;
let paid: string[];
const db = () => env.h.db;

const node = {
  call: async (method: string, params: unknown[]): Promise<never> => {
    if (method === "list_channels") return { channels: free.map((f) => ({ state: { state_name: "ChannelReady" }, local_balance: hex((f + 100n) * CKB), offered_tlc_balance: "0x0" })) } as never;
    if (method === "send_payment") {
      const { invoice } = (params as [{ invoice: string }])[0];
      const t = await db().selectFrom("tranche").selectAll().where("invoice", "=", invoice).executeTakeFirstOrThrow();
      env.h.hub.receiveHold(t.payment_hash, NODE, Number(t.final_expiry_delta_ms) + 4 * HOUR);
      paid.push(t.id);
    }
    return {} as never;
  },
};
const standing = (keys?: string[]) => new StandingCampaigns(env.h.ctx, tranches, node as never, NODE, MERCHANT, undefined, keys ? STANDING.filter((s) => keys.includes(s.key)) : STANDING);
const funder = () => new DemoFunder(db(), node as never, NODE);
/** A minute of the server's life. */
async function minute(s: StandingCampaigns, now = new Date()): Promise<void> {
  await s.run(now);
  await funder().run();
  await tranches.watch();
}
const rows = (key?: string) => {
  const q = db().selectFrom("campaign").selectAll().where("standing_key", "is not", null).where("deleted_at", "is", null).orderBy("created_at");
  return (key ? q.where("standing_key", "=", key) : q).execute();
};

beforeAll(async () => {
  env = await setup();
  setSampleMerchantPubkey(MERCHANT);
  builder = await env.h.login("builder", "Proba demo builder");
  await registerNode(db(), builder.accountId, NODE, "ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsqtvant0fv0wm288n5hepa40d46ynmv6xtsynusny");
  const payouts = new PayoutService(db(), env.h.hub, env.h.bus, { pollWindowMs: 0 });
  tranches = new TrancheService(db(), env.h.hub, env.h.bus, new SecretBox(randomBytes(32)), payouts);
  env.h.ctx.sponsor = { available: async () => room } as never;
});
afterAll(async () => {
  setSampleMerchantPubkey(null);
  await env.close();
});
beforeEach(async () => {
  free = [20_000n];
  room = 50;
  paid = [];
  await db().updateTable("campaign").set({ status: "closed", listed: false, closed_at: new Date() }).where("status", "<>", "closed").execute();
});

describe("room beside the other campaigns", () => {
  it("lets no hold take what a replacement of the first campaigns needs, whichever channel the node picks", () => {
    expect(fits([10_000n], 1_000n, 2, 3_254n)).toBe(true);
    // One channel of 4,390: after two holds of 1,000 only 2,390 is left, and the judges' campaign needs 3,254.
    expect(fits([4_390n], 1_000n, 2, 3_254n)).toBe(false);
    // Enough in all, but the node could put both into the only channel that carries the big one.
    expect(fits([4_390n, 2_500n], 1_000n, 2, 3_254n)).toBe(false);
    expect(fits([4_390n, 9_900n], 1_300n, 2, 3_254n)).toBe(true);
    // Holds are not split over channels.
    expect(fits([900n, 900n, 900n], 1_000n, 2, 0n)).toBe(false);
    expect(fits([1_000n, 1_000n], 1_000n, 2, 0n)).toBe(true);
    expect(fits([], 1_000n, 1, 0n)).toBe(false);
  });
});

describe("practice campaigns", () => {
  it("opens every one of them, one after the other, and keeps exactly those", async () => {
    const s = standing();
    for (let i = 0; i < 2 * STANDING.length + 2; i++) await minute(s);
    expect(s.problem()).toBeNull();
    const all = (await rows()).filter((c) => c.status !== "closed");
    expect(all.map((c) => [c.standing_key, c.status, c.listed, c.demo])).toEqual(STANDING.map((x) => [x.key, "live", true, false]));
    expect(paid).toHaveLength(2 * STANDING.length);
    env.h.bus.publish({ type: "campaign.updated", campaignId: all[0]!.id });
    const list = (await call<MarketDto>(env.h, "GET", "/api/market")).body;
    expect(list.campaigns.map((c) => c.practice)).toEqual([true, true, true]);
    // Nobody looks at the answers, so each is decided by a machine or by an hour.
    const steps = await db().selectFrom("step_def").select(["reviewer", "timeout_s"]).where("campaign_id", "in", all.map((c) => c.id)).execute();
    expect(steps.every((x) => x.reviewer === "automatic" || x.timeout_s === 3600)).toBe(true);
    expect((await call<PublicCampaignDto>(env.h, "GET", `/api/c/${all[0]!.slug}`)).body.practice).toBe(true);
  });

  it("waits while the hub or the top-ups have no room, and takes them off the list when it gets tight", async () => {
    const s = standing(["shop-bug"]);
    room = 9;
    await minute(s);
    expect((await rows("shop-bug")).filter((c) => c.status !== "closed")).toEqual([]);
    room = 10;
    for (let i = 0; i < 2; i++) await minute(s);
    const live = async () => (await rows("shop-bug")).find((c) => c.status === "live")!;
    expect((await live()).listed).toBe(true);
    room = 8;
    await minute(s);
    expect((await live()).listed).toBe(true);
    room = 7;
    await minute(s);
    expect((await live()).listed).toBe(false);
    room = 9;
    await minute(s);
    expect((await live()).listed).toBe(false);
    env.h.ctx.sponsor = { available: () => Promise.reject(new Error("the CKB node is away")) } as never;
    await minute(s);
    expect((await live()).listed).toBe(false);
    env.h.ctx.sponsor = { available: async () => room } as never;
    room = 12;
    await minute(s);
    expect((await live()).listed).toBe(true);
  });

  it("does not open one that the node could not carry, says so, and leaves nothing behind", async () => {
    free = [500n];
    const s = standing(["fresh-eyes"]);
    const before = (await rows()).length;
    await minute(s);
    expect(s.problem()).toContain("no room for its budget");
    expect((await rows()).length).toBe(before);
    // The watch looks once a minute too: in the middle of the next run it still reads what is wrong.
    const again = s.run();
    expect(s.problem()).toContain("no room for its budget");
    await again;
    free = [20_000n];
    await minute(s);
    expect(s.problem()).toBeNull();
  });

  it("gives up a budget that is not locked after twenty minutes, and starts again", async () => {
    const s = standing(["fresh-eyes"]);
    await s.run();
    const [first] = (await rows("fresh-eyes")).filter((c) => c.status === "funding");
    await s.run(new Date(Date.now() + 19 * 60_000));
    expect((await db().selectFrom("campaign").select("deleted_at").where("id", "=", first!.id).executeTakeFirstOrThrow()).deleted_at).toBeNull();
    await s.run(new Date(Date.now() + 21 * 60_000));
    expect((await db().selectFrom("campaign").select("deleted_at").where("id", "=", first!.id).executeTakeFirstOrThrow()).deleted_at).not.toBeNull();
    for (let i = 0; i < 2; i++) await minute(s);
    expect((await rows("fresh-eyes")).filter((c) => c.status === "live")).toHaveLength(1);
  });

  it("closes a full one only when it is quiet, opens the next, and stays away after an operator stopped it", async () => {
    const s = standing(["fresh-eyes"]);
    for (let i = 0; i < 2; i++) await minute(s);
    const [c] = (await rows("fresh-eyes")).filter((x) => x.status === "live");
    await db().updateTable("campaign").set({ tester_cap: 1 }).where("id", "=", c!.id).execute();
    const t = await makeTester(env.h);
    const other = await makeTester(env.h);
    await enroll(env.h, t, c!.id);
    await answer(t, c!.id);
    // Waiting for its hour, also when that is long ago in the campaign's life.
    await minute(s, new Date(Date.now() + 3 * HOUR));
    expect((await rows("fresh-eyes")).filter((x) => x.status === "live").map((x) => x.id)).toEqual([c!.id]);
    await runReviewTimeouts(env.h.ctx, new Date(Date.now() + 61 * 60_000));
    await minute(s);
    expect((await rows("fresh-eyes")).filter((x) => x.status === "live").map((x) => x.id)).toEqual([c!.id]);
    const later = new Date(Date.now() + 3 * HOUR);
    await minute(s, later);
    expect((await db().selectFrom("campaign").select("status").where("id", "=", c!.id).executeTakeFirstOrThrow()).status).toBe("closing");
    for (let i = 0; i < 2; i++) await minute(s, later);
    const next = (await rows("fresh-eyes")).find((x) => x.status === "live")!;
    expect(next.id).not.toBe(c!.id);
    // The same step of the next one is no second step in a record.
    await enroll(env.h, t, next.id);
    await answer(t, next.id);
    await runReviewTimeouts(env.h.ctx, new Date(Date.now() + 61 * 60_000));
    expect((await call<TrackRecordDto>(env.h, "GET", "/api/me/record", { user: t })).body).toMatchObject({ approved: 1, campaigns: 1 });
    expect((await call<TrackRecordDto>(env.h, "GET", "/api/me/record", { user: other })).body).toMatchObject({ approved: 0 });

    await db().updateTable("campaign").set({ status: "closing", stopped_at: new Date(), stopped_note: "Not now" }).where("id", "=", next.id).execute();
    for (let i = 0; i < 3; i++) await minute(s, later);
    expect((await rows("fresh-eyes")).filter((x) => x.status === "live")).toEqual([]);
  });

  it("is for testnet only", () => {
    expect(() => loadEnv({ PROBA_STANDING: "1", PROBA_NETWORK: "mainnet" })).toThrow("testnet only");
    expect(() => loadEnv({ PROBA_STANDING: "1", PROBA_NETWORK: "testnet", PROBA_POLICY: "mainnet" })).toThrow("testnet only");
    expect(loadEnv({ PROBA_NETWORK: "testnet", PROBA_POLICY: "testnet" }).PROBA_STANDING).toBe(false);
  });
});

/** The first question, answered as a tester does. */
async function answer(t: Tester, campaignId: string): Promise<void> {
  const step = await db().selectFrom("step_def").select(["id", "tester_payout_shannons"]).where("campaign_id", "=", campaignId).orderBy("position").executeTakeFirstOrThrow();
  const { id } = await claim(env.h, t, step.id);
  const text = "Builders pay testers for steps that pass.";
  const evidenceSha256 = await customEvidenceSha256(id, [{ id: "p1", type: "text", value: text }]);
  const { invoice } = testerInvoice(t, campaignId, id, evidenceSha256, step.tester_payout_shannons);
  const r = await call(env.h, "POST", `/api/claims/${id}/submit`, { user: t, body: { evidenceSha256, payoutInvoice: invoice, proofs: [{ id: "p1", text }], form: {} } });
  if (r.status >= 300) throw new Error(r.raw);
}
