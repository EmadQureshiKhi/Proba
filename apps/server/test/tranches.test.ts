import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import { createHarness, type Harness } from "./harness.js";
import { fakeInvoice, newPreimage } from "../src/fiber/fake-hub.js";
import { RpcTransportError } from "../src/fiber/rpc.js";
import { PayoutService } from "../src/services/payouts.js";
import { TrancheService, holdPlan, sha256Hex } from "../src/services/tranches.js";
import { SecretBox } from "../src/services/secrets.js";
import { registerNode } from "../src/services/nodes.js";
import { appendLedger, verifyLedger } from "../src/services/ledger.js";
import { campaignBudget } from "../src/services/budget.js";

const CKB = 100_000_000n;
const TESTER = "03".padEnd(66, "7");
const BUILDER_NODE = "02".padEnd(66, "9");

let h: Harness;
let payouts: PayoutService;
let tranches: TrancheService;
let box: SecretBox;
let builderId: string;
let testerId: string;

beforeAll(async () => {
  h = await createHarness();
  box = new SecretBox(randomBytes(32));
  builderId = (await h.login("builder")).accountId;
  testerId = (await h.login("tester")).accountId;
  await registerNode(h.db, testerId, TESTER, "ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsqwsvgjn7zjewag40zsf2amam52dsps8x8gsaqr3n");
  await registerNode(h.db, builderId, BUILDER_NODE, "ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsqtvant0fv0wm288n5hepa40d46ynmv6xtsynusny");
});
afterAll(async () => h.close());

beforeEach(() => {
  payouts = new PayoutService(h.db, h.hub, h.bus, { pollWindowMs: 0 });
  tranches = new TrancheService(h.db, h.hub, h.bus, box, payouts);
  payouts.setGuard(tranches);
  h.hub.addPayee(TESTER);
});

/** A campaign whose budget is `testers` x one step of `stepCkb` CKB. */
async function campaign(stepCkb: bigint, testers: number) {
  const c = await h.db
    .insertInto("campaign")
    .values({ slug: `c-${randomUUID().slice(0, 8)}`, builder_id: builderId, template: "validation_pack", title: "Test", app_url: "https://example.com", ckb_usd_rate: "0.00122651", tester_cap: testers, status: "draft" })
    .returningAll()
    .executeTakeFirstOrThrow();
  await h.db
    .insertInto("step_def")
    .values({ campaign_id: c.id, position: 1, kind: "first_run", title: "First run", instructions: "Do it", builder_price_usd: "1", tester_payout_shannons: stepCkb * CKB, reviewer: "builder", dispute_rule: "none", timeout_s: 172800, max_per_tester: 1 })
    .execute();
  return c;
}

/** The builder's node pays a tranche with the pinned limit: TLC expiry = final_expiry_delta + 4 h. */
function receive(t: { payment_hash: string; final_expiry_delta_ms: bigint }) {
  h.hub.receiveHold(t.payment_hash, BUILDER_NODE, Number(t.final_expiry_delta_ms) + 4 * 3_600_000);
}

async function trancheRows(campaignId: string) {
  return h.db.selectFrom("tranche").selectAll().where("campaign_id", "=", campaignId).orderBy("idx").execute();
}

/** An approved step payout of `ckb` to the tester, with a valid tester invoice. */
async function approvedPayout(campaignId: string, ckb: bigint) {
  const { preimage, paymentHash } = newPreimage();
  const description = `proba:v1:base:${campaignId}:${randomUUID()}:${"d".repeat(64)}`;
  const invoice = fakeInvoice({ amount: ckb * CKB, paymentHash, description, payeePubkey: TESTER, preimage });
  return h.db.transaction().execute((tx) =>
    payouts.createPayout(tx, { campaignId, submissionId: null, kind: "base", payeeAccountId: testerId, payeePubkey: TESTER, amount: ckb * CKB, description, invoice: { invoice, paymentHash, expiresAt: new Date(Date.now() + 86_400_000) } }),
  );
}

