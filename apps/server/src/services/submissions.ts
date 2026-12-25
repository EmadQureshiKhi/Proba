/**
 * Submitting a claimed step: evidence checks, the tester's payout invoice, duplicate detection, and the
 * kind-specific rules (bug form, payment proof, simulated attestation, reproduction result, custom proofs).
 *
 * Remote calls (invoice parsing, payment proof verification) happen before the transaction; the transaction
 * re-checks the claim under its row lock, records the submission, and decides it when the step verifies itself.
 */
import { ZodError } from "zod";
import {
  BugForm,
  LATE_REVIEW_S,
  MAX_WRONG_ANSWERS,
  RecordingForm,
  ReproductionForm,
  STEP_RULES,
  attestationEvidenceSha256,
  lengthProblem,
  normalisePaymentProof,
  paymentProofEvidenceSha256,
  reviewModeOf,
  stepPayoutDescription,
  type SubmitClaimBody,
  type SubmittedProof,
} from "@proba/shared";
import type { Ctx } from "../context.js";
import type { Tx } from "../db/index.js";
import type { Account, Campaign, Claim, StepDef, StoredProof, Submission } from "../db/types.js";
import { ApiError, badRequest, conflict } from "../http/errors.js";
import { ATTESTATION_KIND, verifyAttestation } from "./attest.js";
import { campaignBudget } from "./budget.js";
import { ownedClaim, placeLost, reproductionTargets } from "./claims.js";
import { afterCampaignSeconds } from "./clock.js";
import { claimOpen, expireOverdue } from "./late.js";
import { appendLedger } from "./ledger.js";
import { activeNode } from "./nodes.js";
import { InvoiceRejected } from "./payouts.js";
import { noTriesLeft, paymentChecks, paymentDetails, paymentProofOf, paymentRules, readProofs, refuseAnswer, spendCodes, takeTry, stepProof, type HandedIn } from "./proofs.js";
import { testerRef } from "./pseudonym.js";
import { applyReproductionInTx, approveInTx, rejectInTx, type PostCommit } from "./review.js";
import { isSampleMerchant } from "./sample-merchant.js";

/** The payout invoice must stay valid this long after submission, to cover review. */
export const PAYOUT_INVOICE_MIN_REMAINING_S = 3 * 86_400;

function parseForm<T>(schema: { parse: (v: unknown) => T }, form: unknown): T {
  try {
    return schema.parse(form);
  } catch (err) {
    if (err instanceof ZodError) throw badRequest("invalid_form", "Some fields are missing or too long.", err.issues);
    throw err;
  }
}

function isUniqueViolation(err: unknown, constraint: string): boolean {
  const e = err as { code?: string; constraint?: string };
  return e?.code === "23505" && e.constraint === constraint;
}

/** What a tester handed in for one claim, read and checked. */
interface Evidence {
  sha256: string;
  uploadIds: string[];
  /** Every hash that may count only once on all of Proba. */
  onceOnly: string[];
  durationS: number | null;
  form: Record<string, unknown>;
  payment: { invoice: string; preimage: string; paymentHash: string } | null;
  proofs: StoredProof[] | null;
  codes: HandedIn["codes"];
  autoApprove: boolean;
  reproduced: boolean | null;
}

const builtIn = (sha256: string): Evidence => ({ sha256, uploadIds: [], onceOnly: [sha256], durationS: null, form: {}, payment: null, proofs: null, codes: [], autoApprove: false, reproduced: null });

function sameHash(actual: string, claimed: string, what: string): void {
  if (actual !== claimed) throw badRequest("hash_mismatch", `The evidence hash does not match the ${what}.`);
}

