/**
 * Payout outbox: exactly-once Fiber payouts to invoices the payee's own node issued.
 *
 * Invariants
 * - One payout row per (submission, kind); its payment hash is unique platform-wide.
 * - get_payment is called before every send. A hash is only (re)sent when fnn has no session for it
 *   or reports the last attempt Failed. A timeout or 429 on send_payment is "outcome unknown" and is
 *   resolved by polling get_payment, never by sending again. The one exception is a payment that a closed channel
 *   provably left out (see leftOut): nobody can claim it, so the payout gets a new invoice. Reconciliation keeps
 *   watching the old hash and freezes every payout if it ever succeeds.
 * - Each send is recorded in payout_attempt before the RPC, so a crash between send and record is visible.
 * - A worker leases a row by pushing next_attempt_at forward inside the same statement that selects it
 *   (FOR UPDATE SKIP LOCKED), so two workers never handle one payout at the same time.
 */
import { NETWORK_INFO } from "@proba/shared";
import { createHash } from "node:crypto";
import { neverArrived, type CloseTerms } from "../ckb/settlement.js";
import type { Db, Tx } from "../db/index.js";
import { sql } from "../db/index.js";
import type { Payout, PayoutStatus } from "../db/types.js";
import { issuedBy, type HubFiber, type ParsedInvoice, type PaymentState } from "../fiber/hub.js";
import { RpcRemoteError, RpcTransportError } from "../fiber/rpc.js";
import type { EventBus } from "./events.js";
import { appendLedger } from "./ledger.js";
import { ON_CLOSED_CHANNEL } from "./closed-channels.js";
import { activeNode, PRESENCE_FRESH_MS, walletAway } from "./nodes.js";

export class InvoiceRejected extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "InvoiceRejected";
  }
}

export interface InvoiceExpectation {
  amount: bigint;
  description: string;
  payeePubkey: string;
  /** Minimum seconds the invoice must still be valid for. */
  minRemainingS: number;
}

export interface SendGuardResult {
  status: Extract<PayoutStatus, "ready" | "frozen">;
  reason: string;
  retryInMs: number;
}

/** Campaign-level checks run just before a send (tranche exposure, campaign state). */
export interface PayoutGuard {
  /** Runs inside the outbox's per-campaign transaction; use `tx` for every query (no extra pool connections). */
  beforeSend(payout: Payout, tx: Tx): Promise<SendGuardResult | null>;
  afterPaid(payout: Payout): Promise<void>;
  /** Wait for any background work the guard started (e.g. a settle). */
  flush?(): Promise<void>;
}

export interface PayoutServiceOptions {
  /** Payouts handled at once. RPC concurrency is separately capped by the hub client's limiter. */
  concurrency?: number;
  maxAttempts?: number;
  /** Seconds an invoice must remain valid when a send is attempted; below this the payee is asked for a new one. */
  minRemainingAtSendS?: number;
  waitingPayeeRetryMs?: number;
  pollWindowMs?: number;
  /** fnn max_fee_amount: 0 keeps payouts on the direct hub-to-payee channel. */
  maxFeeShannons?: bigint;
  /** A browser wallet whose last presence is older than this (real time) gets no new payment started. */
  presenceFreshMs?: number;
  /** What a channel's closing transaction settles on, read from the chain (ckb/settlement.ts). */
  closeTerms?: (closeTxHash: string) => Promise<CloseTerms | null>;
  now?: () => Date;
}

const LEASE_MS = 90_000;
/** A payout caught in a closed channel takes hours, so it is looked at once a minute. */
const CAUGHT_POLL_MS = 60_000;
/** Longest final TLC delta Proba accepts on a payee invoice (fnn's default is 160 minutes). */
export const MAX_FINAL_DELTA_MS = 24n * 3_600_000n;
const FOUR_HOURS_MS = 4n * 3_600_000n;

export function sha256Hex(hexInput: string): string {
  return `0x${createHash("sha256").update(Buffer.from(hexInput.replace(/^0x/, ""), "hex")).digest("hex")}`;
}

function normPubkey(p: string): string {
  return p.replace(/^0x/, "").toLowerCase();
}

export class PayoutService {
  private readonly inProgress = new Set<string>();
  private guard: PayoutGuard | null = null;
  readonly opts: Required<Omit<PayoutServiceOptions, "now" | "closeTerms">> & Pick<PayoutServiceOptions, "closeTerms"> & { now: () => Date };

