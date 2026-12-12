import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { createHarness, type Harness } from "./harness.js";
import { fakeInvoice, newPreimage } from "../src/fiber/fake-hub.js";
import { PayoutService, InvoiceRejected } from "../src/services/payouts.js";
import { verifyLedger } from "../src/services/ledger.js";

const PAYEE = "03".padEnd(66, "b");
const AMOUNT = 100_000_000n;

let h: Harness;
let clock: Date;
let svc: PayoutService;
let tester: string;

beforeAll(async () => {
  h = await createHarness();
  tester = (await h.login("tester")).accountId;
});
afterAll(async () => h.close());

beforeEach(() => {
  clock = new Date();
  svc = new PayoutService(h.db, h.hub, h.bus, { pollWindowMs: 0, now: () => clock });
  h.hub.onlinePeers.clear();
  h.hub.channels.clear();
  h.hub.addPayee(PAYEE);
});

function advance(ms: number) {
  clock = new Date(clock.getTime() + ms);
}

async function readyPayout(opts: { expiresInS?: number } = {}) {
  const { preimage, paymentHash } = newPreimage();
  const description = `proba:v1:probe:00000000-0000-4000-8000-000000000000:${randomUUID()}:${"a".repeat(64)}`;
  const invoice = fakeInvoice({ amount: AMOUNT, paymentHash, description, payeePubkey: PAYEE, preimage, expiresInS: opts.expiresInS });
  const row = await h.db
    .insertInto("payout")
    .values({ payee_account_id: tester, payee_pubkey: PAYEE, kind: "probe", amount_shannons: AMOUNT, description, invoice, payment_hash: paymentHash, status: "ready", next_attempt_at: clock, invoice_expires_at: new Date(clock.getTime() + (opts.expiresInS ?? 7 * 86_400) * 1000) })
    .returningAll()
    .executeTakeFirstOrThrow();
  return { row, preimage, paymentHash, invoice, description };
}

async function status(id: string) {
  return h.db.selectFrom("payout").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
}

async function attempts(id: string) {
  return h.db.selectFrom("payout_attempt").selectAll().where("payout_id", "=", id).orderBy("started_at").execute();
}

