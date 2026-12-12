/**
 * Campaign closer (every 10 s). For each campaign in `closing`:
 * 1. Expire claims past their (grace-capped) expiry.
 * 2. Once no claim is active and no submission is pending_review or appealed, set finalizing_at under the
 *    campaign row lock (appeals check it under the same lock, so nothing undecided can appear after it).
 * 3. Call ctx.funding.finalize, then mark the campaign closed and publish campaign.closed.
 *
 * A session advisory lock per campaign keeps two closers from finalizing at once, and finalize is never
 * called for a campaign that is already closed. If the process dies between finalize and the status change,
 * the next run calls finalize again, which the CampaignFunding contract allows.
 */
import { sql } from "kysely";
import type { Ctx } from "../context.js";
import { systemNow, type Now } from "../services/clock.js";
import { appendLedger } from "../services/ledger.js";
import type { Job } from "./runner.js";

async function finalizeOne(ctx: Ctx, campaignId: string, now: Date): Promise<boolean> {
  return ctx.db.connection().execute(async (conn) => {
    const key = `closer:${campaignId}`;
    const got = await sql<{ ok: boolean }>`SELECT pg_try_advisory_lock(hashtext(${key})) AS ok`.execute(conn);
    if (!got.rows[0]?.ok) return false;
    try {
      const ready = await conn.transaction().execute(async (tx) => {
        const c = await tx.selectFrom("campaign").selectAll().where("id", "=", campaignId).forUpdate().executeTakeFirst();
        if (!c || c.status !== "closing") return false;
        if (c.finalizing_at) return true;
        await tx
          .updateTable("claim")
          .set({ status: "expired" })
          .where("status", "=", "active")
          .where("expires_at", "<=", now)
          .where("enrollment_id", "in", (eb) => eb.selectFrom("enrollment").select("id").where("campaign_id", "=", c.id))
          .execute();
        const active = await tx
          .selectFrom("claim")
          .innerJoin("enrollment", "enrollment.id", "claim.enrollment_id")
          .select("claim.id")
          .where("enrollment.campaign_id", "=", c.id)
          .where("claim.status", "=", "active")
          .limit(1)
          .executeTakeFirst();
        if (active) return false;
        const undecided = await tx
          .selectFrom("submission")
          .select("id")
          .where("campaign_id", "=", c.id)
          .where("status", "in", ["pending_review", "appealed"])
          .limit(1)
          .executeTakeFirst();
        if (undecided) return false;
        await tx.updateTable("campaign").set({ finalizing_at: now, updated_at: new Date() }).where("id", "=", c.id).execute();
        return true;
      });
      if (!ready) return false;
      await ctx.funding.finalize(campaignId);
      const closed = await conn.transaction().execute(async (tx) => {
        const res = await tx
          .updateTable("campaign")
          .set({ status: "closed", closed_at: now, updated_at: new Date() })
          .where("id", "=", campaignId)
          .where("status", "=", "closing")
          .executeTakeFirst();
        if (res.numUpdatedRows !== 1n) return false;
        await appendLedger(tx, { campaignId, type: "campaign.closed", refId: campaignId, data: { closedAt: now.toISOString() } });
        return true;
      });
      if (closed) ctx.bus.publish({ type: "campaign.closed", campaignId });
      return closed;
    } finally {
      await sql`SELECT pg_advisory_unlock(hashtext(${key}))`.execute(conn);
    }
  });
}

export async function runCampaignCloser(ctx: Ctx, now: Date): Promise<{ closed: string[] }> {
  const closing = await ctx.db.selectFrom("campaign").select("id").where("status", "=", "closing").orderBy("updated_at").limit(100).execute();
  const closed: string[] = [];
  const errors: unknown[] = [];
  for (const { id } of closing) {
    try {
      if (await finalizeOne(ctx, id, now)) closed.push(id);
    } catch (err) {
      errors.push(err);
    }
  }
  if (errors.length) throw new AggregateError(errors, `${errors.length} campaign closes failed`);
  return { closed };
}

export function campaignCloserJob(ctx: Ctx, opts: { now?: Now } = {}): Job {
  const now = opts.now ?? systemNow;
  return { name: "campaign-closer", everyMs: 10_000, run: () => runCampaignCloser(ctx, now()) };
}
