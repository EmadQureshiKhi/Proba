import type { PublicCampaignDto, TaskFeedStepDto } from "@proba/shared";
import { loadClaimDraft } from "../../lib/claimDraft";

/**
 * Whether finished work whose time ran out can still be handed in. Two proofs cannot be got any more at that point: the
 * app's own word, and an invoice of the sample shop.
 */
export function handsInLate(c: PublicCampaignDto, s: TaskFeedStepDto): boolean {
  if (!s.late || s.activeClaim) return false;
  const { step } = s;
  const { claim } = s.late;
  if (step.proofs?.some((p) => p.type === "confirm") && !claim.confirmation) return false;
  const pays = step.kind === "make_payment" ? "step" : step.proofs?.find((p) => p.type === "payment")?.id;
  return !pays || c.sampleMerchant === false || Boolean(loadClaimDraft(claim)[pays]?.payment);
}
