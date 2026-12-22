/**
 * "Your app confirms it". POST /api/app/confirm/:campaignId is called by the app's own server and carries no session: the
 * signature over the exact body is the only thing that counts. The builder's side reads the key and the last calls.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { AppKeyBody, CONFIRM_HEADER, type AppKeyDto } from "@proba/shared";
import type { Ctx } from "../../context.js";
import { appKey, appLink, receiveConfirmation } from "../../services/app-confirm.js";
import { ownedCampaign } from "../../services/campaigns.js";
import { forbidden } from "../errors.js";
import { requireAccount } from "../session.js";
import { idParam, stringParam } from "./params.js";

export function appRoutes(app: FastifyInstance, ctx: Ctx): void {
  void app.register(async (scope) => {
    // The signature covers the bytes as sent, so the body must not be parsed (and a missing type is no reason to refuse).
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("*", { parseAs: "buffer" }, (_req, body, done) => done(null, body));
    scope.post(
      "/api/app/confirm/:campaignId",
      { bodyLimit: 8 * 1024, config: { rateLimit: { max: 300, timeWindow: "1 minute", keyGenerator: (req: FastifyRequest) => `confirm ${req.ip}` } } },
      async (req) => {
        const header = req.headers[CONFIRM_HEADER];
        const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        return receiveConfirmation(ctx, stringParam(req, "campaignId", "Campaign not found"), Array.isArray(header) ? header[0] : header, body, new Date());
      },
    );
  });

  app.get("/api/campaigns/:id/app-link", async (req) => {
    const account = await requireAccount(ctx, req, "builder");
    return appLink(ctx, await ownedCampaign(ctx.db, account, idParam(req, "Campaign not found")));
  });

  /** The signing key, made on first use. It spends the builder's budget, so only the builder sees it: no operator either. */
  app.post("/api/campaigns/:id/app-key", async (req, reply) => {
    const account = await requireAccount(ctx, req, "builder");
    const c = await ownedCampaign(ctx.db, account, idParam(req, "Campaign not found"));
    if (c.builder_id !== account.id) throw forbidden("Only the campaign's builder can see this key.");
    const { replace } = AppKeyBody.parse(req.body ?? {});
    reply.header("cache-control", "no-store");
    const dto: AppKeyDto = { key: await appKey(ctx, c.id, replace, new Date()) };
    return dto;
  });
}
