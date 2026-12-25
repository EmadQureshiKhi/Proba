/**
 * Tester routes: the public campaign card, enrollment, the task feed, claims, attestation, the app invoice
 * for payment steps, submission, the tester's submissions, appeals and deleting their own recordings.
 */
import { paymentProofOf, paymentRules } from "../../services/proofs.js";
import { isSampleMerchant } from "../../services/sample-merchant.js";
import type { FastifyInstance } from "fastify";
import {
  AppealBody,
  CreateClaimBody,
  PaymentCheckBody,
  PlayEmailBody,
  ReportProblemBody,
  SubmitClaimBody,
  attestationEvidenceSha256,
  type AttestationDto,
  type DeleteRecordingDto,
  type EnrollmentDto,
  type PaymentCheckDto,
  type PaymentInvoiceDto,
} from "@proba/shared";
import type { Ctx } from "../../context.js";
import { sessionAccount } from "../../services/auth.js";
import { findCampaign, isPublic, publicCampaignDto } from "../../services/campaigns.js";
import { countryFromHeader, createClaim, enroll, ownedClaim, stopClaim, taskFeed } from "../../services/claims.js";
import { browserOf, rememberBrowser } from "../../services/devices.js";
import { trackRecords } from "../../services/testers.js";
import { finishConfirmed } from "../../services/app-confirm.js";
import { claimOpen } from "../../services/late.js";
import { giveEmail } from "../../services/play.js";
import { reportProblem } from "../../services/running.js";
import { claimConfirmation } from "../../services/confirmations.js";
import { claimDto } from "../../services/dto.js";
import { issueAttestation } from "../../services/attest.js";
import { deleteOwnRecording } from "../../services/evidence.js";
import { preimageMatches } from "../../services/merchant.js";
import { openAppeal } from "../../services/review.js";
import { submitClaim } from "../../services/submissions.js";
import { submissionDetails } from "../../services/submission-view.js";
import { badRequest, conflict, notFound } from "../errors.js";
import { requireAccount } from "../session.js";
import { idParam, stringParam } from "./params.js";

