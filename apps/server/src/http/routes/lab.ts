/**
 * Lab routes: only registered when PROBA_LAB=1 (never in production).
 * They let automated drills create tester sessions without a passkey and send probe payouts
 * through the real outbox, so the kill test measures the same code path as step payouts.
 */
import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { payoutDescription } from "@proba/shared";
import type { Ctx } from "../../context.js";
import { createSession } from "../../services/auth.js";
import { activeNode } from "../../services/nodes.js";
import { InvoiceRejected } from "../../services/payouts.js";
import { requireAccount } from "../session.js";
import { badRequest } from "../errors.js";

export const PROBE_CAMPAIGN_ID = "00000000-0000-4000-8000-000000000000";
const MAX_PROBE_SHANNONS = 50n * 100_000_000n;

export function labRoutes(app: FastifyInstance, ctx: Ctx): void {
  app.post("/api/lab/session", async (req, reply) => {
    const body = z.object({ role: z.enum(["tester", "builder", "operator"]).default("tester"), name: z.string().max(60).optional() }).parse(req.body ?? {});
    const account = await ctx.db
      .insertInto("account")
      .values({ role: body.role, display_name: body.name ?? `Lab ${body.role} ${randomUUID().slice(0, 6)}` })
      .returningAll()
      .executeTakeFirstOrThrow();
    await createSession(ctx.db, reply, account.id, false);
    return { accountId: account.id };
  });

  app.get("/api/lab/stats", async () => {
    const counts = await ctx.db
      .selectFrom("payout")
      .select(["status", (eb) => eb.fn.countAll<string>().as("n")])
      .groupBy("status")
      .execute();
    return { rpc: ctx.rpcStats?.() ?? null, payouts: Object.fromEntries(counts.map((c) => [c.status, Number(c.n)])) };
  });

  /** Lab: an invoice from the sample merchant, to test make_payment routing from a browser node. */
  app.post("/api/lab/merchant-invoice", async () => {
    if (!ctx.paymentSteps) throw badRequest("no_merchant", "Sample merchant not configured.");
    const merchant = ctx.paymentSteps as unknown as { pubkey: string | null; invoiceForClaim: (c: { app_node_pubkey: string | null }, id: string) => Promise<{ invoice: string; amountShannons: bigint }> };
    const r = await merchant.invoiceForClaim({ app_node_pubkey: merchant.pubkey }, randomUUID());
    return { invoice: r.invoice, amountShannons: r.amountShannons.toString(), merchantPubkey: merchant.pubkey };
  });

  /** A tester's node issued `invoice` for a probe payout; validate it and queue it in the outbox. */
  app.post("/api/lab/probes", async (req) => {
    const account = await requireAccount(ctx, req);
    const body = z
      .object({
        invoice: z.string().min(10),
        refId: z.string().uuid(),
        evidenceSha256: z.string().regex(/^[0-9a-f]{64}$/),
        amountShannons: z.string().regex(/^\d+$/),
      })
      .parse(req.body);
    const amount = BigInt(body.amountShannons);
    if (amount <= 0n || amount > MAX_PROBE_SHANNONS) throw badRequest("bad_amount", "Probe amount out of range.");
    const node = await activeNode(ctx.db, account.id);
    if (!node) throw badRequest("no_node", "Register a node first.");
    const description = payoutDescription({ kind: "probe", campaignId: PROBE_CAMPAIGN_ID, refId: body.refId, evidenceSha256: body.evidenceSha256 });
    let parsed;
    try {
      parsed = await ctx.payouts.validateInvoice(body.invoice, { amount, description, payeePubkey: node.pubkey, minRemainingS: 600 });
    } catch (err) {
      if (err instanceof InvoiceRejected) throw badRequest(err.code, err.message);
      throw err;
    }
    const payout = await ctx.db
      .insertInto("payout")
      .values({
        id: body.refId,
        payee_account_id: account.id,
        payee_pubkey: node.pubkey,
        kind: "probe",
        amount_shannons: amount,
        description,
        invoice: parsed.invoice,
        invoice_expires_at: parsed.expiresAt,
        payment_hash: parsed.paymentHash,
        status: "ready",
      })
      .returning(["id", "approved_at"])
      .executeTakeFirstOrThrow();
    ctx.payouts.kick();
    return { payoutId: payout.id, paymentHash: parsed.paymentHash, approvedAt: payout.approved_at.toISOString() };
  });
}
