/**
 * Seams between the campaign domain and the Fiber-facing services.
 * The tranche service implements CampaignFunding; the sample-merchant service implements PaymentSteps.
 */
import type { Campaign, Claim } from "../db/types.js";
import type { ParsedInvoice } from "../fiber/hub.js";

export interface CampaignFunding {
  /**
   * Called by the campaign closer once no claim is active and no submission is undecided.
   * Cancels Received tranches that are not needed, settles a partly used one and queues the builder's refund.
   * Idempotent: safe to call again after a crash.
   */
  finalize(campaignId: string): Promise<void>;
}

export interface PaymentProof {
  invoice: string;
  preimage: string;
}

/** What a step asks of a payment beyond coming from the app's node. */
export interface PaymentRules {
  /** The tester's one-time code, which the invoice's description must carry. */
  code?: string;
  minShannons?: bigint;
}

/** Why a payment proves nothing for this step: a stable code and a sentence that says what to do. */
export interface ProofRefusal {
  ok: false;
  code: string;
  reason: string;
}

export interface PaymentSteps {
  /** Issue the app-under-test invoice a tester pays for a make_payment claim. Refused for apps with their own node. */
  invoiceForClaim(campaign: Campaign, claimId: string): Promise<{ invoice: string; amountShannons: bigint }>;
  /**
   * Verify a make_payment proof: the preimage matches the invoice's payment hash under its hash algorithm, the
   * campaign's app node signed it, for CKB, after the claim started; a sample-merchant invoice also names the claim.
   * Returns the payment hash. Reuse is not checked here: the submission transaction claims the hash in payment_proof_seen.
   */
  verifyProof(campaign: Campaign, claim: Pick<Claim, "id" | "created_at">, proof: PaymentProof, rules?: PaymentRules): Promise<{ ok: true; paymentHash: string; amountShannons: bigint | null; description: string | null } | ProofRefusal>;
  /** The same checks on the invoice alone, before the tester pays it. */
  checkInvoice(campaign: Campaign, claim: Pick<Claim, "id" | "created_at">, invoice: string, rules?: PaymentRules): Promise<{ ok: true; parsed: ParsedInvoice } | ProofRefusal>;
}
