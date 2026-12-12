/** Custodial fallback wallet routes (labelled custodial in the UI). */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Ctx } from "../../context.js";
import type { CustodyService } from "../../services/custody.js";
import { requireAccount } from "../session.js";

export function custodyRoutes(custody: CustodyService) {
  return (app: FastifyInstance, ctx: Ctx): void => {
    app.post("/api/me/custodial", async (req) => {
      const account = await requireAccount(ctx, req, "tester");
      await custody.enable(account.id);
      return { ok: true };
    });

    app.get("/api/me/custodial", async (req) => {
      const account = await requireAccount(ctx, req);
      await custody.refresh(account.id);
      const entries = await custody.entries(account.id);
      return {
        custodial: true,
        balanceShannons: (await custody.balance(account.id)).toString(),
        entries: entries.map((e) => ({
          id: e.id,
          kind: e.kind,
          status: e.status,
          amountShannons: e.amount_shannons.toString(),
          feeShannons: e.fee_shannons.toString(),
          paymentHash: e.payment_hash,
          preimage: e.preimage,
          description: e.description,
          createdAt: e.created_at.toISOString(),
          settledAt: e.settled_at?.toISOString() ?? null,
        })),
      };
    });

    app.post("/api/me/custodial/invoice", async (req) => {
      const account = await requireAccount(ctx, req);
      const body = z.object({ amountShannons: z.string().regex(/^\d+$/), description: z.string().min(1).max(640) }).parse(req.body);
      return custody.issueInvoice(account.id, BigInt(body.amountShannons), body.description);
    });

    app.post("/api/me/custodial/pay", async (req) => {
      const account = await requireAccount(ctx, req);
      const body = z.object({ invoice: z.string().min(10) }).parse(req.body);
      const r = await custody.pay(account.id, body.invoice, ctx.hubIdentity.pubkey);
      return { paymentHash: r.paymentHash, status: r.status, preimage: r.preimage, failedError: r.failedError };
    });
  };
}