/** A built-in step's recording: one file, whose hash is the evidence hash. */
async function readRecording(ctx: Ctx, step: StepDef, claim: Claim, body: SubmitClaimBody): Promise<Evidence> {
  const limits = STEP_RULES[step.kind].recording!;
  if (!body.uploadId) throw badRequest("evidence_required", "Upload the recording first.");
  const up = await ctx.db
    .selectFrom("evidence_upload")
    .selectAll()
    .where("id", "=", body.uploadId)
    .where("claim_id", "=", claim.id)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  if (!up) throw badRequest("upload_not_found", "Upload the recording for this step first.");
  sameHash(up.sha256, body.evidenceSha256, "uploaded recording");
  // What the server measured counts; the browser's own number only where it could not measure.
  const durationS = up.duration_s === null ? (body.durationS ?? null) : Number(up.duration_s);
  const length = { minS: step.min_duration_s ?? limits.minS, maxS: step.max_duration_s ?? limits.maxS };
  const wrong = durationS === null ? "Proba could not read how long this recording is. Upload another one." : lengthProblem(durationS, length);
  if (wrong) throw badRequest("duration_out_of_range", wrong, { ...length, durationS });
  return { ...builtIn(body.evidenceSha256), uploadIds: [up.id], durationS };
}

async function readEvidence(ctx: Ctx, account: Account, step: StepDef, campaign: Campaign, claim: Claim, body: SubmitClaimBody): Promise<Evidence> {
  switch (step.kind) {
    case "bug_report":
      return { ...(await readRecording(ctx, step, claim, body)), form: parseForm(BugForm, body.form) };
    case "reproduction": {
      const form = parseForm(ReproductionForm, body.form);
      return { ...(await readRecording(ctx, step, claim, body)), form, reproduced: form.reproduced };
    }
    case "first_run":
    case "think_aloud":
      return { ...(await readRecording(ctx, step, claim, body)), form: parseForm(RecordingForm, body.form) };
    case "make_payment": {
      if (!ctx.paymentSteps) throw badRequest("payment_steps_unavailable", "Payment steps are not available on this server.");
      if (!body.paymentProof) throw badRequest("payment_proof_required", "Pay the app's invoice first.");
      sameHash(await paymentProofEvidenceSha256(body.paymentProof), body.evidenceSha256, "payment proof");
      const proof = normalisePaymentProof(body.paymentProof);
      const config = paymentProofOf(step) ?? null;
      const rules = paymentRules(campaign, claim, config);
      const v = await ctx.paymentSteps.verifyProof(campaign, claim, proof, rules);
      if (!v.ok) throw badRequest("payment_not_verified", v.reason, { why: v.code });
      const payment = { ...proof, paymentHash: v.paymentHash.toLowerCase() };
      const checks = paymentChecks(claim, v, rules, isSampleMerchant(campaign.app_node_pubkey));
      return {
        ...builtIn(body.evidenceSha256),
        payment,
        proofs: config ? [{ id: config.id, type: "payment", label: config.label, payment: paymentDetails(payment, v), checks }] : null,
        autoApprove: step.reviewer === "automatic",
      };
    }
    case "daily_open": {
      if (!body.attestation) throw badRequest("attestation_required", "Open the app to get today's attestation first.");
      const p = verifyAttestation(body.attestation);
      if (!p || p.tester !== account.id || p.campaign !== campaign.id || p.claim !== claim.id || `d${p.day}` !== claim.occurrence_key) {
        throw badRequest("attestation_invalid", "This attestation is not valid for this step.");
      }
      sameHash(await attestationEvidenceSha256(body.attestation), body.evidenceSha256, "attestation");
      return { ...builtIn(body.evidenceSha256), form: { integrity: ATTESTATION_KIND, simulated: true, day: p.day, nonce: p.nonce }, autoApprove: true };
    }
    case "custom": {
      const evidence = await readCustom(ctx, step, campaign, claim, body.proofs ?? []);
      sameHash(evidence.sha256, body.evidenceSha256, "proofs");
      // A tester can write notes for the reviewer beside the proofs.
      return { ...evidence, form: parseForm(RecordingForm, body.form) };
    }
  }
}

async function readCustom(ctx: Ctx, step: StepDef, campaign: Campaign, claim: Claim, proofs: SubmittedProof[]): Promise<Evidence> {
  const h = await readProofs(ctx, step, campaign, claim, proofs);
  return {
    ...builtIn(h.evidenceSha256),
    uploadIds: h.uploadIds,
    onceOnly: [h.evidenceSha256, ...h.fileHashes],
    durationS: h.durationS,
    payment: h.payment,
    proofs: h.stored,
    codes: h.codes,
    autoApprove: step.reviewer === "automatic",
  };
}

interface PayoutInvoice {
  invoice: string;
  paymentHash: string;
  expiresAt: Date | null;
}