describe("payout outbox", () => {
  it("pays a ready payout once and records the receipt in the ledger", async () => {
    const p = await readyPayout();
    await svc.settle();
    const row = await status(p.row.id);
    expect(row.status).toBe("paid");
    expect(row.preimage).toBe(p.preimage);
    expect(h.hub.sendLog.filter((x) => x === p.paymentHash)).toHaveLength(1);
    expect((await attempts(p.row.id)).map((a) => a.outcome)).toEqual(["success"]);
    const ev = await h.db.selectFrom("ledger_event").selectAll().where("ref_id", "=", p.row.id).executeTakeFirstOrThrow();
    expect(ev.type).toBe("payout.paid");
    expect(await verifyLedger(h.db, null)).toBeNull();
  });

  it("treats a send timeout as unknown and resolves it with get_payment, never a second send", async () => {
    const p = await readyPayout();
    h.hub.sendScripts.set(p.paymentHash, ["timeout"]);
    await svc.settle();
    expect((await status(p.row.id)).status).toBe("sending");
    advance(5000);
    await svc.settle();
    expect((await status(p.row.id)).status).toBe("paid");
    expect(h.hub.sendLog.filter((x) => x === p.paymentHash)).toHaveLength(1);
  });

  it("resends after a 429 only because fnn has no session for the hash", async () => {
    const p = await readyPayout();
    h.hub.sendScripts.set(p.paymentHash, ["rate_limited"]);
    await svc.settle();
    advance(5000);
    await svc.settle();
    const row = await status(p.row.id);
    expect(row.status).toBe("paid");
    expect((await attempts(p.row.id)).map((a) => a.outcome)).toEqual(["unknown", "success"]);
  });

  it("waits for an offline payee without sending, then pays once on presence", async () => {
    const p = await readyPayout();
    h.hub.onlinePeers.clear();
    await svc.settle();
    expect((await status(p.row.id)).status).toBe("waiting_payee");
    expect(h.hub.sendLog).not.toContain(p.paymentHash);
    h.hub.onlinePeers.add(PAYEE);
    expect(await svc.wakePayee(PAYEE)).toBe(1);
    await svc.settle();
    expect((await status(p.row.id)).status).toBe("paid");
    expect(h.hub.sendLog.filter((x) => x === p.paymentHash)).toHaveLength(1);
  });

  it("retries a just-reconnected payee within seconds after 'no path found'", async () => {
    const p = await readyPayout();
    h.hub.sendScripts.set(p.paymentHash, ["no_path"]);
    await svc.settle();
    const row = await status(p.row.id);
    expect(row.status).toBe("waiting_payee");
    expect(row.next_attempt_at.getTime() - clock.getTime()).toBeLessThanOrEqual(3000);
    advance(3000);
    await svc.settle();
    expect((await status(p.row.id)).status).toBe("paid");
  });

  it("may resend after fnn reports the previous attempt Failed", async () => {
    const p = await readyPayout();
    h.hub.sendScripts.set(p.paymentHash, ["fail"]);
    await svc.settle();
    expect((await status(p.row.id)).status).toBe("ready");
    advance(60_000);
    await svc.settle();
    const row = await status(p.row.id);
    expect(row.status).toBe("paid");
    expect(row.attempts).toBe(2);
  });

  it("never sends one payout twice from concurrent workers", async () => {
    const p = await readyPayout();
    h.hub.sendScripts.set(p.paymentHash, ["inflight"]);
    const other = new PayoutService(h.db, h.hub, h.bus, { pollWindowMs: 0, now: () => clock });
    await Promise.all([svc.drain(), other.drain(), svc.drain(), other.drain()]);
    await Promise.all([svc.settle(), other.settle()]);
    expect(h.hub.sendLog.filter((x) => x === p.paymentHash)).toHaveLength(1);
    h.hub.completeInflight(p.paymentHash, p.preimage);
    advance(91_000);
    await Promise.all([svc.settle(), other.settle()]);
    expect((await status(p.row.id)).status).toBe("paid");
    expect(h.hub.sendLog.filter((x) => x === p.paymentHash)).toHaveLength(1);
  });

  it("asks for a new invoice when the current one is about to expire", async () => {
    const p = await readyPayout({ expiresInS: 300 });
    await svc.settle();
    const row = await status(p.row.id);
    expect(row.status).toBe("needs_invoice");
    expect(row.invoice).toBeNull();
    expect(h.hub.sendLog).not.toContain(p.paymentHash);
  });

  it("gives up after the attempt limit and raises an ops alert", async () => {
    const limited = new PayoutService(h.db, h.hub, h.bus, { pollWindowMs: 0, now: () => clock, maxAttempts: 2 });
    const p = await readyPayout();
    h.hub.sendScripts.set(p.paymentHash, ["fail", "fail", "fail"]);
    for (let i = 0; i < 4; i++) {
      await limited.settle();
      advance(10 * 60_000);
    }
    expect((await status(p.row.id)).status).toBe("failed_final");
    const alert = await h.db.selectFrom("ops_alert").selectAll().where("kind", "=", "payout_failed_final").executeTakeFirst();
    expect(alert).toBeTruthy();
  });
});

