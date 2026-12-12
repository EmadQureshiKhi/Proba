/**
 * Submitting a claimed step: evidence checks, the tester's payout invoice, duplicate detection, and the
 * kind-specific rules (bug form, payment proof, simulated attestation, reproduction result).
 *
 * Remote calls (invoice parsing, payment proof verification) happen before the transaction; the transaction
 * re-checks the claim under its row lock, records the submission, and decides it when the step verifies itself.
 */
import { ZodError } from "zod";
import {
  BugForm,
  RecordingForm,
  ReproductionForm,
  STEP_RULES,
  attestationEvidenceSha256,
  normalisePaymentProof,
  paymentProofEvidenceSha256,
  stepPayoutDescription,
  type SubmitClaimBody,
} from "@proba/shared";
import type { Ctx } from "../context.js";
import type { Account, Submission } from "../db/types.js";
import { badRequest, conflict } from "../http/errors.js";
import { ATTESTATION_KIND, verifyAttestation } from "./attest.js";
import { ownedClaim } from "./claims.js";
import { afterCampaignSeconds } from "./clock.js";
import { appendLedger } from "./ledger.js";
import { activeNode } from "./nodes.js";
import { InvoiceRejected } from "./payouts.js";
import { testerRef } from "./pseudonym.js";
import { applyReproductionInTx, approveInTx, rejectInTx, type PostCommit } from "./review.js";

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

