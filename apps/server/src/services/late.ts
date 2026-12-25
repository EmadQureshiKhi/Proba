/** Whether a claim can still take work: in time, or a little late, when the builder looks at it whatever the step's rule. */
import { LATE_WINDOW_S, MAX_WRONG_ANSWERS } from "@proba/shared";
import type { Tx } from "../db/index.js";
import type { Claim, StepDef } from "../db/types.js";
import { isDaily } from "./proofs.js";

export const lateUntil = (c: Pick<Claim, "expires_at">): Date => new Date(c.expires_at.getTime() + LATE_WINDOW_S * 1000);

/** Let go of what claims past their time still reserve. Before every look at the budget under the campaign's lock. */
export async function expireOverdue(tx: Tx, campaignId: string, now: Date): Promise<void> {
  await tx
    .updateTable("claim")
    .set({ status: "expired" })
    .where("status", "=", "active")
    .where("expires_at", "<=", now)
    .where("enrollment_id", "in", (eb) => eb.selectFrom("enrollment").select("id").where("campaign_id", "=", campaignId))
    .execute();
}

/**
 * Null: over. A daily step takes no late work, since its proof is about a day that has passed. A claim whose tries at a
 * checked answer are used up is over too.
 */
export function claimOpen(c: Pick<Claim, "status" | "expires_at" | "wrong_answers">, step: Pick<StepDef, "kind" | "daily">, now: Date): "in_time" | "late" | null {
  if (c.status === "active" && c.expires_at.getTime() > now.getTime()) return "in_time";
  if (c.status !== "active" && c.status !== "expired") return null;
  if (isDaily(step) || c.wrong_answers >= MAX_WRONG_ANSWERS) return null;
  return now.getTime() < lateUntil(c).getTime() ? "late" : null;
}
