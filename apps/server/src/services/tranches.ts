/**
 * Campaign budget as Fiber hold-invoice tranches on the hub.
 *
 * - The builder's own browser node pays K hold invoices; the money stays locked in the builder's channel
 *   (a pending TLC) until the hub settles or cancels. "Locked, not sent."
 * - Proba owns each tranche's preimage (32 random bytes, sealed at rest, committed before new_invoice).
 * - The hold window is pinned: invoice final_expiry_delta = H + 160 min + 60 min and the builder's
 *   send_payment uses tlc_expiry_limit = final_expiry_delta + 4 h, which makes the TLC expiry exactly
 *   send + final_expiry_delta + 4 h (measured on testnet).
 * - Exposure rule: with settled amount S, committed payouts P and the next Received tranche T, a payout p is
 *   sent only if P + p <= S + T; otherwise T is settled first. Fronted money never exceeds one tranche and is
 *   always backed by a Received hold the hub can settle; with no Received tranche left nothing is fronted.
 * - After each payout, a tranche is settled once paid receipts cover it, so every settlement is justified by
 *   published receipts.
 * - Every tranche is settled or cancelled at least 3 hours before its TLC expiry minus 161 minutes.
 * - When the builder's channel closes, the holds in it stay good: the hub can collect each on chain with its preimage
 *   from a third of Fiber's delay on. They only have to be decided CLAIM_MS before they run out.
 * - At close: settle what committed payouts need, refund the partly used remainder to the builder's own
 *   invoice, cancel the rest.
 */
import { createHash, randomBytes } from "node:crypto";
import { payoutDescription, trancheDescription, TEMPLATES } from "@proba/shared";
import type { Db, Tx } from "../db/index.js";
import { sql } from "../db/index.js";
import type { Campaign, Payout, Tranche, TrancheStatus } from "../db/types.js";
import type { HubChannel, HubFiber } from "../fiber/hub.js";
import { RpcTransportError } from "../fiber/rpc.js";
import type { EventBus } from "./events.js";
import { appendLedger } from "./ledger.js";
import type { PayoutGuard, PayoutService, SendGuardResult } from "./payouts.js";
import type { CampaignFunding } from "./funding.js";
import type { SecretBox } from "./secrets.js";
import { activeNode, walletAway } from "./nodes.js";
import { campaignBudget } from "./budget.js";
import { campaignDays } from "./clock.js";
import { badRequest, conflict } from "../http/errors.js";
import { playMoney, playOwed, playRun } from "./play.js";

const MIN_MS = 60_000n;
const HOUR_MS = 60n * MIN_MS;
const DAY_MS = 24n * HOUR_MS;
/** fnn fails a held TLC back at expiry minus 160 min minus up to 60 s. */
const FAILBACK_MS = 161n * MIN_MS;
/** Resolve every hold this long before the fail-back point. */
const SAFETY_MS = 3n * HOUR_MS;
/** How long after a hold ran out its settlement may still show up on chain before it is given up. */
const ON_CHAIN_MS = Number(24n * HOUR_MS);
/** A hold in a closed channel is decided this long before it runs out: about 80 minutes of Fiber's delay, and room. */
const CLAIM_MS = Number(4n * HOUR_MS);
/** With less time than this left it is given up, for the hub may not get to it before it runs out. */
const LEAST_CLAIM_MS = Number(2n * HOUR_MS);
const MAX_HOLD_MS = 8n * DAY_MS;
const MIN_HOLD_MS = DAY_MS;
const MAX_TRANCHES = 10;
const MAX_TRANCHES_TOTAL = 100;
/** Tranche states that hold no money and never will again. */
const ENDED: TrancheStatus[] = ["cancelled", "expired", "failed"];

export interface HoldPlan {
  holdMs: bigint;
  finalExpiryDeltaMs: bigint;
  tlcExpiryLimitMs: bigint;
  invoiceExpirySeconds: number;
}

/**
 * Hold length H: campaign duration plus the longest review timeout plus 24 hours (all on the campaign
 * clock), between 1 and 8 days.
 */
export function holdPlan(campaign: Pick<Campaign, "template" | "clock_speed" | "duration_days">, longestTimeoutS: number): HoldPlan {
  const speed = BigInt(campaign.clock_speed);
  const durationMs = (BigInt(campaignDays(campaign)) * DAY_MS) / speed;
  const reviewMs = (BigInt(longestTimeoutS) * 1000n) / speed;
  const graceMs = DAY_MS / speed;
  let holdMs = durationMs + reviewMs + graceMs;
  if (holdMs > MAX_HOLD_MS) holdMs = MAX_HOLD_MS;
  // A floor of a day keeps demo-clock campaigns from cycling tranches every few hours.
  if (holdMs < MIN_HOLD_MS) holdMs = MIN_HOLD_MS;
  const finalExpiryDeltaMs = holdMs + 160n * MIN_MS + 60n * MIN_MS;
  return {
    holdMs,
    finalExpiryDeltaMs,
    tlcExpiryLimitMs: finalExpiryDeltaMs + 4n * HOUR_MS,
    invoiceExpirySeconds: Number(holdMs / 1000n) + 3600,
  };
}

export function sha256Hex(buf: Buffer): string {
  return `0x${createHash("sha256").update(buf).digest("hex")}`;
}

