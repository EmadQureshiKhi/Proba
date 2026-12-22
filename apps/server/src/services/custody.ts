/**
 * Custodial fallback wallet, clearly labelled as custodial in the UI.
 *
 * For a tester whose device cannot run a browser Fiber node (locked-down or unsupported browser), Proba's
 * custody node holds the money: it issues the payout invoices on the tester's behalf, receives the hub's
 * payouts over a real Fiber channel, and pays app invoices (make_payment) from the tester's balance through
 * the hub. Each account's balance is a ledger of settled credits minus settled or open debits.
 *
 * A debit is failed (its amount returned) only when the outcome is definite: the node refused the send, or it
 * reports the payment Failed. A timeout, a rate limit or a transport error after the debit is recorded is
 * "outcome unknown": the debit stays open, holding the amount, and the refresher resolves it from get_payment.
 */
import { NETWORK_INFO, type Network } from "@proba/shared";
import { randomBytes } from "node:crypto";
import type { Db } from "../db/index.js";
import type { HubFiber, PaymentState } from "../fiber/hub.js";
import { FiberRpc, RpcRemoteError, sleep } from "../fiber/rpc.js";
import { RpcHub, normalisePayment } from "../fiber/hub.js";
import { badRequest, conflict } from "../http/errors.js";
import { isNegotiating } from "./hub-openings.js";
import { activeNode, retireNode } from "./nodes.js";

/** Payout invoices the custody node issues stay payable this long. */
export const CREDIT_INVOICE_EXPIRY_S = 7 * 86_400;
/** Open payout invoices one account may hold; the refresher polls each until it is paid or expires. */
export const MAX_OPEN_CREDITS = 50;
/**
 * Margin past an invoice's expiry before Proba gives up on it by its own clock: a credit the node still shows Open,
 * or a debit the node has no payment for (the send never reached it). By then no payment of it can still start,
 * whatever the skew between clocks. An invoice without an expiry counts from the debit plus a day.
 */
const EXPIRY_GRACE_MS = 10 * 60_000;
const NO_EXPIRY_FALLBACK_MS = 86_400_000;

export interface CustodyPayRoute {
  hubPubkey: string;
  /** The invoice's payee; a payment to anyone but the hub is routed by trampoline through the hub. */
  payeePubkey: string | null;
  maxFeeShannons: bigint;
}

/** The custody node as the service needs it; a fake implements it in tests. */
export interface CustodyNode {
  pubkey: string;
  ckbAddress: string;
  newInvoice(amount: bigint, description: string, expirySeconds: number): Promise<{ invoice: string; paymentHash: string }>;
  invoiceStatus(paymentHash: string): Promise<string | null>;
  /**
   * Send a payment. Throws RpcRemoteError when the node refused it (nothing was sent) and anything else when the
   * outcome is unknown; once the node accepted the send it returns the node's answer and never throws.
   */
  pay(invoice: string, route: CustodyPayRoute): Promise<PaymentState>;
  getPayment(paymentHash: string): Promise<PaymentState | null>;
}

export class RpcCustodyNode implements CustodyNode {
  private readonly hub: RpcHub;
  constructor(
    private readonly rpc: FiberRpc,
    readonly pubkey: string,
    readonly ckbAddress: string,
    private readonly network: Network = "testnet",
  ) {
    this.hub = new RpcHub(rpc, network);
  }

  async newInvoice(amount: bigint, description: string, expirySeconds: number) {
    const preimage = `0x${randomBytes(32).toString("hex")}`;
    const r = await this.rpc.call<{ invoice_address: string; invoice: { data: { payment_hash: string } } }>("new_invoice", [{
      amount: `0x${amount.toString(16)}`,
      currency: NETWORK_INFO[this.network].invoiceCurrency,
      description,
      payment_preimage: preimage,
      hash_algorithm: "sha256",
      expiry: `0x${expirySeconds.toString(16)}`,
    }]);
    return { invoice: r.invoice_address, paymentHash: r.invoice.data.payment_hash };
  }

  invoiceStatus(paymentHash: string) {
    return this.hub.getInvoiceStatus(paymentHash);
  }