/** Thrown inside the submission transaction when a single-use code turns out to be spent. */
class CodeSpent extends Error {
  constructor(readonly proofId: string) {
    super("code already used");
  }
}

const CODE_USED = "That code was already used.";

export async function submitClaim(ctx: Ctx, account: Account, claimId: string, body: SubmitClaimBody, now: Date): Promise<Submission> {
  const { claim, step, campaign } = await ownedClaim(ctx.db, account.id, claimId);
  if (claim.status !== "submitted" && claim.wrong_answers >= MAX_WRONG_ANSWERS) throw noTriesLeft();
  if (claim.status === "submitted" || claim.status === "released") throw conflict("claim_not_active", "This step was already submitted or released.");
  const open = claimOpen(claim, step, now);
  if (!open) throw conflict("claim_expired", "Your time for this step ran out. Start it again.");
  const lateByS = open === "late" ? Math.max(1, Math.floor((now.getTime() - claim.expires_at.getTime()) / 1000)) : null;
  if (campaign.status !== "live" && campaign.status !== "closing") throw conflict("not_live", "This campaign is closed.");

  // The tester's payout invoice, bound to this claim and evidence hash.
  const node = await activeNode(ctx.db, account.id);
  if (!node) throw badRequest("no_node", "Set up your wallet first.");
  const evidence = await readEvidence(ctx, account, step, campaign, claim, body);
  // Late work is never approved by itself: the builder looks at it.
  if (lateByS !== null) evidence.autoApprove = false;
  let payoutInvoice: PayoutInvoice;
  try {
    payoutInvoice = await ctx.payouts.validateInvoice(body.payoutInvoice, {
      amount: step.tester_payout_shannons,
      description: stepPayoutDescription(campaign.id, claim.id, evidence.sha256),
      payeePubkey: node.pubkey,
      minRemainingS: PAYOUT_INVOICE_MIN_REMAINING_S,
    });
  } catch (err) {
    if (err instanceof InvoiceRejected) throw badRequest(err.code, err.message);
    throw err;
  }
  const reused = await ctx.db.selectFrom("submission").select("id").where("payout_payment_hash", "=", payoutInvoice.paymentHash).executeTakeFirst();
  if (reused) throw badRequest("hash_reused", "This invoice's payment hash was already used.");
  try {
    return await recordSubmission(ctx, { account, claim, step, campaign, evidence, payoutInvoice, payeePubkey: node.pubkey, lateByS }, now);
  } catch (err) {
    if (err instanceof CodeSpent) {
      await takeTry(ctx.db, claim.id);
      await refuseAnswer(ctx.db, claim.id, stepProof(step, err.proofId)!, CODE_USED);
    }
    throw err;
  }
}

/**
 * Hand in a step the app confirmed, for a tester who has nothing to add and may not be there: the payout waits for an
 * invoice from their wallet. False when there is nothing to do, or nobody to pay yet.
 */
export async function submitConfirmed(ctx: Ctx, claim: Claim, step: StepDef, now: Date): Promise<boolean> {
  const { tester_id } = await ctx.db.selectFrom("enrollment").select("tester_id").where("id", "=", claim.enrollment_id).executeTakeFirstOrThrow();
  const campaign = await ctx.db.selectFrom("campaign").selectAll().where("id", "=", step.campaign_id).executeTakeFirstOrThrow();
  if (campaign.status !== "live" && campaign.status !== "closing") return false;
  const node = await activeNode(ctx.db, tester_id);
  if (!node) return false;
  const evidence = await readCustom(ctx, step, campaign, claim, step.proofs!.map((p) => ({ id: p.id })));
  try {
    await recordSubmission(ctx, { account: { id: tester_id }, claim, step, campaign, evidence, payoutInvoice: null, payeePubkey: node.pubkey, lateByS: null }, now);
    return true;
  } catch (err) {
    // Handed in or run out while this was being prepared.
    if (err instanceof ApiError && (err.code === "claim_not_active" || err.code === "claim_expired")) return false;
    throw err;
  }
}

interface Handover {
  account: Pick<Account, "id">;
  claim: Claim;
  step: StepDef;
  campaign: Campaign;
  evidence: Evidence;
  payoutInvoice: PayoutInvoice | null;
  payeePubkey: string;
  /** Seconds after the time ran out; null for work in time. */
  lateByS: number | null;
}

