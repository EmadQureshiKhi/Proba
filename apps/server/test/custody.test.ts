import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import type { Harness } from "./harness.js";
import { fakeInvoice, newPreimage } from "../src/fiber/fake-hub.js";
import { CustodyService, type CustodyNode } from "../src/services/custody.js";
import type { PaymentState } from "../src/fiber/hub.js";
import { activeNode, registerNode } from "../src/services/nodes.js";
import { liveCampaign, setup, type TestEnv } from "./fixtures.js";

const CUSTODY = "03".padEnd(66, "d");
const CKB = 100_000_000n;

class FakeCustodyNode implements CustodyNode {
  pubkey = CUSTODY;
  ckbAddress = "ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsqtvant0fv0wm288n5hepa40d46ynmv6xtsynusny";
  readonly paid = new Set<string>();
  failNext = false;
  async newInvoice(amount: bigint, description: string) {
    const { paymentHash, preimage } = newPreimage();
    return { invoice: fakeInvoice({ amount, paymentHash, description, payeePubkey: CUSTODY, preimage }), paymentHash };
  }
  async invoiceStatus(h: string) {
    return this.paid.has(h) ? "Paid" : "Open";
  }
  private payments = new Map<string, PaymentState>();
  async pay(invoice: string): Promise<PaymentState> {
    const f = JSON.parse(Buffer.from(invoice.slice(5), "base64url").toString()) as { paymentHash: string; preimage?: string };
    const s: PaymentState = { paymentHash: f.paymentHash, status: this.failNext ? "Failed" : "Success", preimage: this.failNext ? null : (f.preimage ?? null), fee: 1000n, failedError: this.failNext ? "no route" : null, createdAt: new Date(), updatedAt: new Date() };
    this.failNext = false;
    this.payments.set(f.paymentHash, s);
    return s;
  }
  async getPayment(h: string) {
    return this.payments.get(h) ?? null;
  }
}

let h: Harness;
let node: FakeCustodyNode;
let custody: CustodyService;
let tester: string;

let env: TestEnv;

beforeAll(async () => {
  env = await setup();
  h = env.h;
  node = new FakeCustodyNode();
  custody = new CustodyService(h.db, h.hub, node);
  tester = (await h.login("tester")).accountId;
});
afterAll(async () => env.close());