  async pay(invoice: string, route: CustodyPayRoute): Promise<PaymentState> {
    const hub = route.hubPubkey.replace(/^0x/, "").toLowerCase();
    const direct = route.payeePubkey !== null && route.payeePubkey.replace(/^0x/, "").toLowerCase() === hub;
    const r = await this.rpc.call<Record<string, unknown>>("send_payment", [{
      invoice,
      max_fee_amount: `0x${route.maxFeeShannons.toString(16)}`,
      ...(direct ? {} : { trampoline_hops: [route.hubPubkey] }),
    }]);
    // The send_payment answer is the payment's state; asking get_payment again here could only add a failure
    // after the money may already have left.
    return normalisePayment(r);
  }

  getPayment(paymentHash: string) {
    return this.hub.getPayment(paymentHash);
  }
}

export interface CustodyOptions {
  /** How long pay() watches a sent payment before answering Inflight; the refresher resolves it afterwards. */
  pollWindowMs?: number;
  pollIntervalMs?: number;
  maxOpenCredits?: number;
  now?: () => Date;
}

type Entry = Awaited<ReturnType<CustodyService["entries"]>>[number];
type Outcome = Pick<PaymentState, "status" | "preimage" | "fee" | "failedError">;

const alreadyUsed = () => conflict("invoice_already_used", "This invoice was already paid, or is being paid, from a custodial wallet.");

function isUniqueViolation(err: unknown, constraint: string): boolean {
  const e = err as { code?: string; constraint?: string };
  return e?.code === "23505" && e.constraint === constraint;
}

export class CustodyService {
  private readonly pollWindowMs: number;
  private readonly pollIntervalMs: number;
  private readonly maxOpenCredits: number;
  private readonly now: () => Date;

  constructor(
    private readonly db: Db,
    private readonly hub: HubFiber,
    private readonly node: CustodyNode,
    opts: CustodyOptions = {},
  ) {
    this.pollWindowMs = opts.pollWindowMs ?? 18_000;
    this.pollIntervalMs = opts.pollIntervalMs ?? 300;
    this.maxOpenCredits = opts.maxOpenCredits ?? MAX_OPEN_CREDITS;
    this.now = opts.now ?? (() => new Date());
  }

  /**
   * Turn on the custodial wallet. An account whose browser wallet never got a payment channel (setup stopped,
   * for example because the hub could not fund one) may switch: that wallet holds nothing Proba pays to, so it
   * is retired and waiting payouts move to the custodial wallet. A browser wallet with a channel stays.
   */
  async enable(accountId: string): Promise<void> {
    const current = await activeNode(this.db, accountId);
    if (current?.custodial) return;
    if (current) {
      const channels = await this.hub.listChannels({ pubkey: current.pubkey });
      const paidTo = await this.db.selectFrom("payout").select("id").where("payee_pubkey", "=", current.pubkey).where("status", "in", ["sending", "paid"]).executeTakeFirst();
      if (channels.some((c) => c.stateName !== "Closed" && !isNegotiating(c)) || paidTo) {
        throw conflict("browser_wallet_exists", "This account already has a wallet with a payment channel in a browser. Open Proba there to use it.");
      }
    }
    await this.db.transaction().execute(async (tx) => {
      if (current) await retireNode(tx, accountId, current.id, this.node.pubkey);
      await tx.insertInto("fiber_node").values({ account_id: accountId, pubkey: this.node.pubkey, ckb_address: this.node.ckbAddress, custodial: true }).execute();
    });
  }

  private async requireCustodial(accountId: string): Promise<void> {
    const node = await activeNode(this.db, accountId);
    if (!node?.custodial) throw badRequest("not_custodial", "This account does not use the custodial wallet.");
  }

  private async openCredits(db: Db, accountId: string): Promise<number> {
    const r = await db
      .selectFrom("custody_entry")
      .select((eb) => eb.fn.countAll<string>().as("n"))
      .where("account_id", "=", accountId)
      .where("kind", "=", "credit")
      .where("status", "=", "open")
      .executeTakeFirstOrThrow();
    return Number(r.n);
  }

