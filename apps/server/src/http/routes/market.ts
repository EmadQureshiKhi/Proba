/** The public list of open campaigns, reporting one, and the operators' side of both. */
import type { FastifyInstance } from "fastify";
import { MarketFilters, MarketQuery, OperatorCampaignBody, OperatorTagBody, ReportCampaignBody } from "@proba/shared";
import type { Ctx } from "../../context.js";
import { sessionAccount } from "../../services/auth.js";
import { findCampaign, isPublic } from "../../services/campaigns.js";
import { dropMarketWatch, market, marketWatch, setMarketWatch } from "../../services/market.js";
import { operatorDecides, opsCampaigns, reportCampaign } from "../../services/moderation.js";
import { decideTag, ownTags } from "../../services/tags.js";
import { notFound } from "../errors.js";
import { requireAccount } from "../session.js";
import { idParam, stringParam } from "./params.js";

export function marketRoutes(app: FastifyInstance, ctx: Ctx): void {
  app.get("/api/market", async (req) => market(ctx, MarketQuery.parse(req.query ?? {}), await sessionAccount(ctx.db, req), new Date()));

  /** A tester hears about new campaigns that match these filters. */
  app.get("/api/me/market-watch", async (req) => marketWatch(ctx.db, (await requireAccount(ctx, req, "tester")).id));
  app.put("/api/me/market-watch", async (req) => setMarketWatch(ctx.db, (await requireAccount(ctx, req, "tester")).id, MarketFilters.parse(req.body ?? {}), new Date()));
  app.delete("/api/me/market-watch", async (req) => dropMarketWatch(ctx.db, (await requireAccount(ctx, req, "tester")).id));

  /** Anybody can say something is wrong, also without an account. */
  app.post("/api/c/:slug/report", { config: { rateLimit: { max: 10, timeWindow: "1 hour" } } }, async (req, reply) => {
    const c = await findCampaign(ctx.db, stringParam(req, "slug", "Campaign not found"));
    if (!c || !isPublic(c)) throw notFound("Campaign not found");
    await reportCampaign(ctx, c, await sessionAccount(ctx.db, req), req.ip ?? null, ReportCampaignBody.parse(req.body), new Date());
    return reply.status(204).send();
  });

  app.get("/api/ops/campaigns", async (req) => {
    await requireAccount(ctx, req, "operator");
    return opsCampaigns(ctx.db);
  });

  app.post("/api/ops/campaigns/:id/decide", async (req) => {
    await requireAccount(ctx, req, "operator");
    const c = await findCampaign(ctx.db, idParam(req, "Campaign not found"));
    if (!c) throw notFound("Campaign not found");
    await operatorDecides(ctx, c.id, OperatorCampaignBody.parse(req.body), new Date());
    return opsCampaigns(ctx.db);
  });

  app.get("/api/ops/tags", async (req) => {
    await requireAccount(ctx, req, "operator");
    return { tags: await ownTags(ctx.db) };
  });

  app.post("/api/ops/tags/:slug", async (req) => {
    const account = await requireAccount(ctx, req, "operator");
    await decideTag(ctx, stringParam(req, "slug", "Tag not found"), OperatorTagBody.parse(req.body), account.id, new Date());
    return { tags: await ownTags(ctx.db) };
  });
}
