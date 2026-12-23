/**
 * Reconciliation: compare Proba's database with what the hub reports, at boot and every few minutes.
 *
 * Dangerous mismatches freeze all payouts (system_flag payouts_frozen) and raise an ops alert:
 * - a payout marked paid whose hub payment is not Success;
 * - a hub payment that succeeded for a hash the database does not record as paid (outside the in-flight window).
 * Benign drift is repaired, not frozen:
 * - a `sending` payout whose hub payment already succeeded or failed is resolved by the outbox (kicked);
 * - a settled tranche may still read Received while the builder is offline (the TLC completes on reconnect).
 */
import type { Db } from "../db/index.js";
import type { HubFiber } from "../fiber/hub.js";
import type { PayoutService } from "./payouts.js";

export interface ReconcileReport {
  checkedPayouts: number;
  checkedTranches: number;
  mismatches: Array<{ kind: string; ref: string; detail: string }>;
  frozen: boolean;
}

export const FROZEN_FLAG = "payouts_frozen";

export async function payoutsFrozen(db: Db): Promise<boolean> {
  const f = await db.selectFrom("system_flag").select("value").where("key", "=", FROZEN_FLAG).executeTakeFirst();
  return f?.value === true;
}

/** One open alert for what is wrong now: the same finding is not written again, and it closes when all is well. */
async function noteMismatches(db: Db, mismatches: ReconcileReport["mismatches"]): Promise<void> {
  const key = (m: ReconcileReport["mismatches"]) => m.map((x) => `${x.kind} ${x.ref}`).sort().join("\n");
  const open = await db.selectFrom("ops_alert").select(["id", "data"]).where("kind", "=", "reconciliation").where("resolved_at", "is", null).orderBy("created_at", "desc").execute();
  const same = open.find((a) => key((a.data as unknown as Partial<ReconcileReport>).mismatches ?? []) === key(mismatches));
  const over = open.filter((a) => a !== same || !mismatches.length).map((a) => a.id);
  if (over.length) await db.updateTable("ops_alert").set({ resolved_at: new Date() }).where("id", "in", over).execute();
  if (same || !mismatches.length) return;
  await db
    .insertInto("ops_alert")
    .values({ kind: "reconciliation", message: mismatchMessage(mismatches), data: JSON.stringify({ mismatches }) })
    .execute();
}

function mismatchMessage(m: ReconcileReport["mismatches"]): string {
  const waiting = m.every((x) => x.kind === "tranche_settling_long");
  if (waiting) return `${m.length === 1 ? "A builder's wallet has" : `${m.length} builders' wallets have`} not completed a settlement for 30 minutes. It completes when they open Proba.`;
  if (m.every((x) => x.kind === "tranche_collecting_long")) return `${m.length === 1 ? "A settled hold" : `${m.length} settled holds`} of a closed channel still ${m.length === 1 ? "waits" : "wait"} for the hub to collect on chain after 6 hours.`;
  if (m.every((x) => x.kind === "payout_caught_long")) return `${m.length === 1 ? "A payout is" : `${m.length} payouts are`} still caught in a closed channel, longer than Fiber takes to settle one.`;
  return `${m.length} mismatch(es) between the database and the hub`;
}