  async issueInvoice(accountId: string, amount: bigint, description: string): Promise<{ invoice: string; paymentHash: string }> {
    await this.requireCustodial(accountId);
    if (amount <= 0n) throw badRequest("bad_amount", "Amount must be positive.");
    const tooMany = () => conflict("too_many_open_invoices", `This wallet already has ${this.maxOpenCredits} unpaid invoices; wait for some to be paid or expire.`);
    // Cheap check before asking the node; the binding one is under the account lock below.
    if ((await this.openCredits(this.db, accountId)) >= this.maxOpenCredits) throw tooMany();
    const inv = await this.node.newInvoice(amount, description, CREDIT_INVOICE_EXPIRY_S);
    await this.db.transaction().execute(async (tx) => {
      await tx.selectFrom("account").select("id").where("id", "=", accountId).forUpdate().executeTakeFirstOrThrow();
      if ((await this.openCredits(tx, accountId)) >= this.maxOpenCredits) throw tooMany();
      await tx
        .insertInto("custody_entry")
        .values({
          account_id: accountId,
          kind: "credit",
          amount_shannons: amount,
          payment_hash: inv.paymentHash,
          invoice: inv.invoice,
          description,
          status: "open",
          expires_at: new Date(this.now().getTime() + CREDIT_INVOICE_EXPIRY_S * 1000),
        })
        .execute();
    });
    return inv;
  }

  /**
   * Resolve open entries from the custody node: credits it has been paid (or whose invoice expired unpaid), and
   * debits whose payment finished. Returns how many entries were resolved.
   */
  async refresh(accountId?: string): Promise<number> {
    let q = this.db.selectFrom("custody_entry").selectAll().where("status", "=", "open");
    if (accountId) q = q.where("account_id", "=", accountId);
    let resolved = 0;
    for (const e of await q.orderBy("created_at").execute()) {
      try {
        if (await (e.kind === "credit" ? this.refreshCredit(e) : this.refreshDebit(e))) resolved++;
      } catch {
        // The node could not be asked about this entry; the next refresh asks again.
      }
    }
    return resolved;
  }

  private async refreshCredit(e: Entry): Promise<boolean> {
    const status = await this.node.invoiceStatus(e.payment_hash);
    if (status === "Paid") return this.close(e.id, { status: "settled", settled_at: this.now() });
    const expiresAt = e.expires_at ?? new Date(e.created_at.getTime() + CREDIT_INVOICE_EXPIRY_S * 1000);
    // "Received" is a payment arriving right now; it settles on its own, so the next refresh sees it Paid.
    const pastExpiry = this.now().getTime() > expiresAt.getTime() + EXPIRY_GRACE_MS;
    if (status === "Cancelled" || status === "Expired" || (status !== "Received" && pastExpiry)) {
      return this.close(e.id, { status: "failed", error: `invoice ${status === "Cancelled" ? "cancelled" : "expired"} unpaid` });
    }
    return false;
  }

  private async refreshDebit(e: Entry): Promise<boolean> {
    const state = await this.node.getPayment(e.payment_hash);
    if (state) return this.resolve(e.id, state);
    const expiresAt = e.expires_at ?? new Date(e.created_at.getTime() + NO_EXPIRY_FALLBACK_MS);
    if (this.now().getTime() > expiresAt.getTime() + EXPIRY_GRACE_MS) {
      return this.resolve(e.id, { status: "Failed", preimage: null, fee: 0n, failedError: "the payment never reached the custody node and its invoice has expired" });
    }
    return false;
  }

  /** Move an open entry to its final state; false if something else already did. */
  private async close(id: string, set: { status: "settled" | "failed"; settled_at?: Date; preimage?: string | null; fee_shannons?: bigint; error?: string | null }): Promise<boolean> {
    const r = await this.db.updateTable("custody_entry").set(set).where("id", "=", id).where("status", "=", "open").executeTakeFirst();
    return r.numUpdatedRows > 0n;
  }

  /** Apply a definite payment outcome to an open debit; Created and Inflight leave it open. */
  private resolve(id: string, s: Outcome): Promise<boolean> {
    if (s.status === "Success") return this.close(id, { status: "settled", preimage: s.preimage, fee_shannons: s.fee, settled_at: this.now(), error: null });
    if (s.status === "Failed") return this.close(id, { status: "failed", error: s.failedError ?? "payment failed" });
    return Promise.resolve(false);
  }

  /** Note why an open debit's outcome is not known yet; it stays open and keeps holding its amount. */
  private async noteUnknown(id: string, err: unknown): Promise<void> {
    await this.db.updateTable("custody_entry").set({ error: `outcome unknown: ${(err as Error).message}` }).where("id", "=", id).where("status", "=", "open").execute();
  }

