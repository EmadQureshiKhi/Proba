/**
 * Decisions on submissions. Every path that approves (builder, automatic, review timeout, operator,
 * reproduction, appeal expiry) goes through approveInTx, and every decision locks the submission row and
 * checks its status first, so a submission is decided once and paid once.
 *
 * Lock order everywhere: campaign, enrollment, submission, appeal; appendLedger's advisory lock last.
 * Budget needs no bookkeeping here: reservations are derived from claim and submission statuses.
 */
import { sql } from "kysely";
import {
  APPEAL_WINDOW_S,
  TEMPLATES,
  dailyBonusEvidenceSha256,
  payoutDescription,
  stepPayoutDescription,
  usdToShannons,
  type RejectReason,
} from "@proba/shared";
import type { Ctx } from "../context.js";
import type { Tx } from "../db/index.js";
import type { Appeal, Campaign, Claim, DecidedBy, StepDef, Submission } from "../db/types.js";
import { conflict, notFound } from "../http/errors.js";
import { afterCampaignSeconds, appealEnd } from "./clock.js";
import { expireOverdue } from "./late.js";
import { appendLedger } from "./ledger.js";
import { reservationFor, spareBudget } from "./play.js";
import { isDaily } from "./proofs.js";
import { testerRef } from "./pseudonym.js";

export type PostCommit = () => void;

export interface Decision {
  submission: Submission;
  changed: boolean;
  post: PostCommit[];
}

/** A stored payout invoice is reused at approval only with more than this left. */
const MIN_INVOICE_LEFT_AT_APPROVAL_MS = 3_600_000;

function decided(ctx: Ctx, s: Submission, status: string): PostCommit {
  return () => ctx.bus.publish({ type: "submission.decided", campaignId: s.campaign_id, submissionId: s.id, testerId: s.tester_id, status });
}

async function lockSubmission(tx: Tx, id: string): Promise<Submission> {
  const s = await tx.selectFrom("submission").selectAll().where("id", "=", id).forUpdate().executeTakeFirst();
  if (!s) throw notFound("Submission not found");
  return s;
}

async function context(tx: Tx, s: Submission): Promise<{ claim: Claim; step: StepDef; campaign: Campaign }> {
  const [claim, step, campaign] = await Promise.all([
    tx.selectFrom("claim").selectAll().where("id", "=", s.claim_id).executeTakeFirstOrThrow(),
    tx.selectFrom("step_def").selectAll().where("id", "=", s.step_def_id).executeTakeFirstOrThrow(),
    tx.selectFrom("campaign").selectAll().where("id", "=", s.campaign_id).executeTakeFirstOrThrow(),
  ]);
  return { claim, step, campaign };
}

export interface ApproveOptions {
  /** How the open appeal on an appealed submission resolves. */
  appealStatus?: "overturned" | "expired_for_tester";
  /** Approve only if this still holds under the row lock (timeouts re-check their due time). */
  onlyIf?: (s: Submission) => boolean;
}

const APPEAL_DECIDERS: DecidedBy[] = ["operator", "reproduction", "timeout"];

/**
 * Approve a submission inside the caller's transaction: mark it approved, create its payout (reusing the
 * tester's stored invoice when still valid), write the ledger, and queue the Play completion bonus when due.
 * Approving an approved submission is a no-op. Run the returned `post` hooks after commit.
 */