  constructor(
    private readonly db: Db,
    private readonly hub: HubFiber,
    private readonly bus: EventBus,
    opts: PayoutServiceOptions = {},
  ) {
    this.opts = {
      concurrency: opts.concurrency ?? 8,
      maxAttempts: opts.maxAttempts ?? 10,
      minRemainingAtSendS: opts.minRemainingAtSendS ?? 600,
      waitingPayeeRetryMs: opts.waitingPayeeRetryMs ?? 5 * 60_000,
      pollWindowMs: opts.pollWindowMs ?? 15_000,
      maxFeeShannons: opts.maxFeeShannons ?? 0n,
      presenceFreshMs: opts.presenceFreshMs ?? PRESENCE_FRESH_MS,
      closeTerms: opts.closeTerms,
      now: opts.now ?? (() => new Date()),
    };
  }

  setGuard(guard: PayoutGuard): void {
    this.guard = guard;
  }

  /** Parse and check a payee invoice against what Proba expects to pay. Throws InvoiceRejected. */
  async validateInvoice(invoice: string, expect: InvoiceExpectation): Promise<ParsedInvoice> {
    let parsed: ParsedInvoice;
    try {
      parsed = await this.hub.parseInvoice(invoice.trim());
    } catch (err) {
      if (err instanceof RpcRemoteError) throw new InvoiceRejected("unparseable", "This is not a valid Fiber invoice.");
      throw err;
    }
    if (parsed.currency !== NETWORK_INFO[this.hub.network].invoiceCurrency) throw new InvoiceRejected("wrong_network", "This invoice is for another network.");
    if (parsed.udt) throw new InvoiceRejected("wrong_asset", "This invoice asks for another token, not CKB.");
    if (parsed.amount !== expect.amount) {
      throw new InvoiceRejected("wrong_amount", `Invoice amount ${parsed.amount ?? "none"} does not match ${expect.amount}.`);
    }
    if (parsed.description !== expect.description) throw new InvoiceRejected("wrong_description", "Invoice description does not carry this evidence hash.");
    if (!issuedBy(parsed, normPubkey(expect.payeePubkey))) {
      throw new InvoiceRejected("wrong_payee", "Invoice was not issued by your registered wallet.");
    }
    if (parsed.hashAlgorithm !== "sha256") throw new InvoiceRejected("wrong_hash_algorithm", "Invoice must use sha256.");
    // A payee could otherwise hold the hub's payment (and its liquidity) for up to two weeks.
    if (parsed.finalExpiryDeltaMs !== null && parsed.finalExpiryDeltaMs > MAX_FINAL_DELTA_MS) {
      throw new InvoiceRejected("final_delta_too_long", "Invoice asks for too long a payment window.");
    }
    const remainingS = parsed.expiresAt ? (parsed.expiresAt.getTime() - this.opts.now().getTime()) / 1000 : Infinity;
    if (remainingS < expect.minRemainingS) throw new InvoiceRejected("expiring", "Invoice expires too soon.");
    const used = await this.db
      .selectFrom("payout_attempt")
      .select("id")
      .where("payment_hash", "=", parsed.paymentHash)
      .unionAll(this.db.selectFrom("payout").select("id").where("payment_hash", "=", parsed.paymentHash))
      .executeTakeFirst();
    if (used) throw new InvoiceRejected("hash_reused", "This invoice's payment hash was already used.");
    return parsed;
  }