  /** Settled credits minus settled and open debits (open debits hold their maximum fee). Pass the transaction when inside one. */
  async balance(accountId: string, db: Db = this.db): Promise<bigint> {
    const rows = await db.selectFrom("custody_entry").select(["kind", "status", "amount_shannons", "fee_shannons"]).where("account_id", "=", accountId).execute();
    let b = 0n;
    for (const r of rows) {
      if (r.kind === "credit" && r.status === "settled") b += r.amount_shannons;
      if (r.kind === "debit" && r.status !== "failed") b -= r.amount_shannons + r.fee_shannons;
    }
    return b;
  }

  async entries(accountId: string) {
    return this.db.selectFrom("custody_entry").selectAll().where("account_id", "=", accountId).orderBy("created_at", "desc").limit(200).execute();
  }

  /**
   * Pay an invoice (e.g. an app's make_payment invoice) from the account's custodial balance.
   * Answers Inflight when the outcome is not known yet; the debit then stays open until the refresher resolves it.
   */
  async pay(accountId: string, invoiceIn: string, hubPubkey: string): Promise<PaymentState & { entryId: string }> {
    await this.requireCustodial(accountId);
    const invoice = invoiceIn.trim();
    const parsed = await this.hub.parseInvoice(invoice);
    if (parsed.currency !== NETWORK_INFO[this.hub.network].invoiceCurrency) throw badRequest("wrong_network", "This invoice is for another network.");
    if (parsed.udt) throw badRequest("wrong_asset", "This invoice asks for another token, not CKB.");
    const amount = parsed.amount;
    if (!amount || amount <= 0n) throw badRequest("bad_amount", "The invoice has no amount.");
    const maxFee = amount / 100n + 1000n;
    // A payout shows as paid the moment the hub sends it, up to one refresh before it is credited here: look for money
    // that has just arrived before calling the balance too low.
    if ((await this.balance(accountId)) < amount + maxFee) await this.refresh(accountId);
    let entryId: string;
    try {
      entryId = await this.db.transaction().execute(async (tx) => {
        await tx.selectFrom("account").select("id").where("id", "=", accountId).forUpdate().executeTakeFirstOrThrow();
        if (await tx.selectFrom("custody_entry").select("id").where("payment_hash", "=", parsed.paymentHash).executeTakeFirst()) throw alreadyUsed();
        // On the transaction's own connection: a second pool connection per payment can exhaust the pool.
        const balance = await this.balance(accountId, tx);
        if (balance < amount + maxFee) throw conflict("insufficient_balance", "Your custodial balance is too low for this payment.");
        const row = await tx
          .insertInto("custody_entry")
          .values({ account_id: accountId, kind: "debit", amount_shannons: amount, fee_shannons: maxFee, payment_hash: parsed.paymentHash, invoice, description: parsed.description, status: "open", expires_at: parsed.expiresAt })
          .returning("id")
          .executeTakeFirstOrThrow();
        return row.id;
      });
    } catch (err) {
      // Another account recorded the same invoice at the same moment.
      if (isUniqueViolation(err, "custody_entry_payment_hash_key")) throw alreadyUsed();
      throw err;
    }
    const pending = (): PaymentState => ({ paymentHash: parsed.paymentHash, status: "Inflight", preimage: null, fee: 0n, failedError: null, createdAt: this.now(), updatedAt: this.now() });
    let state: PaymentState;
    try {
      state = await this.node.pay(invoice, { hubPubkey, payeePubkey: parsed.payeePubkey, maxFeeShannons: maxFee });
    } catch (err) {
      // "Already exists" means the node holds a session for this hash that may still complete.
      if (err instanceof RpcRemoteError && !/already exists/i.test(err.message)) {
        await this.resolve(entryId, { status: "Failed", preimage: null, fee: 0n, failedError: err.message });
        throw badRequest("payment_failed", `The payment failed: ${err.message}`);
      }
      await this.noteUnknown(entryId, err);
      return { ...pending(), entryId };
    }
    try {
      const deadline = Date.now() + this.pollWindowMs;
      while ((state.status === "Created" || state.status === "Inflight") && Date.now() < deadline) {
        await sleep(this.pollIntervalMs);
        state = (await this.node.getPayment(parsed.paymentHash)) ?? state;
      }
    } catch (err) {
      // The send was accepted; not being able to ask about it says nothing about how it ends.
      await this.noteUnknown(entryId, err);
      return { ...state, entryId };
    }
    await this.resolve(entryId, state);
    return { ...state, entryId };
  }
}