export async function approveInTx(ctx: Ctx, tx: Tx, submissionId: string, by: DecidedBy, now: Date, opts: ApproveOptions = {}): Promise<Decision> {
  const s = await lockSubmission(tx, submissionId);
  if (s.status === "approved") return { submission: s, changed: false, post: [] };
  if (opts.onlyIf && !opts.onlyIf(s)) return { submission: s, changed: false, post: [] };
  if (s.status === "rejected") throw conflict("already_decided", "This submission was already rejected.");
  const fromAppeal = s.status === "appealed";
  if (fromAppeal && !APPEAL_DECIDERS.includes(by)) throw conflict("under_appeal", "This submission is under appeal and is decided there.");

  const { claim, step, campaign } = await context(tx, s);
  const updated = await tx
    .updateTable("submission")
    .set({ status: "approved", decided_by: by, decided_at: now, reason_code: null, review_due_at: null, appeal_until: null })
    .where("id", "=", s.id)
    .returningAll()
    .executeTakeFirstOrThrow();
  let appealStatus: string | null = null;
  if (fromAppeal) {
    appealStatus = opts.appealStatus ?? "overturned";
    await tx
      .updateTable("appeal")
      .set({ status: opts.appealStatus ?? "overturned", resolved_at: now })
      .where("submission_id", "=", s.id)
      .where("status", "=", "open")
      .execute();
  }

  const node = await tx.selectFrom("fiber_node").select("pubkey").where("account_id", "=", s.tester_id).where("retired_at", "is", null).executeTakeFirst();
  const payeePubkey = node?.pubkey ?? s.payout_payee_pubkey;
  if (!payeePubkey) throw conflict("no_node", "The tester has no wallet to pay.");
  const invoiceUsable =
    s.payout_invoice !== null &&
    s.payout_payment_hash !== null &&
    node?.pubkey === s.payout_payee_pubkey &&
    (s.payout_invoice_expires_at === null || s.payout_invoice_expires_at.getTime() - now.getTime() > MIN_INVOICE_LEFT_AT_APPROVAL_MS);
  const payout = await ctx.payouts.createPayout(tx, {
    campaignId: s.campaign_id,
    submissionId: s.id,
    kind: "base",
    payeeAccountId: s.tester_id,
    payeePubkey,
    amount: s.payout_amount_shannons ?? step.tester_payout_shannons,
    description: stepPayoutDescription(s.campaign_id, s.claim_id, s.evidence_sha256),
    invoice: invoiceUsable ? { invoice: s.payout_invoice!, paymentHash: s.payout_payment_hash!, expiresAt: s.payout_invoice_expires_at } : null,
  });
  await appendLedger(tx, {
    campaignId: s.campaign_id,
    type: "submission.approved",
    refId: s.id,
    data: { decidedBy: by, stepKind: step.kind, occurrenceKey: claim.occurrence_key, evidenceSha256: s.evidence_sha256, tester: testerRef(s.campaign_id, s.tester_id), payoutId: payout.id, appeal: appealStatus },
  });
  await maybeCompletionBonus(ctx, tx, updated, step, campaign, claim, payeePubkey);
  return {
    submission: updated,
    changed: true,
    post: [() => ctx.payouts.kick(), decided(ctx, updated, "approved")],
  };
}

/**
 * Play pass: once a tester has as many approved daily opens as the step allows (14), queue the
 * completion bonus. Keyed to the completing submission, so the (submission, kind) index makes it unique.
 */
