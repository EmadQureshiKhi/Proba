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
