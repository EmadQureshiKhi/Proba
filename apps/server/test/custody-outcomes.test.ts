/**
 * Custodial payments whose outcome is not known at once (timeouts, rate limits, still in flight) and credits that
 * are never paid. The balance must never come back while a payment may still land, and nothing is polled forever.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "./harness.js";
import { fakeInvoice, newPreimage } from "../src/fiber/fake-hub.js";
import { RpcRemoteError, RpcTransportError, type FiberRpc } from "../src/fiber/rpc.js";
import type { PaymentState } from "../src/fiber/hub.js";
import { CustodyService, RpcCustodyNode, type CustodyNode } from "../src/services/custody.js";

const CUSTODY = "03".padEnd(66, "d");
const APP = "02".padEnd(66, "4");
const CKB = 100_000_000n;
const FEE = 1000n;

type Script = "success" | "fail" | "inflight" | "timeout_sent" | "timeout_lost" | "rate_limited" | "refused";

/** A custody node whose next sends follow a script; payments then complete when a test says so. */
class ScriptedCustodyNode implements CustodyNode {
  pubkey = CUSTODY;
  ckbAddress = "ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsqtvant0fv0wm288n5hepa40d46ynmv6xtsynusny";
  readonly invoiceStates = new Map<string, string>();
  readonly payments = new Map<string, PaymentState>();
  readonly preimages = new Map<string, string>();
  readonly scripts: Script[] = [];
  sends = 0;
  getPaymentFails = false;

  async newInvoice(amount: bigint, description: string) {
    const { paymentHash, preimage } = newPreimage();
    return { invoice: fakeInvoice({ amount, paymentHash, description, payeePubkey: CUSTODY, preimage }), paymentHash };
  }
  async invoiceStatus(h: string) {
    return this.invoiceStates.get(h) ?? "Open";
  }
  private state(hash: string, status: PaymentState["status"], extra: Partial<PaymentState> = {}): PaymentState {
    const s: PaymentState = { paymentHash: hash, status, preimage: null, fee: 0n, failedError: null, createdAt: new Date(), updatedAt: new Date(), ...extra };
    this.payments.set(hash, s);
    return s;
  }
  async pay(invoice: string): Promise<PaymentState> {
    const f = JSON.parse(Buffer.from(invoice.slice(5), "base64url").toString()) as { paymentHash: string; preimage?: string };
    this.sends++;
    if (f.preimage) this.preimages.set(f.paymentHash, f.preimage);
    switch (this.scripts.shift() ?? "success") {
      case "success":
        return this.state(f.paymentHash, "Success", { preimage: f.preimage ?? null, fee: FEE });
      case "fail":
        return this.state(f.paymentHash, "Failed", { failedError: "no route" });
      case "inflight":
        return this.state(f.paymentHash, "Inflight");
      case "timeout_sent":
        this.state(f.paymentHash, "Inflight");
        throw new RpcTransportError("send_payment", "timeout", "request timed out");
      case "timeout_lost":
        throw new RpcTransportError("send_payment", "network", "connection reset");
      case "rate_limited":
        this.state(f.paymentHash, "Inflight");
        throw new RpcTransportError("send_payment", "rate_limited", "HTTP 429 from fnn", 429);
      case "refused":
        throw new RpcRemoteError("send_payment", -32000, "Send payment error: Failed to build route, PathFind error: no path found");
    }
  }
  async getPayment(h: string) {
    if (this.getPaymentFails) throw new RpcTransportError("get_payment", "network", "connection reset");
    return this.payments.get(h) ?? null;
  }
  /** Test helper: an in-flight payment completes. */
  complete(h: string) {
    this.state(h, "Success", { preimage: this.preimages.get(h) ?? null, fee: FEE });
  }
  /** Test helper: an in-flight payment fails for good. */
  fail(h: string) {
    this.state(h, "Failed", { failedError: "WaitingTlcAck" });
  }
}

let h: Harness;
let node: ScriptedCustodyNode;
let custody: CustodyService;
let clock = new Date();

beforeAll(async () => {
  h = await createHarness();
  node = new ScriptedCustodyNode();
  custody = new CustodyService(h.db, h.hub, node, { pollWindowMs: 30, pollIntervalMs: 5, now: () => clock });
});
afterAll(async () => h.close());

/** A custodial account holding `amount`, credited through a paid custody invoice. */
async function fundedAccount(amount: bigint): Promise<string> {
  const accountId = (await h.login("tester")).accountId;
  await custody.enable(accountId);
  if (amount > 0n) {
    const inv = await custody.issueInvoice(accountId, amount, "top-up");
    node.invoiceStates.set(inv.paymentHash, "Paid");
    await custody.refresh(accountId);
  }
  expect(await custody.balance(accountId)).toBe(amount);
  return accountId;
}

function appInvoice(amount: bigint, expiresInS = 3600) {
  const p = newPreimage();
  return { ...p, invoice: fakeInvoice({ amount, paymentHash: p.paymentHash, description: "app purchase", payeePubkey: APP, preimage: p.preimage, expiresInS }) };
}