async function maybeCompletionBonus(ctx: Ctx, tx: Tx, s: Submission, step: StepDef, campaign: Campaign, claim: Claim, payeePubkey: string): Promise<void> {
  const bonusUsd = TEMPLATES[campaign.template].completionBonusUsd;
  if (!isDaily(step) || !bonusUsd) return;
  await sql`SELECT pg_advisory_xact_lock(hashtext(${`bonus:${claim.enrollment_id}`}))`.execute(tx);
  const days = await tx
    .selectFrom("submission")
    .innerJoin("claim", "claim.id", "submission.claim_id")
    .select(["submission.evidence_sha256", "claim.occurrence_key"])
    .where("claim.enrollment_id", "=", claim.enrollment_id)
    .where("submission.step_def_id", "=", step.id)
    .where("submission.status", "=", "approved")
    .execute();
  if (days.length < step.max_per_tester) return;
  const existing = await tx
    .selectFrom("payout")
    .select("id")
    .where("campaign_id", "=", campaign.id)
    .where("payee_account_id", "=", s.tester_id)
    .where("kind", "=", "bonus")
    .executeTakeFirst();
  if (existing) return;
  const amount = usdToShannons(bonusUsd, Number(campaign.ckb_usd_rate));
  if (amount <= 0n) return;
  const hashes = days
    .map((d) => ({ day: Number(d.occurrence_key.replace(/^d/, "")), hash: d.evidence_sha256 }))
    .sort((a, b) => a.day - b.day)
    .slice(0, step.max_per_tester)
    .map((d) => d.hash);
  const evidenceSha256 = await dailyBonusEvidenceSha256(hashes);
  await ctx.payouts.createPayout(tx, {
    campaignId: campaign.id,
    submissionId: s.id,
    kind: "bonus",
    payeeAccountId: s.tester_id,
    payeePubkey,
    amount,
    description: payoutDescription({ kind: "bonus", campaignId: campaign.id, refId: claim.enrollment_id, evidenceSha256 }),
    invoice: null,
  });
}

export async function rejectInTx(ctx: Ctx, tx: Tx, submissionId: string, reason: RejectReason, note: string | null, by: DecidedBy, now: Date): Promise<Decision> {
  const s = await lockSubmission(tx, submissionId);
  if (s.status === "rejected") {
    if (s.reason_code === reason) return { submission: s, changed: false, post: [] };
    throw conflict("already_decided", "This submission was already rejected.");
  }
  if (s.status === "approved") throw conflict("already_decided", "This submission was already approved.");
  if (s.status === "appealed") throw conflict("under_appeal", "This submission is under appeal and is decided there.");
  const { step, campaign } = await context(tx, s);
  const appealable = by !== "automatic" && appealRoute(disputeRuleOf(step.dispute_rule, s.late_by_s)) !== null;
  const updated = await tx
    .updateTable("submission")
    .set({ status: "rejected", reason_code: reason, decision_note: note, decided_by: by, decided_at: now, review_due_at: null, appeal_until: appealable ? appealEnd(now, campaign.clock_speed) : null })
    .where("id", "=", s.id)
    .returningAll()
    .executeTakeFirstOrThrow();
  await appendLedger(tx, {
    campaignId: s.campaign_id,
    type: "submission.rejected",
    refId: s.id,
    data: { decidedBy: by, reason, evidenceSha256: s.evidence_sha256, tester: testerRef(s.campaign_id, s.tester_id) },
  });
  return { submission: updated, changed: true, post: [decided(ctx, updated, "rejected")] };
}

async function upholdInTx(ctx: Ctx, tx: Tx, s: Submission, by: DecidedBy, now: Date): Promise<Decision> {
  const updated = await tx.updateTable("submission").set({ status: "rejected", decided_at: now }).where("id", "=", s.id).returningAll().executeTakeFirstOrThrow();
  await tx.updateTable("appeal").set({ status: "upheld", resolved_at: now }).where("submission_id", "=", s.id).where("status", "=", "open").execute();
  await appendLedger(tx, { campaignId: s.campaign_id, type: "appeal.upheld", refId: s.id, data: { decidedBy: by, reason: s.reason_code } });
  return { submission: updated, changed: true, post: [decided(ctx, updated, "rejected")] };
}

async function run(ctx: Ctx, f: (tx: Tx) => Promise<Decision>): Promise<Decision> {
  const d = await ctx.db.transaction().execute(f);
  for (const p of d.post) p();
  return d;
}

export function approveSubmission(ctx: Ctx, submissionId: string, by: DecidedBy, now: Date, opts: ApproveOptions = {}): Promise<Decision> {
  return run(ctx, (tx) => approveInTx(ctx, tx, submissionId, by, now, opts));
}

export function rejectSubmission(ctx: Ctx, submissionId: string, reason: RejectReason, note: string | null, by: DecidedBy, now: Date): Promise<Decision> {
  return run(ctx, (tx) => rejectInTx(ctx, tx, submissionId, reason, note, by, now));
}

