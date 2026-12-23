/** Builder funding: tranche hold invoices the builder's own wallet pays. */
import type { FastifyInstance } from "fastify";
import { RequestTranchesBody, type TrancheDto } from "@proba/shared";
import type { Ctx } from "../../context.js";
import type { Tranche } from "../../db/types.js";
import type { TrancheService } from "../../services/tranches.js";
import { requireAccount } from "../session.js";
import { builderCampaignDto, ownedCampaign } from "../../services/campaigns.js";
import { forbidden, notFound } from "../errors.js";
import { idParam } from "./params.js";

export function trancheDto(t: Tranche): TrancheDto {
  return {
    id: t.id,
    idx: t.idx,
    amountShannons: t.amount_shannons.toString(),
    status: t.status,
    invoice: t.invoice,
    paymentHash: t.payment_hash,
    tlcExpiryAt: t.tlc_expiry_at?.toISOString() ?? null,
    settleDeadlineAt: t.settle_deadline_at?.toISOString() ?? null,
    channelClosed: t.channel_closed_at !== null,
    sendParams: t.invoice && t.status === "requested" ? { invoice: t.invoice, tlc_expiry_limit: `0x${t.tlc_expiry_limit_ms.toString(16)}` } : null,
  };
}

export function fundingRoutes(tranches: TrancheService) {
  return (app: FastifyInstance, ctx: Ctx): void => {
    app.post<{ Params: { id: string } }>("/api/campaigns/:id/tranches", async (req) => {
      const account = await requireAccount(ctx, req, "builder");
      const { count } = RequestTranchesBody.parse(req.body ?? {});
      const campaign = await ctx.db.selectFrom("campaign").select(["builder_id"]).where("id", "=", req.params.id).where("deleted_at", "is", null).executeTakeFirst();
      if (!campaign) throw notFound("Campaign not found");
      if (campaign.builder_id !== account.id && account.role !== "operator") throw forbidden();
      const created = await tranches.requestTranches(req.params.id, campaign.builder_id, count);
      return { tranches: created.map(trancheDto) };
    });

    /**
     * Change the budget of a campaign that is not published yet: every hold is cancelled (the money goes back to the
     * builder's own channel at once) and the campaign is a draft again, with its steps, places and wording kept.
     */
    app.post<{ Params: { id: string } }>("/api/campaigns/:id/unfund", async (req) => {
      const account = await requireAccount(ctx, req, "builder");
      const c = await ownedCampaign(ctx.db, account, idParam(req, "Campaign not found"));
      if (c.builder_id !== account.id) throw forbidden("Only the campaign's builder can change its budget.");
      const updated = await tranches.releaseUnpublished(c.id, "draft");
      return builderCampaignDto(ctx.db, updated);
    });

    /** Delete a campaign that was never published, after cancelling its holds. A published one is closed instead. */
    app.delete<{ Params: { id: string } }>("/api/campaigns/:id", async (req) => {
      const account = await requireAccount(ctx, req, "builder");
      const c = await ownedCampaign(ctx.db, account, idParam(req, "Campaign not found"));
      if (c.builder_id !== account.id) throw forbidden("Only the campaign's builder can delete it.");
      await tranches.releaseUnpublished(c.id, "deleted");
      return { deleted: true };
    });

    /** The builder's page calls this right after its node sent a tranche payment, so "Received" shows at once. */
    app.post<{ Params: { id: string } }>("/api/campaigns/:id/tranches/check", async (req) => {
      const account = await requireAccount(ctx, req, "builder");
      const campaign = await ctx.db.selectFrom("campaign").select(["builder_id"]).where("id", "=", req.params.id).where("deleted_at", "is", null).executeTakeFirst();
      if (!campaign) throw notFound("Campaign not found");
      if (campaign.builder_id !== account.id && account.role !== "operator") throw forbidden();
      await tranches.watch();
      const rows = await ctx.db.selectFrom("tranche").selectAll().where("campaign_id", "=", req.params.id).orderBy("idx").execute();
      return { tranches: rows.map(trancheDto) };
    });
  };
}