/**
 * A claim that ran out gave its money back to the campaign. Late work takes it again, if it is still there. Locks the
 * campaign row like a claim does, so two of them cannot take the same money and the closer cannot finish in between; a
 * decision, whose ledger row refers to the campaign, goes on meanwhile.
 */
async function reserveAgain(tx: Tx, h: Handover, now: Date): Promise<void> {
  const c = await tx.selectFrom("campaign").select(["status", "finalizing_at"]).where("id", "=", h.campaign.id).forNoKeyUpdate().executeTakeFirstOrThrow();
  if ((c.status !== "live" && c.status !== "closing") || c.finalizing_at) throw conflict("not_live", "This campaign is closed.");
  if (h.step.kind === "reproduction" && !(await reproductionTargets(tx, h.campaign.id, h.step.id, h.account.id, now)).some((t) => t.id === h.claim.occurrence_key)) {
    throw conflict("no_target", "This bug is no longer open for reproduction.");
  }
  // This claim's own reservation too: until it is let go, it would stand in its own way.
  await expireOverdue(tx, h.campaign.id, now);
  // Somebody else has the place by now, and the money for it.
  const place = await tx.selectFrom("enrollment").select("status").where("id", "=", h.claim.enrollment_id).executeTakeFirstOrThrow();
  if (place.status === "released") throw placeLost();
  const { available } = await campaignBudget(tx, h.campaign.id);
  if (available < h.step.tester_payout_shannons) throw conflict("budget_exhausted", "The money for this step went to another tester after your time ran out.");
}