describe("custodial wallet", () => {
  it("enables once, and refuses an account whose browser wallet has a payment channel", async () => {
    await custody.enable(tester);
    await custody.enable(tester);
    expect((await activeNode(h.db, tester))?.custodial).toBe(true);
    const other = (await h.login("tester")).accountId;
    const browser = "02".padEnd(66, "1");
    await registerNode(h.db, other, browser, node.ckbAddress);
    h.hub.addPayee(browser);
    await expect(custody.enable(other)).rejects.toMatchObject({ code: "browser_wallet_exists" });
    expect((await activeNode(h.db, other))?.pubkey).toBe(browser);
  });

  it("switches a browser wallet that never got a channel (setup stopped) to custodial, moving its waiting payouts", async () => {
    const account = (await h.login("tester")).accountId;
    const browser = "02".padEnd(66, "7");
    await registerNode(h.db, account, browser, node.ckbAddress);
    const c = await liveCampaign(h, await h.login("builder"));
    const waiting = await h.db
      .insertInto("payout")
      .values({ campaign_id: c.id, payee_account_id: account, payee_pubkey: browser, kind: "base", amount_shannons: 10n * CKB, status: "waiting_payee", approved_at: new Date() } as never)
      .returning("id")
      .executeTakeFirstOrThrow();
    await custody.enable(account);
    const active = await activeNode(h.db, account);
    expect(active).toMatchObject({ custodial: true, pubkey: CUSTODY });
    const retired = await h.db.selectFrom("fiber_node").select("retired_at").where("pubkey", "=", browser).executeTakeFirstOrThrow();
    expect(retired.retired_at).not.toBeNull();
    const p = await h.db.selectFrom("payout").select(["status", "payee_pubkey"]).where("id", "=", waiting.id).executeTakeFirstOrThrow();
    expect(p).toEqual({ status: "needs_invoice", payee_pubkey: CUSTODY });
  });

  it("lets two custodial accounts share the custody node pubkey", async () => {
    const second = (await h.login("tester")).accountId;
    await custody.enable(second);
    expect((await activeNode(h.db, second))?.pubkey).toBe(CUSTODY);
  });

  it("issues payout invoices that pass Proba's own payout validation, and credits them only once paid", async () => {
    const description = `proba:v1:base:${randomUUID()}:${randomUUID()}:${"f".repeat(64)}`;
    const inv = await custody.issueInvoice(tester, 50n * CKB, description);
    const parsed = await h.payouts.validateInvoice(inv.invoice, { amount: 50n * CKB, description, payeePubkey: CUSTODY, minRemainingS: 3600 });
    expect(parsed.paymentHash).toBe(inv.paymentHash);
    expect(await custody.balance(tester)).toBe(0n);
    node.paid.add(inv.paymentHash);
    expect(await custody.refresh(tester)).toBe(1);
    expect(await custody.balance(tester)).toBe(50n * CKB);
  });

  it("tells an operator once when their shared channel has no room, and pays when there is", async () => {
    const account = (await h.login("tester")).accountId;
    await custody.enable(account);
    h.hub.addPayee(CUSTODY, 10n * CKB);
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) {
      const description = `proba:v1:probe:${randomUUID()}:${randomUUID()}:${"e".repeat(64)}`;
      const inv = await custody.issueInvoice(account, 50n * CKB, description);
      const row = await h.db
        .insertInto("payout")
        .values({ payee_account_id: account, payee_pubkey: CUSTODY, kind: "probe", amount_shannons: 50n * CKB, description, invoice: inv.invoice, payment_hash: inv.paymentHash, status: "ready", next_attempt_at: new Date(), invoice_expires_at: new Date(Date.now() + 86_400_000) })
        .returning("id")
        .executeTakeFirstOrThrow();
      ids.push(row.id);
    }
    await h.payouts.settle();
    const states = async () => (await h.db.selectFrom("payout").select("status").where("id", "in", ids).execute()).map((p) => p.status);
    expect(await states()).toEqual(["needs_capacity", "needs_capacity"]);
    expect(await h.db.selectFrom("ops_alert").select("message").where("kind", "=", "custody_full").execute()).toEqual([{ message: expect.stringMatching(/no room for a payout/) as string }]);
    h.hub.addPayee(CUSTODY);
    await h.db.updateTable("payout").set({ next_attempt_at: new Date() }).where("id", "in", ids).execute();
    await h.payouts.settle();
    expect(await states()).toEqual(["paid", "paid"]);
    expect((await h.db.selectFrom("ops_alert").select("resolved_at").where("kind", "=", "custody_full").executeTakeFirstOrThrow()).resolved_at).not.toBeNull();
  });

  it("spends a payout that has just arrived, before the periodic credit check has run", async () => {
    const account = (await h.login("tester")).accountId;
    await custody.enable(account);
    const credit = await custody.issueInvoice(account, 50n * CKB, "just paid");
    node.paid.add(credit.paymentHash);
    const { paymentHash, preimage } = newPreimage();
    const paid = await custody.pay(account, fakeInvoice({ amount: 10n * CKB, paymentHash, preimage, description: "app purchase", payeePubkey: "02".padEnd(66, "9") }), h.hub.pubkey);
    expect(paid.status).toBe("Success");
    expect(await custody.balance(account)).toBe(40n * CKB - 1000n);
  });

  it("pays from the balance, refuses overdrafts, and returns a failed payment's amount", async () => {
    const big = newPreimage();
    const tooMuch = fakeInvoice({ amount: 60n * CKB, paymentHash: big.paymentHash, description: "app", payeePubkey: "02".padEnd(66, "4") });
    await expect(custody.pay(tester, tooMuch, h.hub.pubkey)).rejects.toMatchObject({ code: "insufficient_balance" });
    const ok = newPreimage();
    const r = await custody.pay(tester, fakeInvoice({ amount: 10n * CKB, paymentHash: ok.paymentHash, description: "app", payeePubkey: "02".padEnd(66, "4"), preimage: ok.preimage }), h.hub.pubkey);
    expect(r.status).toBe("Success");
    expect(r.preimage).toBe(ok.preimage);
    expect(await custody.balance(tester)).toBe(40n * CKB - 1000n);
    const bad = newPreimage();
    node.failNext = true;
    const f = await custody.pay(tester, fakeInvoice({ amount: 10n * CKB, paymentHash: bad.paymentHash, description: "app", payeePubkey: "02".padEnd(66, "4") }), h.hub.pubkey);
    expect(f.status).toBe("Failed");
    expect(await custody.balance(tester)).toBe(40n * CKB - 1000n);
  });
});
