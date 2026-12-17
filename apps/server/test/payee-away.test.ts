/**
 * fnn force-closes a channel whose peer leaves a payment unacknowledged for 30 s, and the hub can still list a peer
 * for a moment after its page has gone. So the outbox never starts a payment to a browser wallet that said goodbye
 * (page closed or reloaded) since its last presence, or that has gone quiet; presence brings the payout back.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { fakeInvoice, newPreimage } from "../src/fiber/fake-hub.js";
import { call, makeTester, setup, type TestEnv, type Tester } from "./fixtures.js";

const AMOUNT = 100_000_000n;
let env: TestEnv;

beforeAll(async () => {
  env = await setup();
});
afterAll(async () => env.close());

async function readyPayout(t: Tester) {
  const { preimage, paymentHash } = newPreimage();
  const description = `proba:v1:probe:00000000-0000-4000-8000-000000000000:${randomUUID()}:${"a".repeat(64)}`;
  const invoice = fakeInvoice({ amount: AMOUNT, paymentHash, description, payeePubkey: t.pubkey, preimage });
  const row = await env.h.db
    .insertInto("payout")
    .values({ payee_account_id: t.accountId, payee_pubkey: t.pubkey, kind: "probe", amount_shannons: AMOUNT, description, invoice, payment_hash: paymentHash, status: "ready", next_attempt_at: new Date(), invoice_expires_at: new Date(Date.now() + 86_400_000) })
    .returningAll()
    .executeTakeFirstOrThrow();
  return { row, paymentHash };
}

const row = (id: string) => env.h.db.selectFrom("payout").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
const sends = (hash: string) => env.h.hub.sendLog.filter((x) => x === hash).length;
const presence = (t: Tester, body: Record<string, unknown> = {}) => call(env.h, "POST", "/api/me/presence", { user: t, body });

describe("payments only start to a wallet that is there", () => {
  it("holds a payout after the page said goodbye, and pays it once on the next presence", async () => {
    const t = await makeTester(env.h);
    expect((await presence(t)).status).toBe(200);
    expect((await presence(t, { away: true })).status).toBe(200);
    const p = await readyPayout(t);
    await env.h.payouts.settle();
    const held = await row(p.row.id);
    expect(held.status).toBe("waiting_payee");
    expect(held.last_error).toBe("payee's page went away");
    expect(sends(p.paymentHash)).toBe(0);
    // Back (unlocked after a reload): presence wakes the payout and it is paid exactly once.
    expect((await presence(t)).status).toBe(200);
    await env.h.payouts.settle();
    expect((await row(p.row.id)).status).toBe("paid");
    expect(sends(p.paymentHash)).toBe(1);
  });

  it("holds a payout to a wallet that has gone quiet, even while the hub still lists it as a peer", async () => {
    const t = await makeTester(env.h);
    expect((await presence(t)).status).toBe(200);
    await env.h.db.updateTable("fiber_node").set({ last_seen_online: new Date(Date.now() - 120_000) }).where("pubkey", "=", t.pubkey).execute();
    const p = await readyPayout(t);
    await env.h.payouts.settle();
    expect((await row(p.row.id)).last_error).toBe("payee's wallet is not open");
    expect(sends(p.paymentHash)).toBe(0);
    expect((await presence(t)).status).toBe(200);
    await env.h.payouts.settle();
    expect((await row(p.row.id)).status).toBe("paid");
  });

  it("checks again at the last moment: a goodbye during the pre-send checks still stops the send", async () => {
    const t = await makeTester(env.h);
    expect((await presence(t)).status).toBe(200);
    const p = await readyPayout(t);
    // The goodbye lands while the outbox reads the hub's channels, after its first presence check.
    const hub = env.h.hub;
    const listChannels = hub.listChannels.bind(hub);
    hub.listChannels = async (q) => {
      await env.h.db.updateTable("fiber_node").set({ away_at: new Date(Date.now() + 1000) }).where("pubkey", "=", t.pubkey).execute();
      return listChannels(q);
    };
    try {
      await env.h.payouts.settle();
    } finally {
      hub.listChannels = listChannels;
    }
    const held = await row(p.row.id);
    expect(held.status).toBe("waiting_payee");
    expect(sends(p.paymentHash)).toBe(0);
    expect(await env.h.db.selectFrom("payout_attempt").select("id").where("payout_id", "=", p.row.id).execute()).toHaveLength(0);
  });

  it("pays nodes that never report presence (custody, the demo builder) as before", async () => {
    const t = await makeTester(env.h);
    const p = await readyPayout(t);
    await env.h.payouts.settle();
    expect((await row(p.row.id)).status).toBe("paid");
    expect(sends(p.paymentHash)).toBe(1);
  });
});