/** Record a checked submission, spend what may count only once, and decide it when the step verifies itself. */
async function recordSubmission(ctx: Ctx, h: Handover, now: Date): Promise<Submission> {
  const { account, claim, step, campaign, evidence, payoutInvoice, lateByS } = h;
  const reviewS = step.timeout_s ?? (lateByS !== null ? LATE_REVIEW_S : null);
  let result: { submission: Submission; post: PostCommit[] };
  try {
    result = await ctx.db.transaction().execute(async (tx) => {
      // The campaign row first, as everywhere: the new rows below refer to it, so they would lock it last otherwise.
      if (lateByS !== null) await reserveAgain(tx, h, now);
      else await tx.selectFrom("campaign").select("id").where("id", "=", campaign.id).forKeyShare().execute();
      const locked = await tx.selectFrom("claim").selectAll().where("id", "=", claim.id).forUpdate().executeTakeFirstOrThrow();
      if (locked.status === "submitted" || locked.status === "released") throw conflict("claim_not_active", "This step was already submitted or released.");
      // Started again in the meantime: the files and the code of the first try no longer count.
      if (claimOpen(locked, step, now) !== (lateByS === null ? "in_time" : "late")) throw conflict("claim_expired", lateByS === null ? "Your time for this step ran out. Start it again." : "You started this step again, so hand in that try.");
      if (locked.wrong_answers >= MAX_WRONG_ANSWERS) throw noTriesLeft();
      // Lock the reproduced bug before any ledger append: decisions on that bug lock its row and then the
      // campaign ledger, so taking them in the other order here could deadlock.
      if (evidence.reproduced !== null) await tx.selectFrom("submission").select("id").where("id", "=", claim.occurrence_key).forUpdate().execute();
      const inserted = await tx
        .insertInto("submission")
        .values({
          claim_id: claim.id,
          campaign_id: campaign.id,
          tester_id: account.id,
          step_def_id: step.id,
          evidence_sha256: evidence.sha256,
          evidence_upload_id: evidence.uploadIds[0] ?? null,
          duration_s: evidence.durationS,
          form: JSON.stringify(evidence.form),
          payment_proof: evidence.payment ? JSON.stringify(evidence.payment) : null,
          proofs: evidence.proofs ? JSON.stringify(evidence.proofs) : null,
          status: "pending_review",
          review_due_at: reviewS !== null && !evidence.autoApprove ? afterCampaignSeconds(now, campaign.clock_speed, reviewS) : null,
          late_by_s: lateByS,
          payout_invoice: payoutInvoice?.invoice ?? null,
          payout_payment_hash: payoutInvoice?.paymentHash ?? null,
          payout_invoice_expires_at: payoutInvoice?.expiresAt ?? null,
          payout_amount_shannons: step.tester_payout_shannons,
          payout_payee_pubkey: h.payeePubkey,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      if (evidence.uploadIds.length) {
        const mine = await tx.updateTable("evidence_upload").set({ submission_id: inserted.id }).where("id", "in", evidence.uploadIds).where("deleted_at", "is", null).returning("id").execute();
        if (mine.length !== evidence.uploadIds.length) throw badRequest("upload_not_found", "Upload the files for this step again.");
      }
      await tx.updateTable("claim").set({ status: "submitted" }).where("id", "=", claim.id).execute();
      await appendLedger(tx, {
        campaignId: campaign.id,
        type: "submission.created",
        refId: inserted.id,
        data: {
          stepKind: step.kind,
          occurrenceKey: claim.occurrence_key,
          evidenceSha256: evidence.sha256,
          durationS: evidence.durationS,
          payoutPaymentHash: payoutInvoice?.paymentHash ?? null,
          tester: testerRef(campaign.id, account.id),
          ...(step.kind === "daily_open" ? { attestation: ATTESTATION_KIND, simulated: true } : {}),
          // The kinds of proof only: what a tester wrote stays between them and the builder.
          ...(evidence.proofs ? { proofs: evidence.proofs.map((p) => p.type) } : {}),
          ...(lateByS !== null ? { lateByS } : {}),
        },
      });
      const spent = await spendCodes(tx, step, inserted.id, evidence.codes);
      if (spent.length) {
        if (reviewModeOf(step.reviewer) !== "builder") throw new CodeSpent(spent[0]!);
        const noted = evidence.proofs!.map((p) => (spent.includes(p.id) ? { ...p, checks: [{ ok: false, note: CODE_USED }] } : p));
        await tx.updateTable("submission").set({ proofs: JSON.stringify(noted) }).where("id", "=", inserted.id).execute();
      }
      let fresh = true;
      // In one order, so two submissions that share files cannot wait on each other.
      for (const sha256 of [...evidence.onceOnly].sort()) {
        const seen = await tx
          .insertInto("evidence_hash_seen")
          .values({ sha256, first_submission_id: inserted.id })
          .onConflict((oc) => oc.column("sha256").doNothing())
          .returning("sha256")
          .executeTakeFirst();
        if (!seen) fresh = false;
      }
      // A payment is one piece of evidence however its proof is encoded: the first submission to record its hash
      // owns it. Always after evidence_hash_seen, so concurrent submissions take the two keys in one order.
      if (fresh && evidence.payment) {
        const seen = await tx
          .insertInto("payment_proof_seen")
          .values({ payment_hash: evidence.payment.paymentHash, submission_id: inserted.id })
          .onConflict((oc) => oc.column("payment_hash").doNothing())
          .returning("payment_hash")
          .executeTakeFirst();
        if (!seen) fresh = false;
      }
      if (!fresh) {
        // Seen before anywhere on Proba: recorded, rejected, shown on the report, never paid.
        const d = await rejectInTx(ctx, tx, inserted.id, "duplicate_evidence", null, "automatic", now);
        return { submission: d.submission, post: d.post };
      }
      const post: PostCommit[] = [
        () => ctx.bus.publish({ type: "submission.created", campaignId: campaign.id, submissionId: inserted.id, testerId: account.id, status: "pending_review" }),
      ];
      let submission = inserted;
      if (evidence.autoApprove) {
        const d = await approveInTx(ctx, tx, inserted.id, "automatic", now);
        submission = d.submission;
        post.push(...d.post);
      }
      if (evidence.reproduced !== null) {
        const d = await applyReproductionInTx(ctx, tx, claim.occurrence_key, evidence.reproduced, now);
        if (d) post.push(...d.post);
      }
      return { submission, post };
    });
  } catch (err) {
    if (isUniqueViolation(err, "submission_payout_payment_hash_key")) throw badRequest("hash_reused", "This invoice's payment hash was already used.");
    if (isUniqueViolation(err, "submission_claim_id_key")) throw conflict("claim_not_active", "This step was already submitted.");
    throw err;
  }
  for (const p of result.post) p();
  return result.submission;
}