  /**
   * Create the payout for an approved submission (or a refund) inside the caller's transaction.
   * With an invoice it is ready to send; without one the payee's node is asked for an invoice.
   * Call kick() after the transaction commits.
   */
  async createPayout(
    tx: Tx,
    p: {
      campaignId: string;
      submissionId: string | null;
      kind: "base" | "bonus" | "repro_fee" | "refund";
      payeeAccountId: string;
      payeePubkey: string;
      amount: bigint;
      description: string;
      invoice?: { invoice: string; paymentHash: string; expiresAt: Date | null } | null;
    },
  ): Promise<Payout> {
    const ready = Boolean(p.invoice);
    const row = await tx
      .insertInto("payout")
      .values({
        campaign_id: p.campaignId,
        submission_id: p.submissionId,
        payee_account_id: p.payeeAccountId,
        payee_pubkey: normPubkey(p.payeePubkey),
        kind: p.kind,
        amount_shannons: p.amount,
        description: p.description,
        invoice: p.invoice?.invoice ?? null,
        payment_hash: p.invoice?.paymentHash ?? null,
        invoice_expires_at: p.invoice?.expiresAt ?? null,
        status: ready ? "ready" : "needs_invoice",
        next_attempt_at: this.opts.now(),
        approved_at: this.opts.now(),
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await appendLedger(tx, {
      campaignId: p.campaignId,
      type: "payout.approved",
      refId: row.id,
      data: { kind: p.kind, submissionId: p.submissionId, amountShannons: p.amount.toString(), payee: row.payee_pubkey, paymentHash: row.payment_hash },
    });
    if (!ready) {
      this.bus.publish({ type: "payout.invoice_needed", payoutId: row.id, campaignId: p.campaignId, payeeAccountId: p.payeeAccountId, status: "needs_invoice" });
    }
    return row;
  }

  /** Attach a validated invoice to a payout waiting for one. */
  async attachInvoice(tx: Tx, payoutId: string, parsed: ParsedInvoice): Promise<void> {
    const res = await tx
      .updateTable("payout")
      .set({ invoice: parsed.invoice, invoice_expires_at: parsed.expiresAt, invoice_final_delta_ms: parsed.finalExpiryDeltaMs, payment_hash: parsed.paymentHash, status: "ready", next_attempt_at: this.opts.now(), updated_at: new Date(), last_error: null })
      .where("id", "=", payoutId)
      .where("status", "in", ["needs_invoice", "superseded"])
      .executeTakeFirst();
    if (res.numUpdatedRows !== 1n) throw new InvoiceRejected("not_waiting", "This payout is not waiting for an invoice.");
  }

  private active = 0;
  private draining = false;
  private redrain = false;

  /**
   * Lease due payouts into free worker slots and handle them without waiting for each other.
   * Called by the interval job and kicked whenever a payout becomes ready, so a fresh approval
   * reaches send_payment within milliseconds instead of waiting for the next tick.
   */
  async drain(): Promise<number> {
    if (this.draining) {
      this.redrain = true;
      return 0;
    }
    this.draining = true;
    let started = 0;
    try {
      do {
        this.redrain = false;
        const free = this.opts.concurrency - this.active;
        if (free <= 0) break;
        const rows = (await this.lease(free)).filter((r) => !this.inProgress.has(r.id));
        for (const r of rows) {
          started++;
          this.active++;
          void this.handle(r).finally(() => {
            this.active--;
            void this.drain();
          });
        }
        if (rows.length === free) this.redrain = true;
      } while (this.redrain);
    } catch {
      // A transient database or RPC error: the interval job drains again shortly.
    } finally {
      this.draining = false;
    }
    return started;
  }

  /** Test helper: drain until nothing is due or in flight. */
  async settle(maxMs = 30_000): Promise<void> {
    const deadline = Date.now() + maxMs;
    for (;;) {
      await this.drain();
      await this.guard?.flush?.();
      if (this.active === 0 && !this.draining) {
        const due = await this.db
          .selectFrom("payout")
          .select("id")
          .where("status", "in", ["ready", "waiting_payee", "needs_capacity", "sending"])
          .where("next_attempt_at", "<=", this.opts.now())
          .executeTakeFirst();
        if (!due) return;
      }
      if (Date.now() > deadline) throw new Error("outbox did not settle");
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  kick(): void {
    void this.drain();
  }

  private async lease(n: number): Promise<Payout[]> {
    // Reconciliation freezes every send when the database and the hub disagree about money.
    const frozen = await this.db.selectFrom("system_flag").select("value").where("key", "=", "payouts_frozen").executeTakeFirst();
    if (frozen?.value === true) return [];
    const leased = await sql<Payout>`
      UPDATE payout SET next_attempt_at = ${this.later(LEASE_MS)}, updated_at = now()
      WHERE id IN (
        SELECT id FROM payout
        WHERE status IN ('ready', 'waiting_payee', 'needs_capacity', 'sending') AND next_attempt_at <= ${this.opts.now()}
        ORDER BY next_attempt_at
        LIMIT ${n}
        FOR UPDATE SKIP LOCKED
      )
      RETURNING *`.execute(this.db);
    return leased.rows;
  }

  /** Peers and channels are read once per short window and shared by concurrent payouts. */
  private peersMemo: { at: number; value: Promise<Array<{ pubkey: string }>> } | null = null;
  private channelsMemo: { at: number; value: Promise<Awaited<ReturnType<HubFiber["listChannels"]>>> } | null = null;

  private peers(maxAgeMs = 500) {
    if (!this.peersMemo || Date.now() - this.peersMemo.at > maxAgeMs) {
      this.peersMemo = { at: Date.now(), value: this.hub.listPeers() };
      this.peersMemo.value.catch(() => (this.peersMemo = null));
    }
    return this.peersMemo.value;
  }

  private channels(maxAgeMs = 500) {
    if (!this.channelsMemo || Date.now() - this.channelsMemo.at > maxAgeMs) {
      this.channelsMemo = { at: Date.now(), value: this.hub.listChannels() };
      this.channelsMemo.value.catch(() => (this.channelsMemo = null));
    }
    return this.channelsMemo.value;
  }

  /** Wake payouts waiting for this payee, e.g. when their node comes back online. */
  async wakePayee(payeePubkey: string): Promise<number> {
    const res = await this.db
      .updateTable("payout")
      .set({ next_attempt_at: this.opts.now(), updated_at: new Date() })
      .where("payee_pubkey", "=", normPubkey(payeePubkey))
      .where("status", "in", ["waiting_payee", "needs_capacity"])
      .executeTakeFirst();
    const n = Number(res.numUpdatedRows);
    this.peersMemo = null;
    this.channelsMemo = null;
    if (n) this.kick();
    return n;
  }

  private async handle(p: Payout): Promise<void> {
    this.inProgress.add(p.id);
    try {
      if (!p.payment_hash || !p.invoice) {
        // Never ask for a new invoice while an earlier send of this payout might still land.
        const earlier = await this.db.selectFrom("payout_attempt").select(["payment_hash"]).where("payout_id", "=", p.id).where((eb) => eb.or([eb("outcome", "is", null), eb("outcome", "=", "unknown")])).execute();
        for (const e of earlier) {
          const st = await this.hub.getPayment(e.payment_hash);
          if (st?.status === "Success") {
            await this.db.updateTable("payout").set({ payment_hash: e.payment_hash }).where("id", "=", p.id).where("payment_hash", "is", null).execute();
            return void (await this.markPaid({ ...p, payment_hash: e.payment_hash }, st));
          }
          if (st && st.status !== "Failed") {
            return void (await this.update(p, { last_error: "an earlier send is still in flight", next_attempt_at: this.later(10_000) }));
          }
          await this.closeOpenAttempts(p.id, "failed", st?.failedError ?? "no session");
        }
        await this.update(p, { status: "needs_invoice", last_error: "no invoice" });
        return;
      }
      // 1. Ask fnn what it knows about this hash before anything else.
      const known = await this.hub.getPayment(p.payment_hash);
      if (known?.status === "Success") return void (await this.markPaid(p, known));
      if (known && (known.status === "Inflight" || known.status === "Created")) {
        if (!(await this.closedOnTheWay(p))) return void (await this.update(p, { status: "sending", next_attempt_at: this.later(this.pollDelay(p)) }));
        if (!(await this.leftOut(p, p.payment_hash))) return void (await this.update(p, { status: "sending", last_error: ON_CLOSED_CHANNEL, next_attempt_at: this.later(CAUGHT_POLL_MS) }));
        await this.supersede(p, "the payee's channel closed without this payment; new invoice requested", await this.currentPubkey(p), "left out of the closing transaction of the payee's channel");
        return;
      }
      // known is null (never sent) or Failed: a send is allowed.
      if (known?.status === "Failed") {
        await this.closeOpenAttempts(p.id, "failed", known.failedError);
      }
      if (p.attempts >= this.opts.maxAttempts) {
        await this.fail(p, `gave up after ${p.attempts} attempts: ${known?.failedError ?? p.last_error ?? "unknown"}`);
        return;
      }
      // It was on its way when the payee's channel closed, and the hub has taken it back. The payee's node counts that
      // invoice as used and would turn it down again.
      if (known?.status === "Failed" && (await this.closedOnTheWay(p))) {
        await this.supersede(p, "the payee's channel closed while this was on its way; new invoice requested", await this.currentPubkey(p));
        return;
      }
      // The wallet was replaced while this was on its way to the old one: the new one has to ask for it.
      if (known?.status === "Failed") {
        const current = await this.currentPubkey(p);
        if (current !== p.payee_pubkey) {
          await this.supersede(p, "wallet replaced; new invoice needed", current);
          return;
        }
      }
      // 2. Pre-send checks.
      const expiresAt = p.invoice_expires_at ?? (await this.hub.parseInvoice(p.invoice)).expiresAt;
      const remainingS = expiresAt ? (expiresAt.getTime() - this.opts.now().getTime()) / 1000 : Infinity;
      if (remainingS < this.opts.minRemainingAtSendS) {
        await this.supersede(p);
        return;
      }
      const isPeer = (list: Array<{ pubkey: string }>) => list.some((x) => normPubkey(x.pubkey) === p.payee_pubkey);
      // A shared lookup may predate a reconnect; never park a payout as offline on a stale answer.
      if (!isPeer(await this.peers()) && !isPeer(await this.peers(0))) {
        await this.update(p, { status: "waiting_payee", last_error: "payee offline", next_attempt_at: this.later(this.opts.waitingPayeeRetryMs) });
        this.publish(p, "payout.waiting", "waiting_payee");
        return;
      }
      // fnn force-closes a channel whose peer leaves a payment unacknowledged for 30 s (PEER_CHANNEL_RESPONSE_TIMEOUT,
      // counting while the peer is away), and the hub can list a peer for a moment after its page has gone. So never
      // start a payment to a browser wallet that said goodbye since its last presence, or that has gone quiet.
      const away = await walletAway(this.db, p.payee_pubkey, this.opts.presenceFreshMs);
      if (away) {
        await this.update(p, { status: "waiting_payee", last_error: away, next_attempt_at: this.later(this.opts.waitingPayeeRetryMs) });
        this.publish(p, "payout.waiting", "waiting_payee");
        return;
      }
      const canSend = (list: Awaited<ReturnType<HubFiber["listChannels"]>>) =>
        list.some((c) => normPubkey(c.peerPubkey) === p.payee_pubkey && c.stateName === "ChannelReady" && c.enabled && c.localBalance - c.offeredTlcBalance >= p.amount_shannons - p.deposit_shannons);
      // As with peers, re-check a "no capacity" answer against a fresh channel list (a channel may have just opened).
      const sendable = canSend(await this.channels()) || canSend(await this.channels(0));
      if (!sendable) {
        await this.update(p, { status: "needs_capacity", last_error: "no ready channel with enough outbound to payee", next_attempt_at: this.later(this.opts.waitingPayeeRetryMs) });
        this.publish(p, "payout.waiting", "needs_capacity");
        await this.custodyFull(p);
        return;
      }
      // 3. Campaign exposure check and the move to `sending` happen under one per-campaign lock, so concurrent
      //    workers cannot all pass the check before any of them counts as committed. Then record the attempt and send.
      const claimed = await this.db.transaction().execute(async (tx) => {
        if (this.guard && p.campaign_id) {
          await sql`SELECT pg_advisory_xact_lock(hashtext(${`exposure:${p.campaign_id}`}))`.execute(tx);
        }
        // The row may have changed since it was leased (e.g. the payee's wallet was replaced): never send then.
        const current = await tx.selectFrom("payout").select(["status", "payment_hash", "invoice"]).where("id", "=", p.id).forUpdate().executeTakeFirst();
        if (!current || current.payment_hash !== p.payment_hash || current.invoice !== p.invoice || current.status !== p.status) {
          return { abort: true as const };
        }
        // Again at the last moment, so a goodbye that lands during the checks above still stops the send.
        const away = await walletAway(tx, p.payee_pubkey, this.opts.presenceFreshMs);
        if (away) return { wait: { status: "waiting_payee" as PayoutStatus, reason: away, retryInMs: this.opts.waitingPayeeRetryMs } };
        if (this.guard && p.campaign_id) {
          const wait = await this.guard.beforeSend(p, tx);
          if (wait) return { wait };
        }
        const a = await tx.insertInto("payout_attempt").values({ payout_id: p.id, payment_hash: p.payment_hash! }).returning("id").executeTakeFirstOrThrow();
        await tx
          .updateTable("payout")
          .set({ status: "sending", attempts: sql`attempts + 1`, first_sent_at: sql`coalesce(first_sent_at, now())`, updated_at: new Date() })
          .where("id", "=", p.id)
          .execute();
        return { attempt: a.id };
      });
      if ("abort" in claimed) return;
      if ("wait" in claimed) {
        const wait = claimed.wait!;
        await this.update(p, { status: wait.status, last_error: wait.reason, next_attempt_at: this.later(wait.retryInMs) });
        return;
      }
      const attempt = claimed.attempt;
      let state: PaymentState;
      try {
        // Pin the TLC window (final delta + 4 h) so a payee cannot hold the hub's payment for days.
        const finalDelta = p.invoice_final_delta_ms ?? (await this.hub.parseInvoice(p.invoice)).finalExpiryDeltaMs ?? 9_600_000n;
        state = await this.hub.sendPayment({ invoice: p.invoice, maxFeeAmount: this.opts.maxFeeShannons, tlcExpiryLimitMs: finalDelta + FOUR_HOURS_MS });
      } catch (err) {
        if (err instanceof RpcTransportError) {
          await this.finishAttempt(attempt, "unknown", err.message);
          await this.update({ ...p, attempts: p.attempts + 1 }, { status: "sending", last_error: `outcome unknown: ${err.message}`, next_attempt_at: this.later(3000) });
          return;
        }
        if (err instanceof RpcRemoteError) {
          await this.finishAttempt(attempt, "refused", err.message);
          await this.onRefused({ ...p, attempts: p.attempts + 1 }, err.message);
          return;
        }
        throw err;
      }
      // 4. Watch it settle for a short window; anything slower is picked up by the next tick.
      state = await this.pollUntilTerminal(p.payment_hash, state);
      if (state.status === "Success") {
        await this.finishAttempt(attempt, "success", null);
        await this.markPaid({ ...p, attempts: p.attempts + 1 }, state);
      } else if (state.status === "Failed") {
        await this.finishAttempt(attempt, "failed", state.failedError);
        await this.onRefused({ ...p, attempts: p.attempts + 1 }, state.failedError ?? "failed");
      } else {
        await this.update(p, { status: "sending", next_attempt_at: this.later(2000) });
      }
    } catch (err) {
      // Unknown errors keep the lease and retry later; nothing was sent unless an attempt row says so.
      await this.update(p, { last_error: `worker error: ${(err as Error).message}`, next_attempt_at: this.later(10_000) }).catch(() => {});
    } finally {
      this.inProgress.delete(p.id);
    }
  }

  private async pollUntilTerminal(hash: string, state: PaymentState): Promise<PaymentState> {
    const deadline = Date.now() + this.opts.pollWindowMs;
    let current = state;
    let delay = 150;
    while ((current.status === "Created" || current.status === "Inflight") && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(1000, delay * 1.5);
      current = (await this.hub.getPayment(hash)) ?? current;
    }
    return current;
  }

  private async onRefused(p: Payout, message: string): Promise<void> {
    // fnn already has a session for this hash (e.g. our own earlier send): ask it, never send again.
    if (/already exists/i.test(message)) {
      return void (await this.update(p, { status: "sending", last_error: message, next_attempt_at: this.opts.now() }));
    }
    if (/expired/i.test(message)) return void (await this.supersede(p));
    const offline = /(peer|not connected|offline|no path|route|unreachable|disconnected)/i.test(message);
    const capacity = /(insufficient|balance|capacity|liquidity)/i.test(message);
    if (p.attempts >= this.opts.maxAttempts) return void (await this.fail(p, message));
    const status: PayoutStatus = capacity ? "needs_capacity" : offline ? "waiting_payee" : "ready";
    // A peer that just reconnected is "online" before its channel finishes reestablishing, which fnn reports
    // as "no path found": retry within seconds first, then fall back to the slow presence-driven schedule.
    const quick = Math.min(60_000, 3000 * 2 ** Math.max(0, p.attempts - 1));
    const backoff = capacity ? this.opts.waitingPayeeRetryMs : offline ? (p.attempts <= 5 ? quick : this.opts.waitingPayeeRetryMs) : Math.min(5 * 60_000, 2000 * 2 ** p.attempts);
    await this.update(p, { status, last_error: message, next_attempt_at: this.later(backoff) });
    this.publish(p, "payout.waiting", status);
    if (capacity) await this.custodyFull(p);
  }

  private async markPaid(p: Payout, state: PaymentState): Promise<void> {
    if (!state.preimage || sha256Hex(state.preimage) !== p.payment_hash) {
      await this.alert("preimage_mismatch", `Payment ${p.payment_hash} succeeded without a matching preimage`, { payoutId: p.id });
    }
    const paid = await this.db.transaction().execute(async (tx) => {
      const res = await tx
        .updateTable("payout")
        .set({ status: "paid", preimage: state.preimage, fee_shannons: state.fee, paid_at: state.updatedAt, last_error: null, updated_at: new Date() })
        .where("id", "=", p.id)
        .where("status", "<>", "paid")
        .returningAll()
        .executeTakeFirst();
      if (!res) return null;
      await sql`UPDATE payout_attempt SET outcome = 'success', finished_at = now() WHERE payout_id = ${p.id} AND outcome IS NULL`.execute(tx);
      await appendLedger(tx, {
        campaignId: p.campaign_id,
        type: "payout.paid",
        refId: p.id,
        data: {
          kind: p.kind,
          submissionId: p.submission_id,
          amountShannons: p.amount_shannons.toString(),
          depositShannons: p.deposit_shannons.toString(),
          paymentHash: p.payment_hash,
          preimage: state.preimage,
          payee: p.payee_pubkey,
          description: p.description,
          feeShannons: state.fee.toString(),
          approvedAt: p.approved_at.toISOString(),
          paidAt: state.updatedAt.toISOString(),
        },
      });
      return res;
    });
    if (!paid) return;
    this.publish(paid, "payout.paid", "paid");
    await sql`UPDATE ops_alert SET resolved_at = now() WHERE kind = 'custody_full' AND resolved_at IS NULL AND EXISTS (SELECT 1 FROM fiber_node WHERE pubkey = ${p.payee_pubkey} AND custodial)`.execute(this.db);
    if (this.guard && paid.campaign_id) await this.guard.afterPaid(paid);
  }

  /** A payout the payee's wallet deposit paid in full, on chain (mainnet rules): tell the payee, let tranches follow. */
  async paidByDeposit(p: Payout): Promise<void> {
    this.publish(p, "payout.paid", "paid");
    if (this.guard && p.campaign_id) await this.guard.afterPaid(p);
  }

  /** The payee's channel closed after this invoice was last sent. */
  private async closedOnTheWay(p: Payout): Promise<boolean> {
    const row = await this.db
      .selectFrom("closed_channel as c")
      .innerJoin("fiber_node as n", "n.id", "c.node_id")
      .innerJoin("payout_attempt as a", (j) => j.on("a.payout_id", "=", p.id).on("a.payment_hash", "=", p.payment_hash!))
      .select("c.channel_id")
      .where("n.pubkey", "=", p.payee_pubkey)
      .whereRef("c.created_at", ">", "a.started_at")
      .limit(1)
      .executeTakeFirst();
    return row !== undefined;
  }

  /** The payee's wallet now: another one than the payout was meant for, once they replaced it. */
  private async currentPubkey(p: Payout): Promise<string> {
    return (p.payee_account_id && (await activeNode(this.db, p.payee_account_id))?.pubkey) || p.payee_pubkey;
  }

  /**
   * The hub calls a payment under way for good when its channel closed at one exact moment: after the payee's node had
   * taken note of it, but before both sides had signed it in. The closing transaction then leaves it out, nobody can ever
   * claim it, and fnn (0.10.1) does not notice. Sending it again is safe only once all of this is certain: the hub is
   * done with every channel that carries it, each closing transaction proves that the hub kept the money, and nothing of
   * the amount is missing there (an invoice may be paid in parts, and fnn tries a part that failed again).
   */
  private async leftOut(p: Payout, paymentHash: string): Promise<boolean> {
    if (!this.opts.closeTerms) return false;
    const carrying = (await this.hub.listChannels({ includeClosed: true })).filter((c) => c.pendingTlcs.some((t) => t.paymentHash === paymentHash));
    if (carrying.length === 0 || !carrying.every((c) => c.settled && c.closeTxHash)) return false;
    const sent = carrying.flatMap((c) => c.pendingTlcs).filter((t) => t.paymentHash === paymentHash);
    if (sent.reduce((sum, t) => sum + t.amount, 0n) < p.amount_shannons - p.deposit_shannons) return false;
    try {
      for (const c of carrying) {
        const terms = await this.opts.closeTerms(c.closeTxHash!);
        if (!terms || !neverArrived(c, terms, paymentHash)) return false;
      }
    } catch {
      // The chain's public node says no now and then: the next look will tell.
      return false;
    }
    const now = await this.hub.getPayment(paymentHash);
    return now?.status === "Inflight" || now?.status === "Created";
  }

  private async supersede(p: Payout, reason = "invoice expired or expiring; new invoice requested", payee = p.payee_pubkey, lost: string | null = null): Promise<void> {
    // Only reached when nothing can come of this hash any more (no live session, or see leftOut), so the old invoice can be dropped.
    const dropped = await this.db.transaction().execute(async (tx) => {
      const { numUpdatedRows } = await tx
        .updateTable("payout")
        .set({ status: "needs_invoice", invoice: null, payment_hash: null, payee_pubkey: payee, last_error: reason, updated_at: new Date() })
        .where("id", "=", p.id)
        .where("payment_hash", "=", p.payment_hash)
        .where("status", "!=", "paid")
        .executeTakeFirst();
      // Asking the hub and the chain took a moment: somebody else may have moved the payout on.
      if (numUpdatedRows === 0n) return false;
      if (lost) await this.closeOpenAttempts(p.id, "lost", lost, tx);
      await appendLedger(tx, { campaignId: p.campaign_id, type: "payout.invoice_superseded", refId: p.id, data: { paymentHash: p.payment_hash } });
      return true;
    });
    if (dropped) this.publish(p, "payout.invoice_needed", "needs_invoice");
  }

  private async fail(p: Payout, reason: string): Promise<void> {
    await this.update(p, { status: "failed_final", last_error: reason });
    await this.alert("payout_failed_final", `Payout ${p.id} failed after ${p.attempts} attempts: ${reason}`, { payoutId: p.id });
    this.publish(p, "payout.updated", "failed_final");
  }

  private async closeOpenAttempts(payoutId: string, outcome: "failed" | "lost", error: string | null, db: Db | Tx = this.db): Promise<void> {
    await sql`UPDATE payout_attempt SET outcome = ${outcome}, error = ${error}, finished_at = now() WHERE payout_id = ${payoutId} AND (outcome IS NULL OR outcome = 'unknown')`.execute(db);
  }

  private async finishAttempt(id: string, outcome: "success" | "failed" | "unknown" | "refused", error: string | null): Promise<void> {
    await this.db.updateTable("payout_attempt").set({ outcome, error, finished_at: new Date() }).where("id", "=", id).execute();
  }

  private async update(p: Payout, set: Partial<{ status: PayoutStatus; last_error: string | null; next_attempt_at: Date }>): Promise<void> {
    await this.db.updateTable("payout").set({ ...set, updated_at: new Date() }).where("id", "=", p.id).where("status", "<>", "paid").execute();
    if (set.status && set.status !== p.status && set.status !== "sending") this.publish(p, "payout.updated", set.status);
  }

  /** The custodial wallets share one channel. When it can take no more, only an operator can make room. */
  private async custodyFull(p: Payout): Promise<void> {
    const node = await this.db.selectFrom("fiber_node").select("custodial").where("pubkey", "=", p.payee_pubkey).where("custodial", "=", true).limit(1).executeTakeFirst();
    if (!node) return;
    await this.db.transaction().execute(async (tx) => {
      // Several payouts can find the channel full at the same moment.
      await sql`SELECT pg_advisory_xact_lock(hashtext('alert:custody_full'))`.execute(tx);
      const open = await tx.selectFrom("ops_alert").select("id").where("kind", "=", "custody_full").where("resolved_at", "is", null).executeTakeFirst();
      if (!open) await this.alert("custody_full", "The custodial wallets' channel has no room for a payout. Move CKB from the custody node to the hub over Fiber.", { payoutId: p.id }, tx);
    });
  }

  private async alert(kind: string, message: string, data: Record<string, unknown>, db: Db | Tx = this.db): Promise<void> {
    await db.insertInto("ops_alert").values({ kind, message, data: JSON.stringify(data) }).execute();
  }

  private publish(p: Payout, type: "payout.paid" | "payout.waiting" | "payout.updated" | "payout.invoice_needed", status: string): void {
    this.bus.publish({ type, payoutId: p.id, campaignId: p.campaign_id, payeeAccountId: p.payee_account_id, status });
  }

  private pollDelay(p: Payout): number {
    // p.updated_at moves on every lease, so measure from the first send; payments normally settle in
    // about a second, and only a payee that vanished mid-payment stays Inflight for long.
    const ageMs = this.opts.now().getTime() - (p.first_sent_at?.getTime() ?? this.opts.now().getTime());
    return ageMs < 120_000 ? 1000 : ageMs < 10 * 60_000 ? 5000 : 30_000;
  }

  private later(ms: number): Date {
    return new Date(this.opts.now().getTime() + ms);
  }
}
