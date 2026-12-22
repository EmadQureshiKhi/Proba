/**
 * Review timeouts (every 5 s): auto-approve submissions past review_due_at, resolve appeals past their due time for the
 * tester, and let go of what was set aside for appeals that never came. Due times were set on the campaign's clock, so
 * the demo clock applies here too.
 */
import type { Ctx } from "../context.js";
import { systemNow, type Now } from "../services/clock.js";
import { approveSubmission, expireAppeal } from "../services/review.js";
import type { Job } from "./runner.js";

const BATCH = 200;

export async function runReviewTimeouts(ctx: Ctx, now: Date): Promise<{ approved: number; appealsExpired: number }> {
  const errors: unknown[] = [];
  let approved = 0;
  let appealsExpired = 0;
  const due = await ctx.db
    .selectFrom("submission")
    .select("id")
    .where("status", "=", "pending_review")
    .where("review_due_at", "<=", now)
    .orderBy("review_due_at")
    .limit(BATCH)
    .execute();
  for (const { id } of due) {
    try {
      const d = await approveSubmission(ctx, id, "timeout", now, {
        onlyIf: (s) => s.status === "pending_review" && s.review_due_at !== null && s.review_due_at.getTime() <= now.getTime(),
      });
      if (d.changed) approved++;
    } catch (err) {
      errors.push(err);
    }
  }
  const appeals = await ctx.db.selectFrom("appeal").select("id").where("status", "=", "open").where("due_at", "<=", now).orderBy("due_at").limit(BATCH).execute();
  for (const { id } of appeals) {
    try {
      const d = await expireAppeal(ctx, id, now);
      if (d?.changed) appealsExpired++;
    } catch (err) {
      errors.push(err);
    }
  }
  await ctx.db.updateTable("submission").set({ appeal_until: null }).where("appeal_until", "<=", now).execute();
  if (errors.length) throw new AggregateError(errors, `${errors.length} review timeouts failed`);
  return { approved, appealsExpired };
}

export function reviewTimeoutsJob(ctx: Ctx, opts: { now?: Now } = {}): Job {
  const now = opts.now ?? systemNow;
  return { name: "review-timeouts", everyMs: 5000, run: () => runReviewTimeouts(ctx, now()) };
}