describe("invoice validation", () => {
  const base = () => {
    const { paymentHash } = newPreimage();
    return { amount: AMOUNT, paymentHash, description: `proba:v1:base:${randomUUID()}:${randomUUID()}:${"c".repeat(64)}`, payeePubkey: PAYEE };
  };
  const expect_ = (f: ReturnType<typeof base>) => ({ amount: f.amount, description: f.description, payeePubkey: PAYEE, minRemainingS: 3600 });

  it("accepts a matching invoice", async () => {
    const f = base();
    const parsed = await svc.validateInvoice(fakeInvoice(f), expect_(f));
    expect(parsed.paymentHash).toBe(f.paymentHash);
  });

  it.each([
    ["wrong_network", { currency: "Fibb" }],
    ["wrong_amount", { amount: AMOUNT + 1n }],
    ["wrong_description", { description: "proba:v1:base:other" }],
    ["wrong_payee", { payeePubkey: "02".padEnd(66, "c") }],
    ["wrong_hash_algorithm", { hashAlgorithm: "ckb_hash" as const }],
    ["expiring", { expiresInS: 60 }],
  ])("rejects %s", async (code, patch) => {
    const f = base();
    await expect(svc.validateInvoice(fakeInvoice({ ...f, ...patch }), expect_(f))).rejects.toMatchObject({ code });
  });

  it("rejects a payment hash that was already used", async () => {
    const p = await readyPayout();
    const f = { ...base(), paymentHash: p.paymentHash };
    await expect(svc.validateInvoice(fakeInvoice(f), expect_(f))).rejects.toBeInstanceOf(InvoiceRejected);
  });
});

describe("outbox hardening", () => {
  it("pins every send's TLC window to the invoice's final delta plus 4 hours", async () => {
    const p = await readyPayout();
    await svc.settle();
    const sent = h.hub.sendParams.find((x) => x.invoice === p.invoice);
    expect(sent?.tlcExpiryLimitMs).toBe(9_600_000n + 4n * 3_600_000n);
  });

  it("refuses a payee invoice that asks for a payment window over a day", async () => {
    const f = newPreimage();
    const description = `proba:v1:base:${randomUUID()}:${randomUUID()}:${"a".repeat(64)}`;
    const inv = fakeInvoice({ amount: AMOUNT, paymentHash: f.paymentHash, description, payeePubkey: PAYEE });
    const parse = h.hub.parseInvoice.bind(h.hub);
    h.hub.parseInvoice = async (i: string) => ({ ...(await parse(i)), finalExpiryDeltaMs: 25n * 3_600_000n });
    try {
      await expect(svc.validateInvoice(inv, { amount: AMOUNT, description, payeePubkey: PAYEE, minRemainingS: 60 })).rejects.toMatchObject({ code: "final_delta_too_long" });
    } finally {
      h.hub.parseInvoice = parse;
    }
  });

  it("does not send when the leased row changed underneath (wallet replaced mid-lease)", async () => {
    const p = await readyPayout();
    // Simulate the race: the row is nulled after the lease, before the send.
    const lease = (svc as unknown as { lease: (n: number) => Promise<unknown[]> }).lease.bind(svc);
    (svc as unknown as { lease: (n: number) => Promise<unknown[]> }).lease = async (n: number) => {
      const rows = await lease(n);
      await h.db.updateTable("payout").set({ status: "needs_invoice", invoice: null, payment_hash: null }).where("id", "=", p.row.id).execute();
      return rows;
    };
    await svc.drain();
    await svc.settle();
    expect(h.hub.sendLog).not.toContain(p.paymentHash);
    expect((await status(p.row.id)).status).toBe("needs_invoice");
  });

  it("will not ask for a new invoice while an earlier send of the payout is unresolved, and finds a late success", async () => {
    const p = await readyPayout();
    h.hub.sendScripts.set(p.paymentHash, ["inflight"]);
    await svc.settle();
    // The payee's wallet is replaced; the in-flight attempt keeps the payout untouched by registerNode, but even
    // if the hash were dropped the outbox resolves the earlier attempt first.
    await h.db.updateTable("payout").set({ invoice: null, payment_hash: null, status: "ready", next_attempt_at: clock }).where("id", "=", p.row.id).execute();
    await svc.settle();
    expect((await status(p.row.id)).status).toBe("ready");
    h.hub.completeInflight(p.paymentHash, p.preimage);
    advance(20_000);
    await svc.settle();
    const row = await status(p.row.id);
    expect(row.status).toBe("paid");
    expect(row.payment_hash).toBe(p.paymentHash);
    expect(h.hub.sendLog.filter((x) => x === p.paymentHash)).toHaveLength(1);
  });
});

