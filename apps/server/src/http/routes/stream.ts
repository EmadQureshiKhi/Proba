/**
 * Server-sent events. Each account receives only the events that concern it (see `relevant`): its own payouts
 * and submissions, every event of the campaigns it builds, and changes to the campaigns it tests, those
 * created or joined while the stream is open included. An open stream also counts as presence, which wakes
 * payouts waiting for this payee.
 */
import type { ServerResponse } from "node:http";
import type { FastifyInstance } from "fastify";
import type { Ctx } from "../../context.js";
import type { Db } from "../../db/index.js";
import { follow, relevant, type ProbaEvent, type StreamViewer } from "../../services/events.js";
import { activeNode } from "../../services/nodes.js";
import { requireAccount } from "../session.js";

async function loadCampaigns(db: Db, viewer: StreamViewer): Promise<void> {
  const [built, enrolled] = await Promise.all([
    db.selectFrom("campaign").select("id").where("builder_id", "=", viewer.accountId).execute(),
    db.selectFrom("enrollment").select("campaign_id").where("tester_id", "=", viewer.accountId).where("status", "=", "active").execute(),
  ]);
  for (const r of built) viewer.builds.add(r.id);
  for (const r of enrolled) viewer.tests.add(r.campaign_id);
}

export function streamRoutes(app: FastifyInstance, ctx: Ctx): void {
  // A stream never ends by itself, so closing the server would wait for every open page. Browsers reconnect.
  const open = new Set<ServerResponse>();
  app.addHook("preClose", async () => {
    for (const res of open) res.end();
  });
  app.get("/api/stream", async (req, reply) => {
    const account = await requireAccount(ctx, req);
    const viewer: StreamViewer = { accountId: account.id, role: account.role, builds: new Set(), tests: new Set() };
    // Listening starts before the campaigns are read, so one created or joined in between is not missed.
    let unsubscribe = ctx.bus.subscribe((e) => follow(e, viewer));
    try {
      await loadCampaigns(ctx.db, viewer);
    } catch (err) {
      unsubscribe();
      throw err;
    }
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "cross-origin-resource-policy": "same-origin",
    });
    const send = (e: ProbaEvent | { type: "hello" | "ping" }) => res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    unsubscribe();
    unsubscribe = ctx.bus.subscribe((e) => {
      follow(e, viewer);
      if (relevant(e, viewer)) send(e);
    });
    const ping = setInterval(() => send({ type: "ping" }), 15_000);
    open.add(res);
    // The response closes when the client goes away (and when it ends); stop forwarding then.
    res.on("close", () => {
      open.delete(res);
      clearInterval(ping);
      unsubscribe();
    });
    send({ type: "hello" });
    try {
      const node = await activeNode(ctx.db, account.id);
      if (node) await ctx.payouts.wakePayee(node.pubkey);
    } catch (err) {
      req.log.warn({ err }, "stream presence wake failed");
    }
  });
}