const maxFee = (amount: bigint) => amount / 100n + 1000n;
const entry = (paymentHash: string) => h.db.selectFrom("custody_entry").selectAll().where("payment_hash", "=", paymentHash).executeTakeFirstOrThrow();

describe("custodial payments with an unknown outcome", () => {
  it("keeps a payment whose send timed out open, so the balance cannot be spent twice, then settles it", async () => {
    const account = await fundedAccount(50n * CKB);
    const first = appInvoice(30n * CKB);
    node.scripts.push("timeout_sent");
    const r = await custody.pay(account, first.invoice, h.hub.pubkey);
    expect(r.status).toBe("Inflight");
    expect(await entry(first.paymentHash)).toMatchObject({ status: "open", error: expect.stringContaining("timed out") });
    expect(await custody.balance(account)).toBe(20n * CKB - maxFee(30n * CKB));
    // The payment may still land: a second 30 CKB payment would overdraw.
    await expect(custody.pay(account, appInvoice(30n * CKB).invoice, h.hub.pubkey)).rejects.toMatchObject({ code: "insufficient_balance" });
    node.complete(first.paymentHash);
    expect(await custody.refresh(account)).toBe(1);
    expect(await entry(first.paymentHash)).toMatchObject({ status: "settled", preimage: first.preimage, fee_shannons: FEE });
    expect(await custody.balance(account)).toBe(20n * CKB - FEE);
  });

  it("resolves an unknown outcome that ends Failed and returns the amount", async () => {
    const account = await fundedAccount(50n * CKB);
    const inv = appInvoice(10n * CKB);
    node.scripts.push("rate_limited");
    expect((await custody.pay(account, inv.invoice, h.hub.pubkey)).status).toBe("Inflight");
    expect((await entry(inv.paymentHash)).status).toBe("open");
    await custody.refresh(account);
    expect((await entry(inv.paymentHash)).status).toBe("open");
    node.fail(inv.paymentHash);
    expect(await custody.refresh(account)).toBe(1);
    expect(await entry(inv.paymentHash)).toMatchObject({ status: "failed", error: "WaitingTlcAck" });
    expect(await custody.balance(account)).toBe(50n * CKB);
  });

  it("re-checks a payment still in flight after the request returns", async () => {
    const account = await fundedAccount(50n * CKB);
    const inv = appInvoice(10n * CKB);
    node.scripts.push("inflight");
    expect((await custody.pay(account, inv.invoice, h.hub.pubkey)).status).toBe("Inflight");
    node.complete(inv.paymentHash);
    // The background refresher covers every account.
    expect(await custody.refresh()).toBeGreaterThanOrEqual(1);
    expect(await entry(inv.paymentHash)).toMatchObject({ status: "settled", preimage: inv.preimage });
  });

  it("leaves the payment open when the node cannot be asked while it is in flight", async () => {
    const account = await fundedAccount(50n * CKB);
    const inv = appInvoice(10n * CKB);
    node.scripts.push("inflight");
    node.getPaymentFails = true;
    try {
      expect((await custody.pay(account, inv.invoice, h.hub.pubkey)).status).toBe("Inflight");
      expect((await entry(inv.paymentHash)).status).toBe("open");
      await custody.refresh(account);
      expect((await entry(inv.paymentHash)).status).toBe("open");
    } finally {
      node.getPaymentFails = false;
    }
    node.complete(inv.paymentHash);
    await custody.refresh(account);
    expect((await entry(inv.paymentHash)).status).toBe("settled");
  });

  it("fails a payment the node refused outright and returns the amount", async () => {
    const account = await fundedAccount(50n * CKB);
    const inv = appInvoice(10n * CKB);
    node.scripts.push("refused");
    await expect(custody.pay(account, inv.invoice, h.hub.pubkey)).rejects.toMatchObject({ code: "payment_failed" });
    expect((await entry(inv.paymentHash)).status).toBe("failed");
    expect(await custody.balance(account)).toBe(50n * CKB);
  });

  it("fails a send that never reached the node only once its invoice has expired", async () => {
    const account = await fundedAccount(50n * CKB);
    const inv = appInvoice(10n * CKB, 600);
    node.scripts.push("timeout_lost");
    expect((await custody.pay(account, inv.invoice, h.hub.pubkey)).status).toBe("Inflight");
    await custody.refresh(account);
    expect((await entry(inv.paymentHash)).status).toBe("open");
    const real = clock;
    try {
      clock = new Date(real.getTime() + 600_000 + 11 * 60_000);
      expect(await custody.refresh(account)).toBe(1);
    } finally {
      clock = real;
    }
    expect((await entry(inv.paymentHash)).status).toBe("failed");
    expect(await custody.balance(account)).toBe(50n * CKB);
  });

  it("refuses to pay an invoice it already paid or is paying", async () => {
    const account = await fundedAccount(50n * CKB);
    const inv = appInvoice(10n * CKB);
    expect((await custody.pay(account, inv.invoice, h.hub.pubkey)).status).toBe("Success");
    const sends = node.sends;
    await expect(custody.pay(account, inv.invoice, h.hub.pubkey)).rejects.toMatchObject({ code: "invoice_already_used" });
    const other = await fundedAccount(50n * CKB);
    await expect(custody.pay(other, inv.invoice, h.hub.pubkey)).rejects.toMatchObject({ code: "invoice_already_used" });
    expect(node.sends).toBe(sends);
  });

  it("serves more concurrent payments than the database pool has connections", async () => {
    const account = await fundedAccount(100n * CKB);
    const invoices = Array.from({ length: 8 }, () => appInvoice(1n * CKB));
    const t0 = Date.now();
    const results = await Promise.all(invoices.map((i) => custody.pay(account, i.invoice, h.hub.pubkey)));
    expect(results.map((r) => r.status)).toEqual(Array(8).fill("Success"));
    // A connection held while waiting for another would stall until the pool's 10 s acquire timeout; anything
    // under that proves no stall, with headroom for a loaded machine.
    expect(Date.now() - t0).toBeLessThan(9000);
    expect(await custody.balance(account)).toBe(92n * CKB - 8n * FEE);
  });
});

