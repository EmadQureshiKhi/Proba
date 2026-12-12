/**
 * Claim expiry (every 10 s): claims past expires_at stop reserving budget. Reservations are derived from
 * claim status, so marking the claim expired is the release.
 */
import type { Ctx } from "../context.js";
import { systemNow, type Now } from "../services/clock.js";
import type { Job } from "./runner.js";

export async function runClaimExpiry(ctx: Ctx, now: Date): Promise<number> {
  const res = await ctx.db.updateTable("claim").set({ status: "expired" }).where("status", "=", "active").where("expires_at", "<=", now).executeTakeFirst();
  return Number(res.numUpdatedRows);
}

export function claimExpiryJob(ctx: Ctx, opts: { now?: Now } = {}): Job {
  const now = opts.now ?? systemNow;
  return { name: "claim-expiry", everyMs: 10_000, run: () => runClaimExpiry(ctx, now()) };
}