export class TrancheService implements CampaignFunding, PayoutGuard {
  constructor(
    private readonly db: Db,
    private readonly hub: HubFiber,
    private readonly bus: EventBus,
    private readonly box: SecretBox,
    private readonly payouts: PayoutService,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Total tester payouts the campaign can owe: every step at its max per tester, for every tester, plus bonuses. */
  async campaignBudgetShannons(campaignId: string): Promise<{ budget: bigint; largestStep: bigint; campaign: Campaign }> {
    const campaign = await this.db.selectFrom("campaign").selectAll().where("id", "=", campaignId).executeTakeFirstOrThrow();
    const steps = await this.db.selectFrom("step_def").selectAll().where("campaign_id", "=", campaignId).execute();
    let perTester = 0n;
    let largest = 0n;
    for (const s of steps) {
      perTester += s.tester_payout_shannons * BigInt(s.max_per_tester);
      if (s.tester_payout_shannons > largest) largest = s.tester_payout_shannons;
    }
    const bonusUsd = TEMPLATES[campaign.template].completionBonusUsd ?? 0;
    if (bonusUsd > 0) {
      const bonus = BigInt(Math.floor(bonusUsd / Number(campaign.ckb_usd_rate))) * 100_000_000n;
      perTester += bonus;
      if (bonus > largest) largest = bonus;
    }
    return { budget: perTester * BigInt(campaign.tester_cap), largestStep: largest, campaign };
  }

  /**
   * Create tranche hold invoices. On a draft campaign the budget is split into `count` equal tranches;
   * on a funded or live campaign `count` more tranches of the same size are added.
   */
  async requestTranches(campaignId: string, builderId: string, count: number): Promise<Tranche[]> {
    return this.fundingLock(campaignId, () => this.requestTranchesLocked(campaignId, builderId, count));
  }

  private async requestTranchesLocked(campaignId: string, builderId: string, count: number): Promise<Tranche[]> {
    if (count < 1 || count > MAX_TRANCHES) throw badRequest("bad_count", `Request 1 to ${MAX_TRANCHES} tranches.`);
    const { budget, largestStep, campaign } = await this.campaignBudgetShannons(campaignId);
    if (campaign.builder_id !== builderId) throw badRequest("not_owner", "Not your campaign.");
    if (campaign.deleted_at) throw conflict("deleted", "This campaign was deleted.");
    if (!["draft", "funding", "live"].includes(campaign.status)) throw conflict("bad_status", "This campaign can no longer be funded.");
    if (budget <= 0n) throw badRequest("no_budget", "Add at least one paid step first.");
    const steps = await this.db.selectFrom("step_def").select(["timeout_s"]).where("campaign_id", "=", campaignId).execute();
    const longestTimeoutS = Math.max(0, ...steps.map((s) => s.timeout_s ?? 0));
    const plan = holdPlan(campaign, longestTimeoutS);
    // A draft has no active tranche unless an earlier request stopped half way (the hub did not answer). Those would
    // come on top of the ones made now, and the builder would lock more than the budget: cancel them first.
    if (campaign.status === "draft") {
      const stray = await this.db.selectFrom("tranche").selectAll().where("campaign_id", "=", campaignId).where("status", "not in", ENDED).orderBy("idx").execute();
      for (const t of stray) {
        if (!(await this.cancelHold(t, "funding restarted"))) throw conflict("holds_pending", "Proba could not cancel an earlier hold just now. Nothing was changed; please try again in a minute.");
      }
    }
    const existing = await this.db.selectFrom("tranche").select(["idx", "status"]).where("campaign_id", "=", campaignId).orderBy("idx", "desc").execute();
    // Holds cancelled by a budget change, or that expired or failed, no longer count; their numbers are not reused.
    const activeCount = existing.filter((t) => !ENDED.includes(t.status)).length;
    if (activeCount + count > MAX_TRANCHES_TOTAL) throw conflict("too_many_tranches", "This campaign has the maximum number of tranches.");
    let size = campaign.tranche_shannons > 0n ? campaign.tranche_shannons : ceilCkb(budget / BigInt(count) + (budget % BigInt(count) === 0n ? 0n : 1n));
    if (campaign.status === "live" && playRun(campaign)) {
      // A replacement in a Play run costs a run, not a third of the campaign: ask for what the free places need, no more.
      const { missing } = await playMoney(this.db, campaign, this.now());
      if (missing <= 0n) throw conflict("covered", "Your locked budget already pays for every place in this campaign.");
      const each = ceilCkb(missing / BigInt(count) + 1n);
      if (each < size) size = each;
    }
    if (size < largestStep) size = largestStep;
    const created: Tranche[] = [];
    let idx = (existing[0]?.idx ?? 0) + 1;
    for (let i = 0; i < count; i++, idx++) {
      const preimage = randomBytes(32);
      const paymentHash = sha256Hex(preimage);
      // Commit the sealed preimage before the hub ever sees the hash.
      const row = await this.db
        .insertInto("tranche")
        .values({
          campaign_id: campaignId,
          idx,
          amount_shannons: size,
          payment_hash: paymentHash,
          preimage_enc: this.box.seal(preimage),
          final_expiry_delta_ms: plan.finalExpiryDeltaMs,
          tlc_expiry_limit_ms: plan.tlcExpiryLimitMs,
          hold_ms: plan.holdMs,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      try {
        const invoice = await this.hub.newHoldInvoice({
          amount: size,
          paymentHash,
          description: trancheDescription(campaignId, idx),
          expirySeconds: plan.invoiceExpirySeconds,
          finalExpiryDeltaMs: plan.finalExpiryDeltaMs,
        });
        const updated = await this.db.transaction().execute(async (tx) => {
          const t = await tx.updateTable("tranche").set({ invoice }).where("id", "=", row.id).returningAll().executeTakeFirstOrThrow();
          await appendLedger(tx, { campaignId, type: "tranche.requested", refId: row.id, data: { idx, amountShannons: size.toString(), paymentHash, holdMs: plan.holdMs.toString() } });
          return t;
        });
        created.push(updated);
        this.bus.publish({ type: "tranche.requested", campaignId, trancheId: row.id });
      } catch (err) {
        await this.db.updateTable("tranche").set({ status: "failed", last_error: (err as Error).message }).where("id", "=", row.id).execute();
        throw err;
      }
    }
    await this.db
      .updateTable("campaign")
      .set({
        status: campaign.status === "draft" ? "funding" : campaign.status,
        tranche_count: activeCount + count,
        tranche_shannons: campaign.status === "live" ? campaign.tranche_shannons : size,
        hold_ms: plan.holdMs,
        updated_at: this.now(),
      })
      .where("id", "=", campaignId)
      .execute();
    this.bus.publish({ type: "campaign.updated", campaignId });
    return created;
  }

  /**
   * Watcher, every few seconds:
   * - requested: notice the builder's hold arriving and record its real TLC deadline (from a channel list read
   *   after the invoice shows Received, so the TLC is never missed);
   * - received: confirm the hold is still there (invoice Received and TLC pending). If the builder's channel closed with
   *   it, it stays good on chain (see onClosedChannel); otherwise it is lost;
   * - settling: confirm the settlement completed (invoice Paid) before the money counts as received. If the
   *   builder's channel closed first, the hub collects the held payment on chain with the preimage, which takes hours:
   *   the invoice reads Paid once that is done, so the hold is only given up a day after it ran out.
   * Holds of a closed channel are not in the hub's normal channel list; `anywhere` looks among the closed ones too.
   */
  async watch(): Promise<number> {
    const live = await this.db
      .selectFrom("tranche")
      .selectAll()
      .where((eb) => eb.or([eb.and([eb("status", "=", "requested"), eb("invoice", "is not", null)]), eb("status", "in", ["received", "settling"])]))
      .orderBy("campaign_id")
      .orderBy("idx")
      .execute();
    if (!live.length) return 0;
    let changed = 0;
    let tlcs: Map<string, { expiry: Date }> | null = null;
    let every: HubChannel[] | null = null;
    /** A hold that the open channels do not have: `closed` when it is in a channel that closed. */
    const anywhere = async (hash: string, fresh = false) => {
      if (!every || fresh) every = await this.hub.listChannels({ includeClosed: true });
      const c = every.find((x) => x.pendingTlcs.some((t) => t.paymentHash === hash));
      return c ? { expiry: c.pendingTlcs.find((t) => t.paymentHash === hash)!.expiry, closed: c.close !== null } : null;
    };
    const pending = async (fresh = false) => {
      if (!tlcs || fresh) {
        const channels = await this.hub.listChannels();
        tlcs = new Map(channels.flatMap((c) => c.pendingTlcs.map((t) => [t.paymentHash, t] as const)));
      }
      return tlcs;
    };
    for (const t of live) {
      const status = await this.hub.getInvoiceStatus(t.payment_hash);
      if (t.status === "requested") {
        if (status === "Received") {
          // Read the channels after seeing Received so the TLC that made it Received is in the list.
          const tlc = (await pending(true)).get(t.payment_hash) ?? (await anywhere(t.payment_hash));
          if (!tlc) continue; // not visible yet: try again next tick
          const deadline = new Date(tlc.expiry.getTime() - Number(FAILBACK_MS + SAFETY_MS));
          // A hold paid without our pinned limit can be shorter than planned: refuse it and ask again.
          if (deadline.getTime() - this.now().getTime() < Number(t.hold_ms) / 2) {
            await this.cancelHold(t, "hold window shorter than planned");
            changed++;
            continue;
          }
          const moved = await this.db.transaction().execute(async (tx) => {
            const res = await tx
              .updateTable("tranche")
              .set({ status: "received", received_at: this.now(), tlc_expiry_at: tlc.expiry, settle_deadline_at: deadline })
              .where("id", "=", t.id)
              .where("status", "=", "requested")
              .executeTakeFirst();
            if (res.numUpdatedRows !== 1n) return false;
            await appendLedger(tx, { campaignId: t.campaign_id, type: "tranche.received", refId: t.id, data: { idx: t.idx, amountShannons: t.amount_shannons.toString(), paymentHash: t.payment_hash, tlcExpiry: tlc.expiry.toISOString() } });
            return true;
          });
          if (moved) {
            changed++;
            this.bus.publish({ type: "tranche.received", campaignId: t.campaign_id, trancheId: t.id });
            this.payouts.kick();
          }
        } else if (status === "Cancelled" || status === "Expired") {
          await this.mark(t, status === "Expired" ? "expired" : "cancelled", "tranche.cancelled", { reason: `hub invoice ${status}` });
          changed++;
        }
      } else if (t.status === "received") {
        if (status === "Received") {
          if (t.channel_closed_at || (await pending()).has(t.payment_hash) || (await pending(true)).has(t.payment_hash)) continue;
          // Before a hold is given up, the closed channels are read again, after the open ones that lacked it: another
          // channel may have closed since they were last read.
          let hold = await anywhere(t.payment_hash);
          if (!hold?.closed) hold = await anywhere(t.payment_hash, true);
          if (hold && !hold.closed) continue;
          if (!hold || !(await this.onClosedChannel(t, hold.expiry))) await this.lost(t, "the builder's held payment disappeared (failed back or channel closed)");
          changed++;
        } else if (status === "Cancelled" || status === "Expired") {
          await this.lost(t, `hub invoice ${status}`);
          changed++;
        }
      } else if (t.status === "settling") {
        if (status === "Paid") {
          await this.confirmSettled(t);
          changed++;
        } else if (status === "Received" && (t.tlc_expiry_at ?? t.settle_requested_at ?? t.created_at).getTime() + ON_CHAIN_MS < this.now().getTime()) {
          await this.lost(t, "settlement failed: the held payment ran out before the builder's wallet or the chain completed it");
          changed++;
        } else if (status === "Cancelled" || status === "Expired") {
          await this.lost(t, `settlement failed: hub invoice ${status}`);
          changed++;
        } else if (!t.channel_closed_at && !(await pending()).has(t.payment_hash)) {
          const hold = await anywhere(t.payment_hash);
          if (hold?.closed && (await this.onClosedChannel(t, hold.expiry))) changed++;
        }
      }
    }
    return changed;
  }

  /**
   * The builder's channel closed with this hold in it. The campaign goes on: testers are paid from the hold, and the hub
   * collects it on chain once it is settled. False when a hold that is not settled yet has too little time left for that.
   */
  private async onClosedChannel(t: Tranche, expiry: Date): Promise<boolean> {
    if (t.status === "received" && expiry.getTime() - LEAST_CLAIM_MS <= this.now().getTime()) return false;
    // Already past: the deadline guard decides it right after this.
    const latest = new Date(expiry.getTime() - CLAIM_MS);
    const deadline = t.settle_deadline_at && t.settle_deadline_at < latest ? t.settle_deadline_at : latest;
    const kept = await this.db.transaction().execute(async (tx) => {
      const res = await tx.updateTable("tranche").set({ channel_closed_at: this.now(), settle_deadline_at: deadline }).where("id", "=", t.id).where("status", "=", t.status).executeTakeFirst();
      if (res.numUpdatedRows !== 1n) return false;
      await appendLedger(tx, { campaignId: t.campaign_id, type: "tranche.channel_closed", refId: t.id, data: { idx: t.idx, amountShannons: t.amount_shannons.toString(), paymentHash: t.payment_hash, settleBy: deadline.toISOString() } });
      return true;
    });
    if (kept) this.bus.publish({ type: "campaign.updated", campaignId: t.campaign_id });
    return true;
  }

  /**
   * Settling or cancelling a hold needs an answer from the builder's wallet, and fnn closes the channel, with every hold
   * in it, when a wallet that is connected leaves it unanswered for 30 seconds. A sleeping laptop does exactly that. So
   * the hub hangs up on a wallet that has gone quiet: the answer then waits until the wallet is back.
   */
  private async hangUpIfAsleep(t: Tranche): Promise<void> {
    if (t.status !== "received" || t.channel_closed_at) return;
    const node = await this.db
      .selectFrom("fiber_node as n")
      .innerJoin("campaign as c", "c.builder_id", "n.account_id")
      .select("n.pubkey")
      .where("c.id", "=", t.campaign_id)
      .where("n.retired_at", "is", null)
      .executeTakeFirst();
    if (!node || !(await walletAway(this.db, node.pubkey))) return;
    const connected = async () => (await this.hub.listPeers()).some((p) => p.pubkey.replace(/^0x/, "") === node.pubkey);
    if (!(await connected())) return;
    await this.hub.disconnectPeer(node.pubkey);
    for (let i = 0; i < 20 && (await connected()); i++) await new Promise((r) => setTimeout(r, 100));
  }

  /**
   * End a hold as the watcher found it. What the hub said is only about the row as it was read: if a close, a settle or
   * a budget change moved the hold in the meantime, that is what happened to it and nothing is recorded here.
   */
  private async mark(t: Tranche, status: "cancelled" | "expired" | "failed", ledgerType: string, data: Record<string, unknown>): Promise<boolean> {
    const marked = await this.db.transaction().execute(async (tx) => {
      const res = await tx.updateTable("tranche").set({ status, cancelled_at: this.now() }).where("id", "=", t.id).where("status", "=", t.status).executeTakeFirst();
      if (res.numUpdatedRows !== 1n) return false;
      await appendLedger(tx, { campaignId: t.campaign_id, type: ledgerType, refId: t.id, data: { idx: t.idx, amountShannons: t.amount_shannons.toString(), paymentHash: t.payment_hash, ...data } });
      return true;
    });
    if (marked) this.bus.publish({ type: "tranche.cancelled", campaignId: t.campaign_id, trancheId: t.id });
    return marked;
  }

  /** A hold that backed fronted payouts is gone: stop counting it and alert the operator. */
  private async lost(t: Tranche, reason: string): Promise<void> {
    if (!(await this.mark(t, "failed", "tranche.lost", { reason, wasStatus: t.status }))) return;
    await this.db
      .insertInto("ops_alert")
      .values({ kind: "tranche_lost", message: `Tranche ${t.idx} of campaign ${t.campaign_id}: ${reason}`, data: JSON.stringify({ trancheId: t.id, paymentHash: t.payment_hash }) })
      .execute();
  }

  /**
   * Money of a hold that was given up can still arrive: the hub holds the preimage and may collect on chain later than
   * expected. It then counts like any settled hold, and the builder gets back what the campaign did not use.
   */
  async recoverLate(): Promise<number> {
    const given = await this.db.selectFrom("tranche").selectAll().where("status", "=", "failed").where("settle_requested_at", "is not", null).orderBy("settle_requested_at").execute();
    let found = 0;
    for (const t of given) {
      if ((await this.hub.getInvoiceStatus(t.payment_hash)) !== "Paid") continue;
      await this.confirmSettled(t);
      await this.db
        .updateTable("ops_alert")
        .set({ resolved_at: this.now() })
        .where("kind", "=", "tranche_lost")
        .where("resolved_at", "is", null)
        .where(sql<string>`data->>'trancheId'`, "=", t.id)
        .execute();
      found++;
    }
    return found;
  }

  /** The hub has the money of a settling (or given up) hold. */
  private async confirmSettled(t: Tranche): Promise<void> {
    const confirmed = await this.db.transaction().execute(async (tx) => {
      const res = await tx
        .updateTable("tranche")
        .set({ status: "settled", settled_at: this.now(), cancelled_at: null, last_error: null })
        .where("id", "=", t.id)
        .where("status", "=", t.status === "failed" ? "failed" : "settling")
        .executeTakeFirst();
      if (res.numUpdatedRows !== 1n) return false;
      const a = await this.amounts(tx, t.campaign_id);
      await appendLedger(tx, {
        campaignId: t.campaign_id,
        type: "tranche.settled",
        refId: t.id,
        data: {
          idx: t.idx,
          amountShannons: t.amount_shannons.toString(),
          paymentHash: t.payment_hash,
          preimage: `0x${this.box.open(t.preimage_enc).toString("hex")}`,
          paidReceiptsShannons: a.paid.toString(),
          committedShannons: a.committedSent.toString(),
        },
      });
      return true;
    });
    if (!confirmed) return;
    this.bus.publish({ type: "tranche.settled", campaignId: t.campaign_id, trancheId: t.id });
    this.payouts.kick();
    await this.maybeQueueRefund(t.campaign_id);
  }

  /**
   * Campaign totals and the next Received tranche, read in one statement so they come from one snapshot. Read
   * separately, a settle committing in between showed "nothing settling" and then the tranche after the one being
   * settled as next, so a second tranche was settled and the hub fronted two.
   */
  private async amounts(
    db: Db | Tx,
    campaignId: string,
  ): Promise<{ settled: bigint; settling: bigint; committedSent: bigint; paid: bigint; committedAll: bigint; refundsCommitted: bigint; nextReceivedId: string | null }> {
    const r = await sql<{ settled: bigint; settling: bigint; committed_sent: bigint; paid: bigint; committed_all: bigint; refunds_committed: bigint; next_received_id: string | null }>`
      SELECT
        (SELECT id FROM tranche WHERE campaign_id = ${campaignId} AND status = 'received' ORDER BY idx LIMIT 1) AS next_received_id,
        (SELECT coalesce(sum(amount_shannons), 0)::int8 FROM tranche WHERE campaign_id = ${campaignId} AND status = 'settled') AS settled,
        (SELECT coalesce(sum(amount_shannons), 0)::int8 FROM tranche WHERE campaign_id = ${campaignId} AND status = 'settling') AS settling,
        (SELECT coalesce(sum(amount_shannons), 0)::int8 FROM payout WHERE campaign_id = ${campaignId} AND status IN ('sending', 'paid')) AS committed_sent,
        (SELECT coalesce(sum(amount_shannons), 0)::int8 FROM payout WHERE campaign_id = ${campaignId} AND kind <> 'refund' AND status = 'paid') AS paid,
        (SELECT coalesce(sum(amount_shannons), 0)::int8 FROM payout WHERE campaign_id = ${campaignId} AND kind <> 'refund' AND status <> 'failed_final') AS committed_all,
        (SELECT coalesce(sum(amount_shannons), 0)::int8 FROM payout WHERE campaign_id = ${campaignId} AND kind = 'refund' AND status <> 'failed_final') AS refunds_committed`.execute(db);
    const row = r.rows[0]!;
    return {
      settled: row.settled,
      settling: row.settling,
      committedSent: row.committed_sent,
      paid: row.paid,
      committedAll: row.committed_all,
      refundsCommitted: row.refunds_committed,
      nextReceivedId: row.next_received_id,
    };
  }

  /** The tranche amounts() saw as next Received. settle() re-checks its status under the row lock. */
  private async nextReceived(db: Db | Tx, a: { nextReceivedId: string | null }): Promise<Tranche | null> {
    if (!a.nextReceivedId) return null;
    return (await db.selectFrom("tranche").selectAll().where("id", "=", a.nextReceivedId).executeTakeFirst()) ?? null;
  }

  private readonly settlesInFlight = new Map<string, Promise<void>>();

  /** Settle on its own connection, outside the caller's transaction, then let the outbox retry. */
  private settleSoon(t: Tranche, reason: string): void {
    if (this.settlesInFlight.has(t.id)) return;
    const run = new Promise<void>((resolve) => setImmediate(resolve))
      .then(() => this.settle(t, reason))
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        this.settlesInFlight.delete(t.id);
        this.payouts.kick();
      });
    this.settlesInFlight.set(t.id, run);
  }

  /** Resolves once every settle started by the exposure guard has finished (used by tests and shutdown). */
  async flush(): Promise<void> {
    while (this.settlesInFlight.size) await Promise.all([...this.settlesInFlight.values()]);
  }

  /**
   * PayoutGuard, run inside the outbox's per-campaign transaction (on its connection).
   * The hub fronts at most one tranche: the one being settled, or else the next Received one it can settle.
   * Money counts as received only once a settlement is confirmed, so a builder who is offline when a tranche
   * is settled pauses payouts at one tranche of exposure instead of letting the hub front the whole budget.
   */
  async beforeSend(p: Payout, tx: Tx): Promise<SendGuardResult | null> {
    if (!p.campaign_id) return null;
    const a = await this.amounts(tx, p.campaign_id);
    if (p.kind === "refund") {
      // A refund is paid only from confirmed settlements, after every step payout is covered.
      const ok = a.settling === 0n && a.settled >= a.committedAll + a.refundsCommitted;
      return ok ? null : { status: "ready", reason: "refund waits for settlements to complete", retryInMs: 15_000 };
    }
    if (a.settling > 0n) {
      if (a.committedSent + p.amount_shannons <= a.settled + a.settling) return null;
      return { status: "ready", reason: "waiting for the builder's wallet to complete the last settlement", retryInMs: 5000 };
    }
    const next = await this.nextReceived(tx, a);
    if (a.committedSent + p.amount_shannons <= a.settled + (next?.amount_shannons ?? 0n)) return null;
    if (!next) return { status: "ready", reason: "waiting for the builder to fund the next tranche", retryInMs: 30_000 };
    this.settleSoon(next, "exposure");
    return { status: "ready", reason: "settling the next tranche", retryInMs: 2000 };
  }

  /** PayoutGuard: settle the next tranche once paid receipts cover it (never while another is settling). */
  async afterPaid(p: Payout): Promise<void> {
    if (!p.campaign_id || p.kind === "refund") return;
    const a = await this.amounts(this.db, p.campaign_id);
    if (a.settling > 0n) return;
    const next = await this.nextReceived(this.db, a);
    if (next && a.paid >= a.settled + next.amount_shannons) await this.settle(next, "covered_by_receipts");
  }

  /**
   * Hand the hub a Received tranche's preimage. On acceptance the tranche is `settling` until the watcher sees
   * the invoice Paid. Any error is resolved by asking the hub, never by matching error text.
   */
  async settle(t: Tranche, reason: string): Promise<"settling" | "settled" | "unchanged" | "failed"> {
    await this.hangUpIfAsleep(t).catch(() => undefined);
    const result = await this.db.transaction().execute(async (tx) => {
      const locked = await tx.selectFrom("tranche").selectAll().where("id", "=", t.id).forUpdate().executeTakeFirstOrThrow();
      if (locked.status === "settling" || locked.status === "settled") return locked.status;
      if (locked.status !== "received") return "unchanged" as const;
      const preimage = `0x${this.box.open(locked.preimage_enc).toString("hex")}`;
      let accepted = false;
      let errorText: string | null = null;
      try {
        await this.hub.settleInvoice(locked.payment_hash, preimage);
        accepted = true;
      } catch (err) {
        errorText = (err as Error).message;
        if (err instanceof RpcTransportError) {
          // Outcome unknown: the next attempt asks again (a repeat settle of an accepted one is refused, see below).
          await tx.updateTable("tranche").set({ last_error: `settle outcome unknown: ${errorText}` }).where("id", "=", t.id).execute();
          return "unchanged" as const;
        }
      }
      if (!accepted) {
        const status = await this.hub.getInvoiceStatus(locked.payment_hash);
        // Paid, or Received with fnn refusing because it already holds a preimage: our earlier settle was accepted.
        const alreadyAccepted = status === "Paid" || (status === "Received" && /preimage|already/i.test(errorText ?? ""));
        if (alreadyAccepted) {
          // fall through to `settling`
        } else if (status === "Cancelled" || status === "Expired" || status === null) {
          await tx.updateTable("tranche").set({ status: "failed", last_error: `settle refused: ${errorText}`, cancelled_at: this.now() }).where("id", "=", t.id).execute();
          await appendLedger(tx, { campaignId: t.campaign_id, type: "tranche.lost", refId: t.id, data: { idx: t.idx, paymentHash: t.payment_hash, reason: errorText } });
          return "failed" as const;
        } else {
          await tx.updateTable("tranche").set({ last_error: `settle refused: ${errorText}` }).where("id", "=", t.id).execute();
          return "unchanged" as const;
        }
      }
      await tx.updateTable("tranche").set({ status: "settling", settle_requested_at: this.now(), last_error: null }).where("id", "=", t.id).execute();
      await appendLedger(tx, { campaignId: t.campaign_id, type: "tranche.settle_requested", refId: t.id, data: { idx: t.idx, amountShannons: t.amount_shannons.toString(), paymentHash: t.payment_hash, reason } });
      return "settling" as const;
    });
    if (result === "settling") {
      // With the builder online the hub reports Paid within about a second: confirm without waiting for the next tick.
      const status = await this.hub.getInvoiceStatus(t.payment_hash).catch(() => null);
      if (status === "Paid") {
        const fresh = await this.db.selectFrom("tranche").selectAll().where("id", "=", t.id).executeTakeFirstOrThrow();
        await this.confirmSettled(fresh);
        return "settled";
      }
      // It waits for the builder's wallet or, when the channel closed, for the chain: their page has to say so.
      this.bus.publish({ type: "campaign.updated", campaignId: t.campaign_id });
    }
    if (result === "failed") {
      await this.db.insertInto("ops_alert").values({ kind: "tranche_lost", message: `Tranche ${t.idx} of campaign ${t.campaign_id} could not be settled`, data: JSON.stringify({ trancheId: t.id }) }).execute();
    }
    return result;
  }

  /**
   * Serialise everything that creates or cancels a campaign's holds: requests, budget changes and deletion. A second
   * caller is refused at once (409, retry) rather than queued: a queued caller would park a pool connection while the
   * holder needs more of them, and enough of them would starve the pool.
   */
  private async fundingLock<T>(campaignId: string, fn: () => Promise<T>): Promise<T> {
    return this.db.connection().execute(async (conn) => {
      const key = `funding:${campaignId}`;
      const got = await sql<{ ok: boolean }>`SELECT pg_try_advisory_lock(hashtext(${key})) AS ok`.execute(conn);
      if (!got.rows[0]?.ok) throw conflict("funding_busy", "Proba is already changing this campaign's holds. Try again in a moment.");
      try {
        return await fn();
      } finally {
        await sql`SELECT pg_advisory_unlock(hashtext(${key}))`.execute(conn);
      }
    });
  }

  /**
   * Undo the funding of a campaign that was never published: cancel every hold (the money goes straight back to the
   * builder's channel) and put the campaign back to draft, so the steps, places and tranches can change; or delete it.
   * The campaign row stays locked throughout (FOR NO KEY UPDATE, so the cancels' ledger rows can still reference it),
   * so it cannot be published halfway. If a hold cannot be cancelled yet
   * (the hub did not answer), nothing changes and the builder is asked to try again.
   */
  async releaseUnpublished(campaignId: string, then: "draft" | "deleted"): Promise<Campaign> {
    return this.fundingLock(campaignId, () =>
      this.db.transaction().execute(async (tx) => {
        const c = await tx.selectFrom("campaign").selectAll().where("id", "=", campaignId).where("deleted_at", "is", null).forNoKeyUpdate().executeTakeFirst();
        if (!c) throw conflict("not_found", "This campaign no longer exists.");
        if (c.status !== "draft" && c.status !== "funding") {
          throw conflict(
            "published",
            then === "deleted" ? "A published campaign cannot be deleted: testers joined it and its report stays public. Close it instead." : "A published campaign's budget cannot be changed; add tranches instead.",
          );
        }
        const open = await this.db.selectFrom("tranche").selectAll().where("campaign_id", "=", campaignId).where("status", "not in", ENDED).orderBy("idx").execute();
        if (open.some((t) => t.status === "settling" || t.status === "settled")) throw conflict("holds_in_use", "Part of this budget has already been paid out, so it cannot be released.");
        for (const t of open) await this.cancelHold(t, then === "deleted" ? "campaign deleted" : "budget changed");
        const left = await this.db.selectFrom("tranche").select(["idx", "status"]).where("campaign_id", "=", campaignId).where("status", "not in", ENDED).execute();
        if (left.length) throw conflict("holds_pending", "Proba could not cancel every hold just now. Nothing was changed; please try again in a minute.");
        const updated = await tx
          .updateTable("campaign")
          .set({ status: "draft", tranche_count: 0, tranche_shannons: 0n, hold_ms: 0n, updated_at: this.now(), ...(then === "deleted" ? { deleted_at: this.now() } : {}) })
          .where("id", "=", campaignId)
          .returningAll()
          .executeTakeFirstOrThrow();
        await appendLedger(tx, {
          campaignId,
          type: then === "deleted" ? "campaign.deleted" : "campaign.unfunded",
          refId: campaignId,
          data: { cancelledTranches: open.map((t) => t.idx), releasedShannons: open.filter((t) => t.status === "received").reduce((a, t) => a + t.amount_shannons, 0n).toString() },
        });
        return updated;
      }),
    ).then((c) => {
      this.bus.publish({ type: "campaign.updated", campaignId });
      return c;
    });
  }

  /** Cancel a hold that is not needed; `unless` looks once more, with the campaign locked. Errors are resolved by asking the hub what the invoice's status is. */
  private async cancelHold(t: Tranche, reason: string, unless?: (tx: Tx) => Promise<boolean>): Promise<boolean> {
    await this.hangUpIfAsleep(t).catch(() => undefined);
    const outcome = await this.db.transaction().execute(async (tx) => {
      if (unless) {
        // Joining and starting a step lock the campaign too, so nobody can count on this hold in between.
        await tx.selectFrom("campaign").select("id").where("id", "=", t.campaign_id).forNoKeyUpdate().executeTakeFirstOrThrow();
        if (await unless(tx)) return "needed";
      }
      const locked = await tx.selectFrom("tranche").selectAll().where("id", "=", t.id).forUpdate().executeTakeFirstOrThrow();
      if (locked.status !== "requested" && locked.status !== "received") return locked.status === "cancelled" ? "cancelled" : "skipped";
      try {
        await this.hub.cancelInvoice(locked.payment_hash);
      } catch (err) {
        const errorText = (err as Error).message;
        if (err instanceof RpcTransportError) {
          await tx.updateTable("tranche").set({ last_error: `cancel outcome unknown: ${errorText}` }).where("id", "=", t.id).execute();
          return "unchanged";
        }
        const status = await this.hub.getInvoiceStatus(locked.payment_hash);
        // fnn refuses to cancel once it holds our preimage (an earlier settle whose response was lost). Paid, or
        // Received with that refusal, means the money is being collected: it must count, not be called cancelled.
        if (status === "Paid" || (status === "Received" && /preimage/i.test(errorText))) {
          await tx.updateTable("tranche").set({ status: "settling", settle_requested_at: this.now(), last_error: `cancel refused: ${errorText}` }).where("id", "=", t.id).execute();
          return "settling";
        }
        if (status !== "Cancelled" && status !== "Expired" && status !== null) {
          await tx.updateTable("tranche").set({ last_error: `cancel refused: ${errorText}` }).where("id", "=", t.id).execute();
          return "unchanged";
        }
      }
      await tx.updateTable("tranche").set({ status: "cancelled", cancelled_at: this.now(), last_error: null }).where("id", "=", t.id).execute();
      await appendLedger(tx, { campaignId: t.campaign_id, type: "tranche.cancelled", refId: t.id, data: { idx: t.idx, amountShannons: t.amount_shannons.toString(), paymentHash: t.payment_hash, reason } });
      return "cancelled";
    });
    if (outcome === "cancelled") this.bus.publish({ type: "tranche.cancelled", campaignId: t.campaign_id, trancheId: t.id });
    return outcome === "cancelled";
  }

  /**
   * Deadline guard: a hold nearing its fail-back point is settled if approved or still-undecided work needs it,
   * otherwise cancelled. A live campaign then gets one replacement tranche the builder funds next time they open Proba; a
   * Play run only if a place in it is free and not paid for.
   */
  async guardDeadlines(): Promise<number> {
    // Earliest deadline first, then tranche order, so the outcome never depends on row order.
    const due = await this.db
      .selectFrom("tranche")
      .selectAll()
      .where("status", "=", "received")
      .where((eb) => eb.or([eb("settle_deadline_at", "<=", this.now()), eb("settle_deadline_at", "is", null)]))
      .orderBy("settle_deadline_at")
      .orderBy("campaign_id")
      .orderBy("idx")
      .execute();
    for (const t of due) {
      const campaign = await this.db.selectFrom("campaign").select(["status", "builder_id", "template", "demo"]).where("id", "=", t.campaign_id).executeTakeFirstOrThrow();
      const isNeeded = async (db: Db | Tx) => {
        const a = await this.amounts(db, t.campaign_id);
        const { reserved } = await campaignBudget(db, t.campaign_id);
        // Testers in the middle of their 14 days were promised the rest, and no hold lasts that long.
        const owed = campaign.status === "live" && playRun(campaign) ? await playOwed(db, t.campaign_id, this.now()) : 0n;
        return a.committedAll + reserved + owed > a.settled + a.settling;
      };
      // Needed after all when it came to letting go: the next round, seconds later, collects it.
      const resolved = (await isNeeded(this.db)) ? ["settling", "settled"].includes(await this.settle(t, "deadline")) : await this.cancelHold(t, "deadline", isNeeded);
      if (!resolved) continue;
      if (campaign.status === "live") await this.requestTranches(t.campaign_id, campaign.builder_id, 1).catch(() => undefined);
    }
    return due.length;
  }

  /**
   * CampaignFunding, once nothing is undecided: settle what committed payouts need, cancel every other hold,
   * and queue the builder's refund of the unused remainder once every settlement is confirmed. Idempotent.
   */
  async finalize(campaignId: string): Promise<void> {
    // Unpaid hold invoices are cancelled first so a late payment cannot lock new money.
    const requested = await this.db.selectFrom("tranche").selectAll().where("campaign_id", "=", campaignId).where("status", "=", "requested").orderBy("idx").execute();
    for (const t of requested) await this.cancelHold(t, "campaign closed before funding");
    for (;;) {
      const a = await this.amounts(this.db, campaignId);
      if (a.settled + a.settling >= a.committedAll) break;
      const next = await this.nextReceived(this.db, a);
      if (!next) {
        // Every step reserves its money before anybody works on it, so this needs a person.
        await this.db.insertInto("ops_alert").values({ kind: "budget_short", message: `Campaign ${campaignId} closed owing ${Number((a.committedAll - a.settled - a.settling) / 1_000_000n) / 100} CKB more than it had locked`, data: JSON.stringify({ campaignId }) }).execute();
        break;
      }
      const r = await this.settle(next, "close");
      if (r !== "settling" && r !== "settled") throw new Error(`could not settle tranche ${next.idx} at close`);
    }
    const remaining = await this.db.selectFrom("tranche").selectAll().where("campaign_id", "=", campaignId).where("status", "=", "received").orderBy("idx").execute();
    for (const t of remaining) await this.cancelHold(t, "unused at close");
    await this.maybeQueueRefund(campaignId);
  }

  /** Queue the builder's refund once a closing campaign has no hold left in flight. */
  private async maybeQueueRefund(campaignId: string): Promise<void> {
    const campaign = await this.db.selectFrom("campaign").selectAll().where("id", "=", campaignId).executeTakeFirstOrThrow();
    if (!campaign.finalizing_at && campaign.status !== "closed") return;
    const open = await this.db.selectFrom("tranche").select("id").where("campaign_id", "=", campaignId).where("status", "in", ["requested", "received", "settling"]).executeTakeFirst();
    if (open) return;
    const a = await this.amounts(this.db, campaignId);
    const refund = a.settled - a.committedAll;
    if (a.refundsCommitted > 0n && refund > a.refundsCommitted) {
      // A campaign has one refund. Money that arrived after it needs a person to send the rest.
      const rest = `${Number((refund - a.refundsCommitted) / 1_000_000n) / 100} CKB`;
      await this.db.insertInto("ops_alert").values({ kind: "refund_short", message: `Campaign ${campaignId}: ${rest} arrived after the builder's refund and is still theirs`, data: JSON.stringify({ campaignId, shannons: (refund - a.refundsCommitted).toString() }) }).execute();
      return;
    }
    if (refund > 0n) await this.queueRefund(campaign, refund);
  }

  private async queueRefund(campaign: Campaign, amount: bigint): Promise<void> {
    const campaignId = campaign.id;
    const node = await activeNode(this.db, campaign.builder_id);
    const head = await this.db.selectFrom("ledger_event").select("hash").where("campaign_id", "=", campaignId).orderBy("seq", "desc").limit(1).executeTakeFirst();
    const refId = crypto.randomUUID();
    const description = payoutDescription({ kind: "refund", campaignId, refId, evidenceSha256: (head?.hash ?? "0".repeat(64)).replace(/^0x/, "") });
    await this.db
      .transaction()
      .execute(async (tx) => {
        await this.payouts.createPayout(tx, {
          campaignId,
          submissionId: null,
          kind: "refund",
          payeeAccountId: campaign.builder_id,
          payeePubkey: node?.pubkey ?? "00",
          amount,
          description,
          invoice: null,
        });
      })
      .catch((err: unknown) => {
        // One refund per campaign (unique index): a concurrent finalize already queued it.
        if (!/payout_one_refund/.test(String((err as Error).message))) throw err;
      });
  }
}

function ceilCkb(shannons: bigint): bigint {
  const ckb = 100_000_000n;
  return ((shannons + ckb - 1n) / ckb) * ckb;
}