export async function reconcile(db: Db, hub: HubFiber, payouts: PayoutService, opts: { sampleSize?: number } = {}): Promise<ReconcileReport> {
  const mismatches: ReconcileReport["mismatches"] = [];
  const recentPaid = await db
    .selectFrom("payout")
    .select(["id", "payment_hash", "status"])
    .where("status", "=", "paid")
    // Paid in full by a wallet deposit (on chain): there is no Fiber payment to check.
    .where((eb) => eb("deposit_shannons", "<", eb.ref("amount_shannons")))
    .orderBy("paid_at", "desc")
    .limit(opts.sampleSize ?? 200)
    .execute();
  for (const p of recentPaid) {
    const state = p.payment_hash ? await hub.getPayment(p.payment_hash) : null;
    if (state?.status !== "Success") mismatches.push({ kind: "paid_not_success", ref: p.id, detail: `hub reports ${state?.status ?? "no payment"}` });
  }
  const sending = await db.selectFrom("payout").select(["id", "payment_hash"]).where("status", "=", "sending").execute();
  let repair = false;
  for (const p of sending) {
    const state = p.payment_hash ? await hub.getPayment(p.payment_hash) : null;
    if (state && (state.status === "Success" || state.status === "Failed")) repair = true;
  }
  if (repair) {
    await db.updateTable("payout").set({ next_attempt_at: new Date() }).where("status", "=", "sending").execute();
    payouts.kick();
  }
  // A send whose outcome was never recorded, or that was given up as lost: if it succeeded on a hash the payout no longer
  // carries, the hub paid something the database does not account for.
  const unresolved = await db
    .selectFrom("payout_attempt")
    .innerJoin("payout", "payout.id", "payout_attempt.payout_id")
    .select(["payout_attempt.id as attemptId", "payout_attempt.payment_hash as hash", "payout.id as payoutId", "payout.payment_hash as current", "payout.status as status", "payout_attempt.outcome as outcome"])
    .where((eb) => eb.or([eb("payout_attempt.outcome", "is", null), eb("payout_attempt.outcome", "in", ["unknown", "lost"])]))
    .where("payout_attempt.started_at", "<", new Date(Date.now() - 60_000))
    .execute();
  for (const u of unresolved) {
    const state = await hub.getPayment(u.hash);
    if (state?.status === "Success" && u.current !== u.hash) {
      mismatches.push({ kind: "unrecorded_success", ref: u.payoutId, detail: `hub paid ${u.hash} which the payout no longer carries` });
    } else if (u.outcome !== "lost" && (state?.status === "Success" || state?.status === "Failed" || state === null)) {
      repair = true;
    }
  }
  if (repair) payouts.kick();
  // Once a wallet has its old balance back, a payout caught in that channel is decided too: paid, or sent again. A wallet
  // that never comes for its balance keeps the channel open for the hub, and the payout with it.
  const caught = await db
    .selectFrom("payout as p")
    .select("p.id")
    .where("p.status", "=", "sending")
    .where((eb) => {
      const closed = eb
        .selectFrom("closed_channel as c")
        .innerJoin("fiber_node as n", "n.id", "c.node_id")
        .innerJoin("payout_attempt as a", (j) => j.onRef("a.payout_id", "=", "p.id").onRef("a.payment_hash", "=", "p.payment_hash"))
        .select("c.channel_id")
        .whereRef("n.pubkey", "=", "p.payee_pubkey")
        .whereRef("c.created_at", ">", "a.started_at");
      return eb.or([
        eb.and([eb.exists(closed.where("c.claimed_at", "<", new Date(Date.now() - 3_600_000))), eb.not(eb.exists(closed.where("c.claimed_at", "is", null)))]),
        eb.exists(closed.where("c.created_at", "<", new Date(Date.now() - 86_400_000))),
      ]);
    })
    .execute();
  for (const p of caught) mismatches.push({ kind: "payout_caught_long", ref: p.id, detail: "on its way when the payee's channel closed, and still not decided" });
  const tranches = await db.selectFrom("tranche").select(["id", "payment_hash", "status", "settle_requested_at", "channel_closed_at"]).where("status", "in", ["received", "settling", "settled"]).execute();
  for (const t of tranches) {
    const status = await hub.getInvoiceStatus(t.payment_hash);
    if (t.status === "received" && status !== "Received") mismatches.push({ kind: "tranche_not_received", ref: t.id, detail: `hub invoice ${status ?? "missing"}` });
    if (t.status === "settled" && status !== "Paid") mismatches.push({ kind: "tranche_settle_lost", ref: t.id, detail: `hub invoice ${status ?? "missing"}` });
    const settlingMs = t.status === "settling" && t.settle_requested_at ? Date.now() - t.settle_requested_at.getTime() : 0;
    if (t.channel_closed_at) {
      // The hub collects it on chain: a third of Fiber's delay after the close, then a transaction.
      if (Math.min(settlingMs, Date.now() - t.channel_closed_at.getTime()) > 6 * 3_600_000) mismatches.push({ kind: "tranche_collecting_long", ref: t.id, detail: "the hub has not collected a settled hold of a closed channel for 6 hours" });
    } else if (settlingMs > 30 * 60_000) {
      mismatches.push({ kind: "tranche_settling_long", ref: t.id, detail: "the builder's wallet has not completed a settlement for 30 minutes" });
    }
  }
  const dangerous = mismatches.filter((m) => ["paid_not_success", "tranche_settle_lost", "unrecorded_success"].includes(m.kind));
  await noteMismatches(db, mismatches);
  if (dangerous.length) {
    await db
      .insertInto("system_flag")
      .values({ key: FROZEN_FLAG, value: JSON.stringify(true) })
      .onConflict((oc) => oc.column("key").doUpdateSet({ value: JSON.stringify(true), updated_at: new Date() }))
      .execute();
  }
  return { checkedPayouts: recentPaid.length + sending.length, checkedTranches: tranches.length, mismatches, frozen: dangerous.length > 0 };
}
