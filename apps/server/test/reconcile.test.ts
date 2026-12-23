import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { createHarness, type Harness } from "./harness.js";
import { fakeInvoice, newPreimage } from "../src/fiber/fake-hub.js";
import { reconcile, payoutsFrozen } from "../src/services/reconcile.js";

const PAYEE = "03".padEnd(66, "c");
let h: Harness;
let tester: string;

beforeAll(async () => {
  h = await createHarness();
  tester = (await h.login("tester")).accountId;
  h.hub.addPayee(PAYEE);
});
afterAll(async () => h.close());

async function payout(status: "ready" | "paid") {
  const { preimage, paymentHash } = newPreimage();
  const description = `proba:v1:probe:00000000-0000-4000-8000-000000000000:${randomUUID()}:${"e".repeat(64)}`;
  const invoice = fakeInvoice({ amount: 1n, paymentHash, description, payeePubkey: PAYEE, preimage });
  return h.db
    .insertInto("payout")
    .values({ payee_account_id: tester, payee_pubkey: PAYEE, kind: "probe", amount_shannons: 1n, description, invoice, payment_hash: paymentHash, status, paid_at: status === "paid" ? new Date() : null })
    .returningAll()
    .executeTakeFirstOrThrow();
}

describe("reconciliation", () => {
  it("finds nothing when the database and the hub agree", async () => {
    await payout("ready");
    await h.payouts.settle();
    const r = await reconcile(h.db, h.hub, h.payouts);
    expect(r.mismatches).toEqual([]);
    expect(r.frozen).toBe(false);
  });

  it("freezes payouts and alerts when a paid payout has no successful hub payment", async () => {
    await payout("paid"); // the hub never sent it
    const r = await reconcile(h.db, h.hub, h.payouts);
    expect(r.mismatches.map((m) => m.kind)).toContain("paid_not_success");
    expect(r.frozen).toBe(true);
    expect(await payoutsFrozen(h.db)).toBe(true);
    const fresh = await payout("ready");
    await h.payouts.drain();
    expect((await h.db.selectFrom("payout").select("status").where("id", "=", fresh.id).executeTakeFirstOrThrow()).status).toBe("ready");
    const alert = await h.db.selectFrom("ops_alert").selectAll().where("kind", "=", "reconciliation").executeTakeFirst();
    expect(alert?.message).toContain("mismatch");
  });
});

describe("a settled hold that is not in yet", () => {
  it("is the wallet's to complete after 30 minutes, and in a closed channel the hub's to collect on chain, for 6 hours", async () => {
    const builder = (await h.login("builder")).accountId;
    const c = await h.db
      .insertInto("campaign")
      .values({ slug: `c-${randomUUID().slice(0, 8)}`, builder_id: builder, template: "validation_pack", title: "Test", app_url: "https://example.com", ckb_usd_rate: "0.001", tester_cap: 1, status: "live" })
      .returning("id")
      .executeTakeFirstOrThrow();
    const { paymentHash } = newPreimage();
    const invoice = await h.hub.newHoldInvoice({ amount: 1n, paymentHash, description: "hold", finalExpiryDeltaMs: 280n * 60_000n, expirySeconds: 3600 });
    h.hub.receiveHold(paymentHash, PAYEE, 520 * 60_000);
    const ago = (min: number) => new Date(Date.now() - min * 60_000);
    const t = await h.db
      .insertInto("tranche")
      .values({ campaign_id: c.id, idx: 0, amount_shannons: 1n, payment_hash: paymentHash, preimage_enc: Buffer.alloc(32), invoice, final_expiry_delta_ms: 1n, tlc_expiry_limit_ms: 1n, hold_ms: 1n, status: "settling", settle_requested_at: ago(40) })
      .returning("id")
      .executeTakeFirstOrThrow();
    const kinds = async () => (await reconcile(h.db, h.hub, h.payouts)).mismatches.filter((m) => m.ref === t.id).map((m) => m.kind);
    expect(await kinds()).toEqual(["tranche_settling_long"]);
    await h.db.updateTable("tranche").set({ channel_closed_at: ago(45) }).where("id", "=", t.id).execute();
    expect(await kinds()).toEqual([]);
    // Settled long before the channel closed: the hub's time to collect it starts with the close.
    await h.db.updateTable("tranche").set({ settle_requested_at: ago(600) }).where("id", "=", t.id).execute();
    expect(await kinds()).toEqual([]);
    await h.db.updateTable("tranche").set({ channel_closed_at: ago(361) }).where("id", "=", t.id).execute();
    expect(await kinds()).toEqual(["tranche_collecting_long"]);
    await h.db.deleteFrom("tranche").where("id", "=", t.id).execute();
  });
});

describe("reconciliation alerts", () => {
  it("are written once per finding, replaced by a new one, and closed when all is well", async () => {
    await h.db.deleteFrom("ops_alert").execute();
    await h.db.deleteFrom("payout_attempt").execute();
    await h.db.deleteFrom("payout").execute();
    const open = async () => (await h.db.selectFrom("ops_alert").select("data").where("kind", "=", "reconciliation").where("resolved_at", "is", null).execute()).map((a) => (a.data as { mismatches: Array<{ ref: string }> }).mismatches.map((m) => m.ref).sort());
    const one = await payout("paid");
    await reconcile(h.db, h.hub, h.payouts);
    await reconcile(h.db, h.hub, h.payouts);
    expect(await open()).toEqual([[one.id]]);
    expect(await h.db.selectFrom("ops_alert").select("id").execute()).toHaveLength(1);
    const two = await payout("paid");
    await reconcile(h.db, h.hub, h.payouts);
    expect(await open()).toEqual([[one.id, two.id].sort()]);
    await h.db.deleteFrom("payout_attempt").execute();
    await h.db.deleteFrom("payout").execute();
    await reconcile(h.db, h.hub, h.payouts);
    expect(await open()).toEqual([]);
  });
});
