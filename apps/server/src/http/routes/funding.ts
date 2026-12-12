/** Builder funding: tranche hold invoices the builder's own wallet pays. */
import type { FastifyInstance } from "fastify";
import { RequestTranchesBody, type TrancheDto } from "@proba/shared";
import type { Ctx } from "../../context.js";
import type { Tranche } from "../../db/types.js";
import type { TrancheService } from "../../services/tranches.js";
import { requireAccount } from "../session.js";
import { forbidden, notFound } from "../errors.js";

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
    sendParams: t.invoice && t.status === "requested" ? { invoice: t.invoice, tlc_expiry_limit: `0x${t.tlc_expiry_limit_ms.toString(16)}` } : null,
  };
}

export function fundingRoutes(tranches: TrancheService) {
  return (app: FastifyInstance, ctx: Ctx): void => {
    app.post<{ Params: { id: string } }>("/api/campaigns/:id/tranches", async (req) => {
      const account = await requireAccount(ctx, req, "builder");
      const { count } = RequestTranchesBody.parse(req.body ?? {});
      const campaign = await ctx.db.selectFrom("campaign").select(["builder_id"]).where("id", "=", req.params.id).executeTakeFirst();
      if (!campaign) throw notFound("Campaign not found");
      if (campaign.builder_id !== account.id && account.role !== "operator") throw forbidden();
      const created = await tranches.requestTranches(req.params.id, campaign.builder_id, count);
      return { tranches: created.map(trancheDto) };
    });

    /** The builder's page calls this right after its node sent a tranche payment, so "Received" shows at once. */
    app.post<{ Params: { id: string } }>("/api/campaigns/:id/tranches/check", async (req) => {
      const account = await requireAccount(ctx, req, "builder");
      const campaign = await ctx.db.selectFrom("campaign").select(["builder_id"]).where("id", "=", req.params.id).executeTakeFirst();
      if (!campaign) throw notFound("Campaign not found");
      if (campaign.builder_id !== account.id && account.role !== "operator") throw forbidden();
      await tranches.watch();
      const rows = await ctx.db.selectFrom("tranche").selectAll().where("campaign_id", "=", req.params.id).orderBy("idx").execute();
      return { tranches: rows.map(trancheDto) };
    });
  };
}