export async function submitClaim(ctx: Ctx, account: Account, claimId: string, body: SubmitClaimBody, now: Date): Promise<Submission> {
  const { claim, step, campaign } = await ownedClaim(ctx.db, account.id, claimId);
  if (claim.status !== "active") throw conflict("claim_not_active", "This step was already submitted or released.");
  if (claim.expires_at.getTime() <= now.getTime()) throw conflict("claim_expired", "Your time for this step ran out. Start it again.");
  if (campaign.status !== "live" && campaign.status !== "closing") throw conflict("not_live", "This campaign is closed.");
  const rule = STEP_RULES[step.kind];

  // 1. Evidence.
  let durationS = body.durationS ?? null;
  let uploadId: string | null = null;
  if (rule.recording && !body.uploadId) throw badRequest("evidence_required", "Upload the recording first.");
  if (body.uploadId) {
    const up = await ctx.db
      .selectFrom("evidence_upload")
      .selectAll()
      .where("id", "=", body.uploadId)
      .where("claim_id", "=", claim.id)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    if (!up) throw badRequest("upload_not_found", "Upload the recording for this step first.");
    if (up.sha256 !== body.evidenceSha256) throw badRequest("hash_mismatch", "The evidence hash does not match the uploaded recording.");
    durationS ??= up.duration_s === null ? null : Number(up.duration_s);
    uploadId = up.id;
  }
  if (rule.recording) {
    const min = step.min_duration_s ?? rule.recording.minS;
    const max = step.max_duration_s ?? rule.recording.maxS;
    if (durationS === null || durationS < min || durationS > max) {
      throw badRequest("duration_out_of_range", `The recording must be ${min} to ${max} seconds long.`, { minS: min, maxS: max, durationS });
    }
  }

  // 2. Kind-specific form and proof (local checks only).
  let form: Record<string, unknown> = {};
  let autoApprove = false;
  let reproduced: boolean | null = null;
  switch (step.kind) {
    case "bug_report":
      form = parseForm(BugForm, body.form);
      break;
    case "reproduction": {
      const r = parseForm(ReproductionForm, body.form);
      form = r;
      reproduced = r.reproduced;
      break;
    }
    case "first_run":
    case "think_aloud":
      form = parseForm(RecordingForm, body.form);
      break;
    case "make_payment": {
      if (!ctx.paymentSteps) throw badRequest("payment_steps_unavailable", "Payment steps are not available on this server.");
      if (!body.paymentProof) throw badRequest("payment_proof_required", "Pay the app's invoice first.");
      if ((await paymentProofEvidenceSha256(body.paymentProof)) !== body.evidenceSha256) {
        throw badRequest("hash_mismatch", "The evidence hash does not match the payment proof.");
      }
      autoApprove = true;
      break;
    }
    case "daily_open": {
      if (!body.attestation) throw badRequest("attestation_required", "Open the app to get today's attestation first.");
      const p = verifyAttestation(body.attestation);
      if (!p || p.tester !== account.id || p.campaign !== campaign.id || p.claim !== claim.id || `d${p.day}` !== claim.occurrence_key) {
        throw badRequest("attestation_invalid", "This attestation is not valid for this step.");
      }
      if ((await attestationEvidenceSha256(body.attestation)) !== body.evidenceSha256) {
        throw badRequest("hash_mismatch", "The evidence hash does not match the attestation.");
      }
      form = { integrity: ATTESTATION_KIND, simulated: true, day: p.day, nonce: p.nonce };
      autoApprove = true;
      break;
    }
  }

  // 3. The tester's payout invoice, bound to this claim and evidence hash.
  const node = await activeNode(ctx.db, account.id);
  if (!node) throw badRequest("no_node", "Set up your wallet first.");
  let parsed;
  try {
    parsed = await ctx.payouts.validateInvoice(body.payoutInvoice, {
      amount: step.tester_payout_shannons,
      description: stepPayoutDescription(campaign.id, claim.id, body.evidenceSha256),
      payeePubkey: node.pubkey,
      minRemainingS: PAYOUT_INVOICE_MIN_REMAINING_S,
    });
  } catch (err) {
    if (err instanceof InvoiceRejected) throw badRequest(err.code, err.message);
    throw err;
  }
  const reused = await ctx.db.selectFrom("submission").select("id").where("payout_payment_hash", "=", parsed.paymentHash).executeTakeFirst();
  if (reused) throw badRequest("hash_reused", "This invoice's payment hash was already used.");

  // 4. Payment proof last. Whether the payment was used before is decided in the transaction below.
  let paymentProof: { invoice: string; preimage: string; paymentHash: string } | null = null;
  if (step.kind === "make_payment" && ctx.paymentSteps && body.paymentProof) {
    const proof = normalisePaymentProof(body.paymentProof);
    const v = await ctx.paymentSteps.verifyProof(campaign, claim.id, proof);
    if (!v.ok) throw badRequest("payment_not_verified", "The payment could not be verified.", { reason: v.reason });
    paymentProof = { ...proof, paymentHash: v.paymentHash.toLowerCase() };
  }

  let result: { submission: Submission; post: PostCommit[] };
  try {
    result = await ctx.db.transaction().execute(async (tx) => {
      const locked = await tx.selectFrom("claim").selectAll().where("id", "=", claim.id).forUpdate().executeTakeFirstOrThrow();
      if (locked.status !== "active") throw conflict("claim_not_active", "This step was already submitted or released.");
      if (locked.expires_at.getTime() <= now.getTime()) throw conflict("claim_expired", "Your time for this step ran out. Start it again.");
      // Lock the reproduced bug before any ledger append: decisions on that bug lock its row and then the
      // campaign ledger, so taking them in the other order here could deadlock.
      if (reproduced !== null) await tx.selectFrom("submission").select("id").where("id", "=", claim.occurrence_key).forUpdate().execute();
      const inserted = await tx
        .insertInto("submission")
        .values({
          claim_id: claim.id,
          campaign_id: campaign.id,
          tester_id: account.id,
          step_def_id: step.id,
          evidence_sha256: body.evidenceSha256,
          evidence_upload_id: uploadId,
          duration_s: durationS,
          form: JSON.stringify(form),
          payment_proof: paymentProof ? JSON.stringify(paymentProof) : null,
          status: "pending_review",
          review_due_at: step.timeout_s !== null && !autoApprove ? afterCampaignSeconds(now, campaign.clock_speed, step.timeout_s) : null,
          payout_invoice: parsed.invoice,
          payout_payment_hash: parsed.paymentHash,
          payout_invoice_expires_at: parsed.expiresAt,
          payout_amount_shannons: step.tester_payout_shannons,
          payout_payee_pubkey: node.pubkey,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await tx.updateTable("claim").set({ status: "submitted" }).where("id", "=", claim.id).execute();
      await appendLedger(tx, {
        campaignId: campaign.id,
        type: "submission.created",
        refId: inserted.id,
        data: {
          stepKind: step.kind,
          occurrenceKey: claim.occurrence_key,
          evidenceSha256: body.evidenceSha256,
          durationS,
          payoutPaymentHash: parsed.paymentHash,
          tester: testerRef(campaign.id, account.id),
          ...(step.kind === "daily_open" ? { attestation: ATTESTATION_KIND, simulated: true } : {}),
        },
      });
      const seen = await tx
        .insertInto("evidence_hash_seen")
        .values({ sha256: body.evidenceSha256, first_submission_id: inserted.id })
        .onConflict((oc) => oc.column("sha256").doNothing())
        .returning("sha256")
        .executeTakeFirst();
      // A payment is one piece of evidence however its proof is encoded: the first submission to record its hash
      // owns it. Always after evidence_hash_seen, so concurrent submissions take the two keys in one order.
      const paymentFresh =
        !seen || !paymentProof
          ? true
          : await tx
              .insertInto("payment_proof_seen")
              .values({ payment_hash: paymentProof.paymentHash, submission_id: inserted.id })
              .onConflict((oc) => oc.column("payment_hash").doNothing())
              .returning("payment_hash")
              .executeTakeFirst();
      if (!seen || !paymentFresh) {
        // Seen before anywhere on Proba: recorded, rejected, shown on the report, never paid.
        const d = await rejectInTx(ctx, tx, inserted.id, "duplicate_evidence", null, "automatic", now);
        return { submission: d.submission, post: d.post };
      }
      const post: PostCommit[] = [
        () => ctx.bus.publish({ type: "submission.created", campaignId: campaign.id, submissionId: inserted.id, testerId: account.id, status: "pending_review" }),
      ];
      let submission = inserted;
      if (autoApprove) {
        const d = await approveInTx(ctx, tx, inserted.id, "automatic", now);
        submission = d.submission;
        post.push(...d.post);
      }
      if (reproduced !== null) {
        const d = await applyReproductionInTx(ctx, tx, claim.occurrence_key, reproduced, now);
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
