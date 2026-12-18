/**
 * Builder routes: campaign drafts, publish, close, the review queue and review decisions.
 * Access: role builder (or operator) and, per campaign, the owner (or an operator).
 */
import type { FastifyInstance } from "fastify";
import { CreateCampaignBody, PublishCampaignBody, RejectBody, type RejectReason } from "@proba/shared";
import type { Ctx } from "../../context.js";
import type { Account, DecidedBy } from "../../db/types.js";
import {
  builderCampaignDto,
  closeCampaign,
  createCampaign,
  ownedCampaign,
  publishCampaign,
  updateCampaign,
} from "../../services/campaigns.js";
import { approveSubmission, rejectSubmission } from "../../services/review.js";
import { submissionDetails } from "../../services/submission-view.js";
import { forbidden, notFound } from "../errors.js";
import { requireAccount } from "../session.js";
import { idParam } from "./params.js";

/** The submission and its campaign, if `account` owns the campaign or is an operator. */
async function ownedSubmission(ctx: Ctx, account: Account, submissionId: string) {
  const s = await ctx.db.selectFrom("submission").select(["id", "campaign_id"]).where("id", "=", submissionId).executeTakeFirst();
  if (!s) throw notFound("Submission not found");
  const c = await ctx.db.selectFrom("campaign").select(["builder_id"]).where("id", "=", s.campaign_id).executeTakeFirstOrThrow();
  if (c.builder_id !== account.id && account.role !== "operator") throw forbidden("This is not your campaign.");
  const by: DecidedBy = c.builder_id === account.id ? "builder" : "operator";
  return { submissionId: s.id, by };
}

export function campaignRoutes(app: FastifyInstance, ctx: Ctx): void {
  app.post("/api/campaigns", async (req, reply) => {
    const account = await requireAccount(ctx, req, "builder");
    const body = CreateCampaignBody.parse(req.body);
    const c = await createCampaign(ctx, account.id, body);
    reply.status(201);
    return builderCampaignDto(ctx.db, c);
  });

  app.get("/api/campaigns", async (req) => {
    const account = await requireAccount(ctx, req, "builder");
    const rows = await ctx.db.selectFrom("campaign").selectAll().where("builder_id", "=", account.id).where("deleted_at", "is", null).orderBy("created_at", "desc").limit(200).execute();
    return { campaigns: await Promise.all(rows.map((c) => builderCampaignDto(ctx.db, c))) };
  });

  app.get("/api/campaigns/:id", async (req) => {
    const account = await requireAccount(ctx, req, "builder");
    const c = await ownedCampaign(ctx.db, account, idParam(req, "Campaign not found"));
    return builderCampaignDto(ctx.db, c);
  });

  app.patch("/api/campaigns/:id", async (req) => {
    const account = await requireAccount(ctx, req, "builder");
    const c = await ownedCampaign(ctx.db, account, idParam(req, "Campaign not found"));
    const updated = await updateCampaign(ctx, c.id, req.body);
    ctx.bus.publish({ type: "campaign.updated", campaignId: c.id });
    return builderCampaignDto(ctx.db, updated);
  });

  app.post("/api/campaigns/:id/publish", async (req) => {
    const account = await requireAccount(ctx, req, "builder");
    const c = await ownedCampaign(ctx.db, account, idParam(req, "Campaign not found"));
    PublishCampaignBody.parse(req.body ?? {});
    const { campaign } = await publishCampaign(ctx, c.id, new Date());
    return builderCampaignDto(ctx.db, campaign);
  });

  app.post("/api/campaigns/:id/close", async (req) => {
    const account = await requireAccount(ctx, req, "builder");
    const c = await ownedCampaign(ctx.db, account, idParam(req, "Campaign not found"));
    const closed = await closeCampaign(ctx, c.id, new Date(), c.builder_id === account.id ? "builder" : "operator");
    return builderCampaignDto(ctx.db, closed);
  });

  /** Submissions waiting for the builder (pending_review) or under appeal, oldest first. */
  app.get("/api/campaigns/:id/review-queue", async (req) => {
    const account = await requireAccount(ctx, req, "builder");
    const c = await ownedCampaign(ctx.db, account, idParam(req, "Campaign not found"));
    // Open work oldest first, then decided work newest first (the queue's Decided tab).
    const [open, decided] = await Promise.all([
      ctx.db.selectFrom("submission").select("id").where("campaign_id", "=", c.id).where("status", "in", ["pending_review", "appealed"]).orderBy("created_at").limit(500).execute(),
      ctx.db.selectFrom("submission").select("id").where("campaign_id", "=", c.id).where("status", "in", ["approved", "rejected"]).orderBy("decided_at", "desc").orderBy("id").limit(500).execute(),
    ]);
    const ids = [...open, ...decided].map((r) => r.id);
    const details = new Map((await submissionDetails(ctx.db, ids)).map((s) => [s.id, s]));
    return { submissions: ids.map((id) => details.get(id)!) };
  });

  app.post("/api/submissions/:id/approve", async (req) => {
    const account = await requireAccount(ctx, req, "builder");
    const { submissionId, by } = await ownedSubmission(ctx, account, idParam(req, "Submission not found"));
    await approveSubmission(ctx, submissionId, by, new Date());
    const [dto] = await submissionDetails(ctx.db, [submissionId]);
    return dto;
  });

  app.post("/api/submissions/:id/reject", async (req) => {
    const account = await requireAccount(ctx, req, "builder");
    const { submissionId, by } = await ownedSubmission(ctx, account, idParam(req, "Submission not found"));
    const body = RejectBody.parse(req.body);
    await rejectSubmission(ctx, submissionId, body.reason as RejectReason, body.note?.trim() || null, by, new Date());
    const [dto] = await submissionDetails(ctx.db, [submissionId]);
    return dto;
  });
}
