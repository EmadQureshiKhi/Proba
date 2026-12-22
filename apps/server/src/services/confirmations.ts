/** Stored confirmations from apps, read by claims, proofs and submissions. Receiving them is services/app-confirm.ts. */
import type { ConfirmationDto } from "@proba/shared";
import type { Db, Tx } from "../db/index.js";
import type { AppConfirmation, Claim } from "../db/types.js";

export const confirmationDto = (a: AppConfirmation | undefined): ConfirmationDto | null => (a ? { event: a.event, at: a.signed_at.toISOString(), signature: a.signature } : null);

export async function claimConfirmation(db: Db | Tx, claimId: string): Promise<AppConfirmation | undefined> {
  return db.selectFrom("app_confirmation").selectAll().where("claim_id", "=", claimId).executeTakeFirst();
}

/** A confirmation that came before the step was started belongs to its first claim. Inside the claim's transaction. */
export async function attachEarly(tx: Tx, claim: Claim): Promise<void> {
  await tx.updateTable("app_confirmation").set({ claim_id: claim.id }).where("enrollment_id", "=", claim.enrollment_id).where("step_def_id", "=", claim.step_def_id).where("claim_id", "is", null).execute();
}