// ---------- Appeals ----------

export function appealRoute(disputeRule: string): "reproduction" | "operator" | null {
  if (disputeRule === "one_appeal_reproduction") return "reproduction";
  if (disputeRule === "one_appeal_operator") return "operator";
  return null;
}

/** Late work is always a person's decision, so it always has an appeal. */
export function disputeRuleOf(rule: string, lateByS: number | null): string {
  return lateByS !== null && !appealRoute(rule) ? "one_appeal_operator" : rule;
}

/**
 * A tester appeals a rejected submission, once, where the step's dispute rule allows it. For a day its money is set aside
 * for that; later it needs money the campaign has free, so a won appeal can always be paid.
 */
export async function openAppeal(ctx: Ctx, testerId: string, submissionId: string, note: string, now: Date): Promise<{ submission: Submission; appeal: Appeal }> {
  const pre = await ctx.db.selectFrom("submission").selectAll().where("id", "=", submissionId).executeTakeFirst();
  if (!pre || pre.tester_id !== testerId) throw notFound("Submission not found");
  const step = await ctx.db.selectFrom("step_def").selectAll().where("id", "=", pre.step_def_id).executeTakeFirstOrThrow();
  const route = appealRoute(disputeRuleOf(step.dispute_rule, pre.late_by_s));
  if (!route) throw conflict("appeal_not_allowed", "This step has no appeal.");
  // Automatic rejections (evidence seen before) are objective; a builder's decision always gets the step's appeal,
  // whatever reason the builder picked.
  if (pre.status === "rejected" && pre.decided_by === "automatic") throw conflict("appeal_not_allowed", "Duplicate evidence cannot be appealed.");
  const res = await ctx.db.transaction().execute(async (tx) => {
    // The campaign lock orders this against the closer: no appeal opens once it commits to finalize. Rows that
    // only refer to the campaign, like a decision's ledger row, do not wait for it.
    const c = await tx.selectFrom("campaign").selectAll().where("id", "=", pre.campaign_id).forNoKeyUpdate().executeTakeFirstOrThrow();
    if (c.status === "closed" || c.finalizing_at) throw conflict("campaign_closed", "This campaign is closed.");
    await expireOverdue(tx, c.id, now);
    const s = await lockSubmission(tx, submissionId);
    const existing = await tx.selectFrom("appeal").select("id").where("submission_id", "=", s.id).executeTakeFirst();
    if (existing) throw conflict("already_appealed", "You already appealed this step.");
    if (s.status !== "rejected") throw conflict("not_rejected", "Only a rejected step can be appealed.");
    // The operator decides an operator-route appeal on the recording (a reproduction needs only the bug report).
    // Checked under the submission lock, so a deletion cannot slip in.
    if (route === "operator") {
      const gone = await tx.selectFrom("evidence_upload").select("id").where("submission_id", "=", s.id).where("deleted_at", "is not", null).executeTakeFirst();
      if (gone) throw conflict("evidence_deleted", "The recording for this step was deleted, so the decision can no longer be appealed.");
    }
    if (!s.appeal_until) {
      // Won, it can also complete a tester's days.
      const claim = await tx.selectFrom("claim").select(["id", "enrollment_id"]).where("id", "=", s.claim_id).executeTakeFirstOrThrow();
      await tx.updateTable("claim").set({ reserved_shannons: await reservationFor(tx, step, c, claim.enrollment_id) }).where("id", "=", claim.id).execute();
    }
    const dueAt = afterCampaignSeconds(now, c.clock_speed, APPEAL_WINDOW_S);
    const appeal = await tx.insertInto("appeal").values({ submission_id: s.id, note, route, due_at: dueAt }).returningAll().executeTakeFirstOrThrow();
    const updated = await tx.updateTable("submission").set({ status: "appealed", appeal_until: null }).where("id", "=", s.id).returningAll().executeTakeFirstOrThrow();
    // Looked at as if it were won: everything it can lead to has to be free.
    if (!s.appeal_until && (await spareBudget(tx, c, now)) < 0n) {
      throw conflict("budget_exhausted", "The time to appeal is over, and the money for this step went on to other testers.");
    }
    await appendLedger(tx, { campaignId: s.campaign_id, type: "appeal.opened", refId: s.id, data: { route, dueAt: dueAt.toISOString(), reason: s.reason_code } });
    return { submission: updated, appeal };
  });
  decided(ctx, res.submission, "appealed")();
  return res;
}