describe("the custody node's send", () => {
  /** A FiberRpc stand-in that answers send_payment and fails anything else, recording every call. */
  function stubRpc(sendStatus: string) {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const rpc = {
      async call(method: string, params: Array<Record<string, unknown>> = []) {
        calls.push({ method, params: params[0] ?? {} });
        if (method === "send_payment") return { payment_hash: "0xfeed", status: sendStatus, fee: "0x3e8", created_at: "0x1", last_updated_at: "0x2" };
        throw new RpcTransportError(method, "network", "connection reset");
      },
    };
    return { rpc: rpc as unknown as FiberRpc, calls };
  }

  it("answers with the send's own state and asks nothing after the node accepted the send", async () => {
    const { rpc, calls } = stubRpc("Inflight");
    const custodyNode = new RpcCustodyNode(rpc, CUSTODY, "ckt1q");
    const state = await custodyNode.pay("fibt1invoice", { hubPubkey: h.hub.pubkey, payeePubkey: APP, maxFeeShannons: 2000n });
    expect(state).toMatchObject({ paymentHash: "0xfeed", status: "Inflight", fee: 1000n });
    expect(calls.map((c) => c.method)).toEqual(["send_payment"]);
    expect(calls[0]!.params).toMatchObject({ invoice: "fibt1invoice", max_fee_amount: "0x7d0", trampoline_hops: [h.hub.pubkey] });
  });

  it("pays the hub directly, without a trampoline hop", async () => {
    const { rpc, calls } = stubRpc("Success");
    await new RpcCustodyNode(rpc, CUSTODY, "ckt1q").pay("fibt1invoice", { hubPubkey: `0x${h.hub.pubkey.toUpperCase()}`, payeePubkey: h.hub.pubkey, maxFeeShannons: 2000n });
    expect(calls[0]!.params).not.toHaveProperty("trampoline_hops");
  });
});

describe("custodial credits", () => {
  it("fails an unpaid credit once its invoice expires, but settles one paid before that", async () => {
    const account = await fundedAccount(0n);
    const unpaid = await custody.issueInvoice(account, 5n * CKB, "payout");
    const paid = await custody.issueInvoice(account, 7n * CKB, "payout");
    await custody.refresh(account);
    expect((await entry(unpaid.paymentHash)).status).toBe("open");
    node.invoiceStates.set(paid.paymentHash, "Paid");
    const real = clock;
    try {
      // Just past the expiry by our clock the node may still be settling a last-moment payment: wait a margin.
      clock = new Date(real.getTime() + 7 * 86_400_000 + 1000);
      expect(await custody.refresh(account)).toBe(1);
      expect((await entry(unpaid.paymentHash)).status).toBe("open");
      clock = new Date(real.getTime() + 7 * 86_400_000 + 11 * 60_000);
      expect(await custody.refresh(account)).toBe(1);
    } finally {
      clock = real;
    }
    expect(await entry(unpaid.paymentHash)).toMatchObject({ status: "failed" });
    expect(await entry(paid.paymentHash)).toMatchObject({ status: "settled" });
    expect(await custody.balance(account)).toBe(7n * CKB);
  });

  it("fails a credit as soon as the node reports its invoice expired", async () => {
    const account = await fundedAccount(0n);
    const inv = await custody.issueInvoice(account, 5n * CKB, "payout");
    node.invoiceStates.set(inv.paymentHash, "Expired");
    expect(await custody.refresh(account)).toBe(1);
    expect(await entry(inv.paymentHash)).toMatchObject({ status: "failed", error: "invoice expired unpaid" });
  });

  it("caps the open invoices an account can ask for", async () => {
    const account = await fundedAccount(0n);
    const issued = await Promise.all(Array.from({ length: 50 }, () => custody.issueInvoice(account, 1n * CKB, "payout")));
    await expect(custody.issueInvoice(account, 1n * CKB, "payout")).rejects.toMatchObject({ code: "too_many_open_invoices" });
    node.invoiceStates.set(issued[0]!.paymentHash, "Paid");
    await custody.refresh(account);
    await expect(custody.issueInvoice(account, 1n * CKB, "payout")).resolves.toMatchObject({ paymentHash: expect.any(String) });
  });
});
