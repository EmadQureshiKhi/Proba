/**
 * Public campaign reports, by id or slug, as JSON or CSV. Drafts and unpublished campaigns are visible to
 * their builder and operators only.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Ctx } from "../../context.js";
import type { Campaign } from "../../db/types.js";
import { sessionAccount } from "../../services/auth.js";
import { findCampaign, isPublic } from "../../services/campaigns.js";
import { buildReport, reportCsv } from "../../services/reports.js";
import { notFound } from "../errors.js";
import { stringParam } from "./params.js";

async function reportCampaign(ctx: Ctx, req: FastifyRequest): Promise<Campaign> {
  const c = await findCampaign(ctx.db, stringParam(req, "id", "Campaign not found"));
  if (!c) throw notFound("Campaign not found");
  if (!isPublic(c)) {
    const viewer = await sessionAccount(ctx.db, req);
    if (viewer?.id !== c.builder_id && viewer?.role !== "operator") throw notFound("Campaign not found");
  }
  return c;
}

export function reportRoutes(app: FastifyInstance, ctx: Ctx): void {
  app.get("/api/campaigns/:id/report", async (req, reply) => {
    const c = await reportCampaign(ctx, req);
    reply.header("cache-control", "no-cache");
    const report = await buildReport(ctx.db, c, new Date());
    if ((req.query as { format?: string }).format === "csv") {
      return reply
        .header("content-type", "text/csv; charset=utf-8")
        .header("content-disposition", `attachment; filename="proba-${c.slug}-report.csv"`)
        .send(reportCsv(report));
    }
    return report;
  });

  app.get("/api/campaigns/:id/report.csv", async (req, reply) => {
    const c = await reportCampaign(ctx, req);
    const csv = reportCsv(await buildReport(ctx.db, c, new Date()));
    return reply
      .header("content-type", "text/csv; charset=utf-8")
      .header("content-disposition", `attachment; filename="proba-${c.slug}-report.csv"`)
      .header("cache-control", "no-cache")
      .send(csv);
  });
}