/**
 * Operator decision on an operator-route appeal, with an optional note the tester sees. Repeating the same
 * decision is a no-op.
 */
export async function decideOperatorAppeal(ctx: Ctx, appealId: string, decision: "uphold" | "overturn", now: Date, note?: string): Promise<Decision> {
  const pre = await ctx.db.selectFrom("appeal").selectAll().where("id", "=", appealId).executeTakeFirst();
  if (!pre) throw notFound("Appeal not found");
  if (pre.route !== "operator") throw conflict("wrong_route", "This appeal is decided by a second tester's reproduction.");
  return run(ctx, async (tx) => {
    const s = await lockSubmission(tx, pre.submission_id);
    const a = await tx.selectFrom("appeal").selectAll().where("id", "=", appealId).forUpdate().executeTakeFirstOrThrow();
    if (a.status !== "open") {
      const same = (decision === "uphold" && a.status === "upheld") || (decision === "overturn" && a.status === "overturned");
      if (same) return { submission: s, changed: false, post: [] };
      throw conflict("already_decided", "This appeal was already decided.");
    }
    if (note) await tx.updateTable("appeal").set({ decision_note: note }).where("id", "=", a.id).execute();
    if (decision === "overturn") return approveInTx(ctx, tx, s.id, "operator", now, { appealStatus: "overturned" });
    return upholdInTx(ctx, tx, s, "operator", now);
  });
}

/**
 * A reproduction of `bugSubmissionId` was submitted. If the bug is under a reproduction appeal, the result
 * decides it: reproduced approves the bug, not reproduced upholds the rejection. Otherwise it is advisory.
 */
export async function applyReproductionInTx(ctx: Ctx, tx: Tx, bugSubmissionId: string, reproduced: boolean, now: Date): Promise<Decision | null> {
  const bug = await lockSubmission(tx, bugSubmissionId);
  if (bug.status !== "appealed") return null;
  const appeal = await tx
    .selectFrom("appeal")
    .selectAll()
    .where("submission_id", "=", bug.id)
    .where("status", "=", "open")
    .where("route", "=", "reproduction")
    .forUpdate()
    .executeTakeFirst();
  if (!appeal) return null;
  if (reproduced) return approveInTx(ctx, tx, bug.id, "reproduction", now, { appealStatus: "overturned" });
  return upholdInTx(ctx, tx, bug, "reproduction", now);
}

/** An undecided appeal past its due time resolves for the tester. */
export async function expireAppeal(ctx: Ctx, appealId: string, now: Date): Promise<Decision | null> {
  const pre = await ctx.db.selectFrom("appeal").select(["submission_id"]).where("id", "=", appealId).executeTakeFirst();
  if (!pre) return null;
  return run(ctx, async (tx) => {
    const s = await lockSubmission(tx, pre.submission_id);
    const a = await tx.selectFrom("appeal").selectAll().where("id", "=", appealId).forUpdate().executeTakeFirstOrThrow();
    if (a.status !== "open" || a.due_at.getTime() > now.getTime() || s.status !== "appealed") return { submission: s, changed: false, post: [] };
    return approveInTx(ctx, tx, s.id, "timeout", now, { appealStatus: "expired_for_tester" });
  });
}