export function testerRoutes(app: FastifyInstance, ctx: Ctx): void {
  const secure = ctx.env.PUBLIC_ORIGIN.startsWith("https://");
  const claimNow = async (id: string) =>
    claimDto(await ctx.db.selectFrom("claim").selectAll().where("id", "=", id).executeTakeFirstOrThrow(), await claimConfirmation(ctx.db, id));

  /** Public campaign card by slug; drafts and unpublished campaigns are visible to their builder only. */
  app.get("/api/c/:slug", async (req) => {
    const viewer = await sessionAccount(ctx.db, req);
    const c = await findCampaign(ctx.db, stringParam(req, "slug", "Campaign not found"));
    if (!c) throw notFound("Campaign not found");
    if (!isPublic(c) && viewer?.id !== c.builder_id && viewer?.role !== "operator") throw notFound("Campaign not found");
    return publicCampaignDto(ctx.db, c, viewer);
  });

  app.post("/api/campaigns/:id/enroll", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req, reply) => {
    const account = await requireAccount(ctx, req, "tester");
    await rememberBrowser(ctx.db, account.id, browserOf(req, reply, secure), new Date());
    const { enrollment, created } = await enroll(ctx, account, idParam(req, "Campaign not found"), {
      ip: req.ip ?? null,
      // The frontend adds x-proba-ip-country (deploy/vercel/middleware.js); the others cover a host that sets them itself.
      country: countryFromHeader(req.headers["x-proba-ip-country"] ?? req.headers["x-vercel-ip-country"] ?? req.headers["cf-ipcountry"]),
    });
    if (created) {
      ctx.bus.publish({ type: "campaign.joined", campaignId: enrollment.campaign_id, accountId: account.id, as: "tester" });
      ctx.bus.publish({ type: "campaign.updated", campaignId: enrollment.campaign_id });
    }
    reply.status(created ? 201 : 200);
    const dto: EnrollmentDto = { id: enrollment.id, campaignId: enrollment.campaign_id, status: enrollment.status, createdAt: enrollment.active_since.toISOString() };
    return dto;
  });

  /** The Google account a tester uses on their phone, for the builder's list of testers in Play Console. */
  app.post("/api/campaigns/:id/play/email", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req, reply) => {
    const account = await requireAccount(ctx, req, "tester");
    await giveEmail(ctx, account, idParam(req, "Campaign not found"), PlayEmailBody.parse(req.body).email, new Date());
    return reply.status(204).send();
  });

  app.get("/api/me/tasks", async (req) => {
    const account = await requireAccount(ctx, req);
    return taskFeed(ctx, account, new Date());
  });

  /** What builders see about this tester's earlier steps. */
  app.get("/api/me/record", async (req) => {
    const account = await requireAccount(ctx, req);
    return (await trackRecords(ctx.db, [account.id])).get(account.id);
  });

  app.post("/api/claims", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req, reply) => {
    const account = await requireAccount(ctx, req, "tester");
    const body = CreateClaimBody.parse(req.body);
    const now = new Date();
    const { claim, created } = await createClaim(ctx, account, body, now);
    // The app may have confirmed it before the tester started, or after their last try ran out.
    if (created) await finishConfirmed(ctx, claim.id, now);
    reply.status(created ? 201 : 200);
    return claimNow(claim.id);
  });

  app.get("/api/claims/:id", async (req) => {
    const account = await requireAccount(ctx, req);
    const { claim } = await ownedClaim(ctx.db, account.id, idParam(req, "Claim not found"));
    return claimNow(claim.id);
  });

  /** Stop a step on purpose, so its money and one of the running steps are free again. */
  app.post("/api/claims/:id/stop", async (req) => {
    const account = await requireAccount(ctx, req, "tester");
    const claim = await stopClaim(ctx, account, idParam(req, "Claim not found"), new Date());
    return claimNow(claim.id);
  });

  /** SIMULATED Play Integrity: a signed attestation for today's daily open. */
  app.post("/api/claims/:id/attest", async (req) => {
    const account = await requireAccount(ctx, req, "tester");
    const now = new Date();
    const { claim, step, campaign } = await ownedClaim(ctx.db, account.id, idParam(req, "Claim not found"));
    if (step.kind !== "daily_open") throw badRequest("not_daily", "Only daily open steps take an attestation.");
    if (ctx.env.PROBA_POLICY === "mainnet") throw conflict("demo_step", "This step runs in demo mode, with testnet money only.");
    if (claim.status !== "active" || claim.expires_at.getTime() <= now.getTime()) throw conflict("claim_not_active", "This claim is no longer open. Start the step again.");
    const day = Number(claim.occurrence_key.replace(/^d/, ""));
    const token = issueAttestation({ tester: account.id, campaign: campaign.id, claim: claim.id, day }, now);
    const dto: AttestationDto = { token, evidenceSha256: await attestationEvidenceSha256(token), day, simulated: true };
    return dto;
  });

  /** The app-under-test invoice a make_payment claim pays from the tester's wallet. */
  app.post("/api/claims/:id/payment-invoice", async (req) => {
    const account = await requireAccount(ctx, req, "tester");
    const now = new Date();
    const { claim, step, campaign } = await ownedClaim(ctx.db, account.id, idParam(req, "Claim not found"));
    if (paymentProofOf(step) === undefined) throw badRequest("not_payment", "Only payment steps have an app invoice.");
    if (!ctx.paymentSteps) throw badRequest("payment_steps_unavailable", "Payment steps are not available on this server.");
    if (claim.status !== "active" || claim.expires_at.getTime() <= now.getTime()) throw conflict("claim_not_active", "This claim is no longer open. Start the step again.");
    const inv = await ctx.paymentSteps.invoiceForClaim(campaign, claim.id);
    const dto: PaymentInvoiceDto = { invoice: inv.invoice, amountShannons: inv.amountShannons.toString(), sampleMerchant: isSampleMerchant(campaign.app_node_pubkey) };
    return dto;
  });

  /** Tells the tester at once whether the invoice (and preimage) they pasted proves this step, and why not. */
  app.post("/api/claims/:id/payment-check", async (req) => {
    const account = await requireAccount(ctx, req, "tester");
    const body = PaymentCheckBody.parse(req.body);
    const now = new Date();
    const { claim, step, campaign } = await ownedClaim(ctx.db, account.id, idParam(req, "Claim not found"));
    const proof = paymentProofOf(step);
    if (proof === undefined) throw badRequest("not_payment", "Only payment steps take a payment.");
    if (!ctx.paymentSteps) throw badRequest("payment_steps_unavailable", "Payment steps are not available on this server.");
    if (!claimOpen(claim, step, now)) throw conflict("claim_not_active", "This claim is no longer open. Start the step again.");
    const inv = await ctx.paymentSteps.checkInvoice(campaign, claim, body.invoice, paymentRules(campaign, claim, proof));
    if (!inv.ok) throw badRequest("payment_not_verified", inv.reason, { why: inv.code });
    const { parsed } = inv;
    if (body.preimage) {
      if (!preimageMatches(parsed, body.preimage)) {
        const shape = /^(0x)?[0-9a-f]{64}$/i.test(body.preimage.trim());
        throw badRequest(
          "payment_not_verified",
          shape ? "The preimage does not match this invoice, so the payment is not proven. Copy both from the same payment." : "A preimage is 64 characters, digits and the letters a to f. Copy it from the app's receipt.",
          { why: "wrong_preimage" },
        );
      }
      const used = await ctx.db.selectFrom("payment_proof_seen").select("submission_id").where("payment_hash", "=", parsed.paymentHash.toLowerCase()).executeTakeFirst();
      if (used) throw badRequest("payment_not_verified", "This payment was already used for a step. Pay a new invoice in the app.", { why: "already_used" });
    }
    const dto: PaymentCheckDto = {
      amountShannons: parsed.amount?.toString() ?? null,
      paymentHash: parsed.paymentHash,
      expiresAt: parsed.expiresAt?.toISOString() ?? null,
      expired: parsed.expiresAt !== null && parsed.expiresAt.getTime() <= now.getTime(),
      paid: Boolean(body.preimage),
    };
    return dto;
  });

  /** "The app isn't working": told to the builder, on the step the tester is doing. */
  app.post("/api/claims/:id/problem", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req, reply) => {
    const account = await requireAccount(ctx, req, "tester");
    await reportProblem(ctx, account, idParam(req, "Claim not found"), ReportProblemBody.parse(req.body), new Date());
    return reply.status(204).send();
  });

  app.post("/api/claims/:id/submit", async (req, reply) => {
    const account = await requireAccount(ctx, req, "tester");
    const body = SubmitClaimBody.parse(req.body);
    const s = await submitClaim(ctx, account, idParam(req, "Claim not found"), body, new Date());
    const [dto] = await submissionDetails(ctx.db, [s.id]);
    reply.status(201);
    return dto;
  });

  app.get("/api/me/submissions", async (req) => {
    const account = await requireAccount(ctx, req);
    const ids = await ctx.db.selectFrom("submission").select("id").where("tester_id", "=", account.id).orderBy("created_at", "desc").limit(500).execute();
    return { submissions: (await submissionDetails(ctx.db, ids.map((r) => r.id))).reverse() };
  });

  app.post("/api/submissions/:id/appeal", async (req, reply) => {
    const account = await requireAccount(ctx, req, "tester");
    const { note } = AppealBody.parse(req.body);
    const { submission } = await openAppeal(ctx, account.id, idParam(req, "Submission not found"), note, new Date());
    const [dto] = await submissionDetails(ctx.db, [submission.id]);
    reply.status(201);
    return dto;
  });

  /** The tester deletes their own recording once the step is decided; the hash stays on the report and ledger. */
  app.delete("/api/me/submissions/:id/recording", async (req) => {
    const account = await requireAccount(ctx, req, "tester");
    const id = idParam(req, "Submission not found");
    const deleted = await deleteOwnRecording(ctx, account.id, id, new Date());
    const [submission] = await submissionDetails(ctx.db, [id]);
    const dto: DeleteRecordingDto = { deleted, submission: submission! };
    return dto;
  });
}