describe("hold plan", () => {
  it("pins the hold: final delta = H + 220 min, limit = final + 4 h, capped at 8 days", () => {
    const p = holdPlan({ template: "validation_pack", clock_speed: 1, duration_days: null }, 48 * 3600);
    expect(p.holdMs).toBe(BigInt((5 + 2 + 1) * 86_400_000));
    expect(p.finalExpiryDeltaMs).toBe(p.holdMs + 220n * 60_000n);
    expect(p.tlcExpiryLimitMs).toBe(p.finalExpiryDeltaMs + 4n * 3_600_000n);
    const play = holdPlan({ template: "play_pass", clock_speed: 1, duration_days: null }, 0);
    expect(play.holdMs).toBe(8n * 86_400_000n);
    const demo = holdPlan({ template: "validation_pack", clock_speed: 3600, duration_days: null }, 48 * 3600);
    expect(demo.holdMs).toBe(86_400_000n);
  });
});

describe("tranche service", () => {
  it("never leaves more than the budget to pay when the hub stops answering half way through", async () => {
    const c = await campaign(100n, 10);
    const issue = h.hub.newHoldInvoice.bind(h.hub);
    let n = 0;
    const down = vi.spyOn(h.hub, "newHoldInvoice").mockImplementation((p) => (++n === 2 ? Promise.reject(new RpcTransportError("new_invoice", "timeout", "timed out")) : issue(p)));
    await expect(tranches.requestTranches(c.id, builderId, 3)).rejects.toBeInstanceOf(RpcTransportError);
    down.mockRestore();
    const retried = await tranches.requestTranches(c.id, builderId, 3);
    const payable = await h.db.selectFrom("tranche").select(["id"]).where("campaign_id", "=", c.id).where("status", "in", ["requested", "received"]).execute();
    expect(payable.map((t) => t.id).sort()).toEqual(retried.map((t) => t.id).sort());
    expect((await h.db.selectFrom("campaign").select(["status", "tranche_count"]).where("id", "=", c.id).executeTakeFirstOrThrow())).toEqual({ status: "funding", tranche_count: 3 });
  });

  it("splits the budget into tranches, seals preimages and moves the campaign to funding", async () => {
    const c = await campaign(100n, 10); // budget 1,000 CKB
    const created = await tranches.requestTranches(c.id, builderId, 3);
    expect(created).toHaveLength(3);
    expect(created.every((t) => t.amount_shannons === 334n * CKB)).toBe(true);
    for (const t of created) {
      expect(sha256Hex(box.open(t.preimage_enc))).toBe(t.payment_hash);
      expect(t.invoice).toMatch(/^fake:/);
      expect(h.hub.holdInvoices.get(t.payment_hash)?.status).toBe("Open");
    }
    const after = await h.db.selectFrom("campaign").selectAll().where("id", "=", c.id).executeTakeFirstOrThrow();
    expect(after.status).toBe("funding");
    expect(after.tranche_shannons).toBe(334n * CKB);
  });

  it("never makes a tranche smaller than the largest single step", async () => {
    const c = await campaign(500n, 2);
    const created = await tranches.requestTranches(c.id, builderId, 10);
    expect(created[0]!.amount_shannons).toBe(500n * CKB);
  });

  it("rejects another builder", async () => {
    const c = await campaign(100n, 1);
    const other = (await h.login("builder")).accountId;
    await expect(tranches.requestTranches(c.id, other, 1)).rejects.toMatchObject({ code: "not_owner" });
  });

  it("marks a paid hold Received with its TLC deadline, and refuses a hold window that is too short", async () => {
    const c = await campaign(100n, 2);
    const [a, b] = await tranches.requestTranches(c.id, builderId, 2);
    receive(a!);
    h.hub.receiveHold(b!.payment_hash, BUILDER_NODE, 5 * 3_600_000); // shorter than planned: refused
    await tranches.watch();
    const [ra, rb] = await trancheRows(c.id);
    expect(ra!.status).toBe("received");
    expect(ra!.settle_deadline_at!.getTime()).toBe(ra!.tlc_expiry_at!.getTime() - (161 + 180) * 60_000);
    expect(rb!.status).toBe("cancelled");
    expect(h.hub.cancelLog).toContain(b!.payment_hash);
  });

  it("fronts at most one tranche: settles the next one before a payout would exceed it", async () => {
    const c = await campaign(100n, 4); // budget 400, 2 tranches of 200
    const [t1, t2] = await tranches.requestTranches(c.id, builderId, 2);
    receive(t1!);
    receive(t2!);
    await tranches.watch();
    await approvedPayout(c.id, 100n);
    await approvedPayout(c.id, 100n);
    await payouts.settle();
    // 200 paid = one full tranche fronted, then covered by receipts: tranche 1 settles after the second payout.
    expect(h.hub.settleLog).toEqual([t1!.payment_hash]);
    await approvedPayout(c.id, 100n);
    await approvedPayout(c.id, 100n);
    await payouts.settle();
    expect(h.hub.settleLog).toEqual([t1!.payment_hash, t2!.payment_hash]);
    const paid = await h.db.selectFrom("payout").select("status").where("campaign_id", "=", c.id).execute();
    expect(paid.every((p) => p.status === "paid")).toBe(true);
  });

  it("holds payouts when no funded tranche can cover them", async () => {
    const c = await campaign(100n, 2); // one tranche of 200
    const [t1] = await tranches.requestTranches(c.id, builderId, 1);
    receive(t1!);
    await tranches.watch();
    for (let i = 0; i < 4; i++) await approvedPayout(c.id, 100n);
    await payouts.settle();
    // Blocked payouts first trigger the settle; on their next try they find nothing left to front against.
    await h.db.updateTable("payout").set({ next_attempt_at: new Date() }).where("campaign_id", "=", c.id).where("status", "<>", "paid").execute();
    await payouts.settle();
    const rows = await h.db.selectFrom("payout").select(["status", "last_error"]).where("campaign_id", "=", c.id).execute();
    expect(rows.filter((r) => r.status === "paid").length).toBeLessThanOrEqual(3);
    expect(rows.some((r) => r.last_error?.includes("fund the next tranche"))).toBe(true);
  });

  it("closes: settles what payouts need, refunds the remainder to the builder, cancels the rest", async () => {
    const c = await campaign(100n, 6); // budget 600, 3 tranches of 200
    const ts = await tranches.requestTranches(c.id, builderId, 3);
    for (const t of ts) receive(t!);
    await tranches.watch();
    for (let i = 0; i < 3; i++) await approvedPayout(c.id, 100n); // 300 committed
    await payouts.settle();
    await h.db.updateTable("campaign").set({ status: "closing", finalizing_at: new Date() }).where("id", "=", c.id).execute(); // as the closer does
    await tranches.finalize(c.id);
    await tranches.finalize(c.id); // idempotent
    const rows = await trancheRows(c.id);
    expect(rows.map((r) => r.status)).toEqual(["settled", "settled", "cancelled"]);
    const refund = await h.db.selectFrom("payout").selectAll().where("campaign_id", "=", c.id).where("kind", "=", "refund").execute();
    expect(refund).toHaveLength(1);
    expect(refund[0]!.amount_shannons).toBe(100n * CKB);
    expect(refund[0]!.status).toBe("needs_invoice");
    expect(refund[0]!.payee_pubkey).toBe(BUILDER_NODE);
    expect(await verifyLedger(h.db, c.id)).toBeNull();
    // The budget counts the remainder once: on its way back while queued, returned once paid, never also free.
    const queued = await campaignBudget(h.db, c.id);
    expect(queued).toMatchObject({ committed: 300n * CKB, refunding: 100n * CKB, available: 0n, returned: 200n * CKB });
    await h.db.updateTable("payout").set({ status: "paid", paid_at: new Date() }).where("id", "=", refund[0]!.id).execute();
    const done = await campaignBudget(h.db, c.id);
    expect(done).toMatchObject({ committed: 300n * CKB, refunding: 0n, available: 0n, returned: 300n * CKB });
    expect(done.committed + done.returned).toBe(600n * CKB);
  });

  it("cancels unpaid hold invoices at close and refunds nothing when nothing was used", async () => {
    const c = await campaign(100n, 2);
    const [t1, t2] = await tranches.requestTranches(c.id, builderId, 2);
    receive(t1!);
    await tranches.watch();
    await tranches.finalize(c.id);
    expect((await trancheRows(c.id)).map((r) => r.status)).toEqual(["cancelled", "cancelled"]);
    expect(h.hub.cancelLog).toEqual(expect.arrayContaining([t1!.payment_hash, t2!.payment_hash]));
    const refunds = await h.db.selectFrom("payout").select("id").where("campaign_id", "=", c.id).where("kind", "=", "refund").execute();
    expect(refunds).toHaveLength(0);
  });

  it("deadline guard settles a needed hold early and cancels an unneeded one, then asks for a replacement", async () => {
    const c = await campaign(100n, 4);
    const [t1, t2] = await tranches.requestTranches(c.id, builderId, 2);
    receive(t1!);
    receive(t2!);
    await tranches.watch();
    await h.db.updateTable("campaign").set({ status: "live" }).where("id", "=", c.id).execute();
    await h.db.updateTable("tranche").set({ settle_deadline_at: new Date(Date.now() - 1000) }).where("campaign_id", "=", c.id).execute();
    // A committed payout that is parked (payee offline) and not due, so no background worker can send it mid-test.
    await h.db
      .insertInto("payout")
      .values({ campaign_id: c.id, payee_account_id: testerId, payee_pubkey: TESTER, kind: "base", amount_shannons: 100n * CKB, status: "waiting_payee", next_attempt_at: new Date(Date.now() + 3_600_000), description: "parked" })
      .execute();
    await tranches.guardDeadlines();
    const rows = await trancheRows(c.id);
    expect(rows.slice(0, 2).map((r) => r.status)).toEqual(["settled", "cancelled"]);
    expect(rows).toHaveLength(4); // two replacements requested
  });

  it("does not count a settle the hub accepted while the builder is offline: payouts pause at one tranche", async () => {
    const c = await campaign(100n, 6); // 3 tranches of 200
    const ts = await tranches.requestTranches(c.id, builderId, 3);
    for (const t of ts) receive(t);
    await tranches.watch();
    for (const t of ts) h.hub.offlinePayers.add(t.payment_hash); // builder closed the tab after funding
    for (let i = 0; i < 4; i++) await approvedPayout(c.id, 100n);
    await payouts.settle();
    await h.db.updateTable("payout").set({ next_attempt_at: new Date() }).where("campaign_id", "=", c.id).where("status", "<>", "paid").execute();
    await payouts.settle();
    const paid = () => h.db.selectFrom("payout").select("id").where("campaign_id", "=", c.id).where("status", "=", "paid").execute();
    // 200 fronted against tranche 1, which is now settling but not received: nothing more goes out.
    expect(await paid()).toHaveLength(2);
    expect((await trancheRows(c.id)).map((r) => r.status)).toEqual(["settling", "received", "received"]);
    expect(h.hub.settleLog.filter((x) => ts.some((t) => t.payment_hash === x))).toEqual([ts[0]!.payment_hash]);
    // The builder reopens Proba: the TLC completes, the watcher confirms it and payouts resume.
    h.hub.completeSettlement(ts[0]!.payment_hash);
    await tranches.watch();
    expect((await trancheRows(c.id))[0]!.status).toBe("settled");
    await h.db.updateTable("payout").set({ next_attempt_at: new Date() }).where("campaign_id", "=", c.id).where("status", "<>", "paid").execute();
    await payouts.settle();
    expect(await paid()).toHaveLength(4);
  });

  it("marks a received hold that disappeared as lost and alerts, so it backs nothing", async () => {
    const c = await campaign(100n, 2);
    const [t1] = await tranches.requestTranches(c.id, builderId, 1);
    receive(t1!);
    await tranches.watch();
    h.hub.dropHold(t1!.payment_hash);
    await tranches.watch();
    expect((await trancheRows(c.id))[0]!.status).toBe("failed");
    const alert = await h.db.selectFrom("ops_alert").selectAll().where("kind", "=", "tranche_lost").executeTakeFirst();
    expect(alert?.message).toContain("Tranche 1");
  });

  describe("when the builder's channel closes", () => {
    /** Three 200 CKB holds in a channel the hub then closes alone. */
    async function closedWithHolds(expiresInMs?: number) {
      const c = await campaign(100n, 6);
      const ts = await tranches.requestTranches(c.id, builderId, 3);
      for (const t of ts) receive(t);
      await tranches.watch();
      const channel = h.hub.forceClose(BUILDER_NODE);
      // A settle is accepted, but the money moves only once the hub's claim is on chain.
      for (const t of ts) h.hub.offlinePayers.add(t.payment_hash);
      if (expiresInMs !== undefined) for (const t of channel.pendingTlcs) t.expiry = new Date(Date.now() + expiresInMs);
      const lostAlerts = async () => (await h.db.selectFrom("ops_alert").select("id").where("kind", "=", "tranche_lost").where("message", "like", `%${c.id}%`).execute()).length;
      return { c, ts, channel, lostAlerts };
    }

    it("keeps paying testers from its holds, collects them on chain and gives back the rest", async () => {
      const { c, ts, lostAlerts } = await closedWithHolds();
      await tranches.watch();
      await tranches.watch();
      const kept = await trancheRows(c.id);
      expect(kept.map((r) => r.status)).toEqual(["received", "received", "received"]);
      expect(kept.every((r) => r.channel_closed_at !== null)).toBe(true);
      expect(await lostAlerts()).toBe(0);
      const events = await h.db.selectFrom("ledger_event").select("type").where("campaign_id", "=", c.id).where("type", "=", "tranche.channel_closed").execute();
      expect(events).toHaveLength(3);
      expect((await campaignBudget(h.db, c.id)).locked).toBe(600n * CKB);

      const told: string[] = [];
      const stop = h.bus.subscribe((e) => "campaignId" in e && e.campaignId === c.id && told.push(e.type));
      // Two approvals use the first hold up: paid at once, and the hold settled.
      const first = [await approvedPayout(c.id, 100n), await approvedPayout(c.id, 100n)];
      await payouts.settle();
      const paid = async (id: string) => (await h.db.selectFrom("payout").select("status").where("id", "=", id).executeTakeFirstOrThrow()).status;
      expect(await Promise.all(first.map((p) => paid(p.id)))).toEqual(["paid", "paid"]);
      expect((await trancheRows(c.id)).map((r) => r.status)).toEqual(["settling", "received", "received"]);
      expect(told).toContain("campaign.updated"); // the builder's page says that it is collected on chain
      stop();
      // The next one waits until the hub has collected: Proba fronts one hold, never more.
      const third = await approvedPayout(c.id, 100n);
      await payouts.settle();
      expect(await paid(third.id)).toBe("ready");
      h.hub.completeSettlement(ts[0]!.payment_hash);
      await tranches.watch();
      await h.db.updateTable("payout").set({ next_attempt_at: new Date(0) }).where("id", "=", third.id).execute();
      await payouts.settle();
      expect(await paid(third.id)).toBe("paid");

      // At the close the used hold is settled, its rest is refunded, and the untouched one is left to run out.
      await h.db.updateTable("campaign").set({ status: "closing", finalizing_at: new Date() }).where("id", "=", c.id).execute();
      await tranches.finalize(c.id);
      h.hub.completeSettlement(ts[1]!.payment_hash);
      await tranches.watch();
      expect((await trancheRows(c.id)).map((r) => r.status)).toEqual(["settled", "settled", "cancelled"]);
      const refunds = await h.db.selectFrom("payout").select("amount_shannons").where("campaign_id", "=", c.id).where("kind", "=", "refund").execute();
      expect(refunds.map((r) => r.amount_shannons)).toEqual([100n * CKB]);
    });

    it("looks at the closed channels again before it gives a hold up: another one closed in the same moment", async () => {
      const other = "02".padEnd(66, "8");
      const c = await campaign(100n, 4);
      const d = await campaign(100n, 4);
      const [a1, a2] = await tranches.requestTranches(c.id, builderId, 2);
      const [b1, b2] = await tranches.requestTranches(d.id, builderId, 2);
      const window = (t: { final_expiry_delta_ms: bigint }) => Number(t.final_expiry_delta_ms) + 4 * 3_600_000;
      for (const t of [a1!, a2!]) h.hub.receiveHold(t.payment_hash, BUILDER_NODE, window(t));
      for (const t of [b1!, b2!]) h.hub.receiveHold(t.payment_hash, other, window(t));
      await tranches.watch();
      h.hub.forceClose(BUILDER_NODE);
      // The other builder's channel closes right after the closed ones were read for the first hold.
      const list = h.hub.listChannels.bind(h.hub);
      let closing = false;
      const spy = vi.spyOn(h.hub, "listChannels").mockImplementation(async (p) => {
        const answer = structuredClone(await list(p));
        if (p?.includeClosed && !closing) {
          closing = true;
          h.hub.forceClose(other);
        }
        return answer;
      });
      await tranches.watch();
      spy.mockRestore();
      await tranches.watch();
      for (const id of [c.id, d.id]) {
        const rows = await trancheRows(id);
        expect(rows.map((r) => r.status)).toEqual(["received", "received"]);
        expect(rows.every((r) => r.channel_closed_at !== null)).toBe(true);
      }
    });

    it("decides them early enough to collect them on chain, and gives up one with too little time", async () => {
      const soon = await closedWithHolds(4 * 3_600_000 + 60_000);
      await tranches.watch();
      const rows = await trancheRows(soon.c.id);
      expect(rows.map((r) => r.status)).toEqual(["received", "received", "received"]);
      for (const r of rows) expect(r.settle_deadline_at!.getTime()).toBeLessThan(Date.now() + 61_000);
      // Less than that, but enough: at once.
      const tight = await closedWithHolds(3 * 3_600_000);
      await tranches.watch();
      expect((await trancheRows(tight.c.id)).map((r) => r.status)).toEqual(["received", "received", "received"]);
      expect(await tight.lostAlerts()).toBe(0);
      await tranches.guardDeadlines();
      expect((await trancheRows(tight.c.id)).filter((r) => r.status === "received")).toEqual([]);
      const late = await closedWithHolds(110 * 60_000);
      await tranches.watch();
      expect((await trancheRows(late.c.id)).map((r) => r.status)).toEqual(["failed", "failed", "failed"]);
      expect(await late.lostAlerts()).toBe(3);
    });

    it("counts a hold that arrived just before, and marks one that was being settled", async () => {
      const c = await campaign(100n, 4);
      const [a, b] = await tranches.requestTranches(c.id, builderId, 2);
      receive(a!);
      await tranches.watch();
      h.hub.offlinePayers.add(a!.payment_hash);
      expect(await tranches.settle((await trancheRows(c.id))[0]!, "test")).toBe("settling");
      receive(b!);
      h.hub.forceClose(BUILDER_NODE);
      await tranches.watch();
      await tranches.watch();
      const rows = await trancheRows(c.id);
      expect(rows.map((r) => r.status)).toEqual(["settling", "received"]);
      expect(rows.every((r) => r.channel_closed_at !== null)).toBe(true);
      h.hub.completeSettlement(a!.payment_hash);
      await tranches.watch();
      expect((await trancheRows(c.id))[0]!.status).toBe("settled");
    });
  });

  describe("a builder's wallet that has gone quiet", () => {
    const seen = (at: Date | null, away: Date | null = null) => h.db.updateTable("fiber_node").set({ last_seen_online: at, away_at: away }).where("pubkey", "=", BUILDER_NODE).execute();
    afterEach(() => seen(null));

    it.each([
      ["asleep for two minutes", () => seen(new Date(Date.now() - 120_000)), false],
      ["whose page said goodbye", () => seen(new Date(Date.now() - 5000), new Date()), false],
      ["that is awake", () => seen(new Date()), true],
      ["run by a server, which never reports", () => seen(null), true],
    ])("%s", async (_who, set, stays) => {
      const c = await campaign(100n, 4);
      const ts = await tranches.requestTranches(c.id, builderId, 2);
      for (const t of ts) receive(t);
      await tranches.watch();
      h.hub.onlinePeers.add(BUILDER_NODE);
      await set();
      // The hub hangs up before it asks for an answer, so that the wallet can answer when it is back.
      const settleInvoice = vi.spyOn(h.hub, "settleInvoice").mockImplementationOnce(async () => void expect(h.hub.onlinePeers.has(BUILDER_NODE)).toBe(stays));
      expect(await tranches.settle((await trancheRows(c.id))[0]!, "test")).toBe("settling");
      settleInvoice.mockRestore();
      h.hub.onlinePeers.add(BUILDER_NODE);
      await h.db.updateTable("campaign").set({ status: "closing", finalizing_at: new Date() }).where("id", "=", c.id).execute();
      await tranches.finalize(c.id);
      expect((await trancheRows(c.id))[1]!.status).toBe("cancelled");
      expect(h.hub.onlinePeers.has(BUILDER_NODE)).toBe(stays);
    });
  });

  it("does not call a hold lost that was cancelled while the watcher was looking at it", async () => {
    const c = await campaign(100n, 4);
    const ts = await tranches.requestTranches(c.id, builderId, 2);
    for (const t of ts) receive(t);
    await tranches.watch();
    await h.db.updateTable("campaign").set({ status: "closing", finalizing_at: new Date() }).where("id", "=", c.id).execute();
    // The watcher has read its rows as received; the campaign closes before it asks the hub about them.
    const ask = h.hub.getInvoiceStatus.bind(h.hub);
    const spy = vi.spyOn(h.hub, "getInvoiceStatus").mockImplementationOnce(async (hash) => {
      await tranches.finalize(c.id);
      return ask(hash);
    });
    await tranches.watch();
    spy.mockRestore();
    expect((await trancheRows(c.id)).map((r) => r.status)).toEqual(["cancelled", "cancelled"]);
    const events = await h.db.selectFrom("ledger_event").select("type").where("campaign_id", "=", c.id).where("type", "in", ["tranche.lost", "tranche.cancelled"]).execute();
    expect(events.map((e) => e.type)).toEqual(["tranche.cancelled", "tranche.cancelled"]);
    const alerts = await h.db.selectFrom("ops_alert").select("id").where("kind", "=", "tranche_lost").where("message", "like", `%${c.id}%`).execute();
    expect(alerts).toHaveLength(0);
  });

  /** A closing campaign with one 200 CKB hold, 100 CKB of it paid out, whose builder's channel closed before the settle completed. */
  async function settlingOnChain() {
    const c = await campaign(100n, 2);
    const [t] = await tranches.requestTranches(c.id, builderId, 1);
    receive(t!);
    await tranches.watch();
    await approvedPayout(c.id, 100n);
    await payouts.settle();
    h.hub.offlinePayers.add(t!.payment_hash);
    await h.db.updateTable("campaign").set({ status: "closing", finalizing_at: new Date() }).where("id", "=", c.id).execute();
    await tranches.finalize(c.id);
    h.hub.dropHold(t!.payment_hash);
    const refunds = () => h.db.selectFrom("payout").select("amount_shannons").where("campaign_id", "=", c.id).where("kind", "=", "refund").execute();
    const openAlerts = () => h.db.selectFrom("ops_alert").select("kind").where("message", "like", `%${c.id}%`).where("resolved_at", "is", null).execute();
    return { c, t: t!, refunds, openAlerts, status: async () => (await trancheRows(c.id))[0]!.status };
  }

  it("waits for a settle the hub collects on chain after the builder's channel closed, then refunds the rest", async () => {
    const x = await settlingOnChain();
    await tranches.watch();
    expect(await x.status()).toBe("settling");
    expect(await x.refunds()).toHaveLength(0);
    h.hub.completeSettlement(x.t.payment_hash); // the hub's claim is on chain
    await tranches.watch();
    expect(await x.status()).toBe("settled");
    expect((await x.refunds()).map((r) => r.amount_shannons)).toEqual([100n * CKB]);
    expect(await x.openAlerts()).toHaveLength(0);
  });

  it("gives up a settle a day after the hold ran out, and still counts and refunds money that comes later", async () => {
    const x = await settlingOnChain();
    await h.db.updateTable("tranche").set({ tlc_expiry_at: new Date(Date.now() - 25 * 3_600_000) }).where("id", "=", x.t.id).execute();
    await tranches.watch();
    expect(await x.status()).toBe("failed");
    expect((await x.openAlerts()).map((a) => a.kind)).toEqual(["tranche_lost"]);
    expect(await tranches.recoverLate()).toBe(0);
    h.hub.completeSettlement(x.t.payment_hash);
    expect(await tranches.recoverLate()).toBe(1);
    expect(await x.status()).toBe("settled");
    expect((await x.refunds()).map((r) => r.amount_shannons)).toEqual([100n * CKB]);
    expect(await x.openAlerts()).toHaveLength(0);
    expect(await tranches.recoverLate()).toBe(0);
    expect(await verifyLedger(h.db, x.c.id)).toBeNull();
  });

  it("tells the operator when money comes in after the builder's one refund went out", async () => {
    const x = await settlingOnChain();
    await h.db.updateTable("tranche").set({ tlc_expiry_at: new Date(Date.now() - 25 * 3_600_000) }).where("id", "=", x.t.id).execute();
    await tranches.watch();
    await h.db.transaction().execute((tx) => payouts.createPayout(tx, { campaignId: x.c.id, submissionId: null, kind: "refund", payeeAccountId: builderId, payeePubkey: BUILDER_NODE, amount: 30n * CKB, description: "earlier refund", invoice: null }));
    h.hub.completeSettlement(x.t.payment_hash);
    await tranches.recoverLate();
    expect(await x.refunds()).toHaveLength(1);
    const alert = await h.db.selectFrom("ops_alert").select(["message"]).where("kind", "=", "refund_short").where("message", "like", `%${x.c.id}%`).executeTakeFirst();
    expect(alert?.message).toContain("70 CKB");
  });

  it("writes to the ledger without a deadlock while somebody changes the campaign", async () => {
    const c = await campaign(100n, 2);
    let payment: Promise<unknown> | undefined;
    // Whoever changes a campaign holds its row and then writes to its ledger; a payout or a hold writes there directly.
    await h.db.transaction().execute(async (tx) => {
      await tx.selectFrom("campaign").select("id").where("id", "=", c.id).forUpdate().execute();
      payment = h.db.transaction().execute((other) => appendLedger(other, { campaignId: c.id, type: "test.payment" }));
      await new Promise((r) => setTimeout(r, 200));
      await appendLedger(tx, { campaignId: c.id, type: "test.change" });
    });
    await payment;
    const rows = await h.db.selectFrom("ledger_event").select("type").where("campaign_id", "=", c.id).orderBy("seq").execute();
    expect(rows.map((r) => r.type)).toEqual(["test.change", "test.payment"]);
    expect(await verifyLedger(h.db, c.id)).toBeNull();
  });

  it("never records a settle of a cancelled invoice as a settlement", async () => {
    const c = await campaign(100n, 2);
    const [t1] = await tranches.requestTranches(c.id, builderId, 1);
    receive(t1!);
    await tranches.watch();
    await h.hub.cancelInvoice(t1!.payment_hash); // cancelled on the hub, the database still says received
    const fresh = (await trancheRows(c.id))[0]!;
    expect(await tranches.settle(fresh, "test")).toBe("failed");
    expect((await trancheRows(c.id))[0]!.status).toBe("failed");
    const settledEvents = await h.db.selectFrom("ledger_event").select("type").where("campaign_id", "=", c.id).where("type", "=", "tranche.settled").execute();
    expect(settledEvents).toHaveLength(0);
  });

  it("does not call a hold cancelled when the hub already holds its preimage", async () => {
    const c = await campaign(100n, 2);
    const [t1] = await tranches.requestTranches(c.id, builderId, 1);
    receive(t1!);
    await tranches.watch();
    h.hub.offlinePayers.add(t1!.payment_hash);
    // A settle whose response was lost: the hub has the preimage, the database still says received.
    await h.hub.settleInvoice(t1!.payment_hash, `0x${box.open(t1!.preimage_enc).toString("hex")}`);
    await h.db.updateTable("campaign").set({ status: "closing", finalizing_at: new Date() }).where("id", "=", c.id).execute();
    await tranches.finalize(c.id);
    expect((await trancheRows(c.id))[0]!.status).toBe("settling");
    const cancelled = await h.db.selectFrom("ledger_event").select("type").where("campaign_id", "=", c.id).where("type", "=", "tranche.cancelled").execute();
    expect(cancelled).toHaveLength(0);
  });

  it("waits for the watcher to see a hold's TLC before marking it received", async () => {
    const c = await campaign(100n, 2);
    const [t1] = await tranches.requestTranches(c.id, builderId, 1);
    h.hub.holdInvoices.get(t1!.payment_hash)!.status = "Received"; // invoice says Received, TLC not listed yet
    await tranches.watch();
    expect((await trancheRows(c.id))[0]!.status).toBe("requested");
    h.hub.holdInvoices.get(t1!.payment_hash)!.status = "Open";
    receive(t1!);
    await tranches.watch();
    const row = (await trancheRows(c.id))[0]!;
    expect(row.status).toBe("received");
    expect(row.settle_deadline_at).not.toBeNull();
  });

  it("queues at most one refund per campaign", async () => {
    const c = await campaign(100n, 4);
    const ts = await tranches.requestTranches(c.id, builderId, 2);
    for (const t of ts) receive(t);
    await tranches.watch();
    await approvedPayout(c.id, 100n);
    await payouts.settle();
    await h.db.updateTable("campaign").set({ status: "closing", finalizing_at: new Date() }).where("id", "=", c.id).execute();
    await Promise.all([tranches.finalize(c.id), tranches.finalize(c.id)]);
    const refunds = await h.db.selectFrom("payout").select("amount_shannons").where("campaign_id", "=", c.id).where("kind", "=", "refund").execute();
    expect(refunds).toHaveLength(1);
    expect(refunds[0]!.amount_shannons).toBe(100n * CKB);
  });
});
