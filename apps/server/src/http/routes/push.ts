/** Browser notifications: the server's public key, a browser turning them on or off, and a test. */
import type { FastifyInstance } from "fastify";
import { PushSubscribeBody, PushUnsubscribeBody, type PushKeyDto } from "@proba/shared";
import type { Ctx } from "../../context.js";
import { notify, subscribe, unsubscribe } from "../../services/push.js";
import { conflict } from "../errors.js";
import { requireAccount } from "../session.js";

export function pushRoutes(app: FastifyInstance, ctx: Ctx): void {
  app.get("/api/push/key", async (): Promise<PushKeyDto> => ({ key: ctx.push?.publicKey ?? null }));

  app.post("/api/me/push", async (req, reply) => {
    const account = await requireAccount(ctx, req);
    await subscribe(ctx, account.id, PushSubscribeBody.parse(req.body));
    return reply.status(204).send();
  });

  app.delete("/api/me/push", async (req, reply) => {
    const account = await requireAccount(ctx, req);
    await unsubscribe(ctx, account.id, PushUnsubscribeBody.parse(req.body).endpoint);
    return reply.status(204).send();
  });

  app.post("/api/me/push/test", { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, async (req, reply) => {
    const account = await requireAccount(ctx, req);
    const outcome = await notify(ctx, account.id, { title: "Reminders are on", body: "This is how Proba tells you when something waits for you.", url: "/settings", tag: "test" }, 300);
    if (outcome !== "delivered") throw conflict("not_delivered", "Your browser's notification service did not take the message. Turn reminders off and on again.");
    return reply.status(204).send();
  });
}
