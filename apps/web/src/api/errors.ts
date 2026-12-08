import { ApiCallError } from "./client";
import { NET } from "../lib/network";

/** Plain-language copy for the server's stable error codes; falls back to the server's message. */
const COPY: Record<string, string> = {
  network: "Proba could not be reached. Check your connection and try again.",
  unauthorized: "Please sign in again.",
  not_found: "We could not find that.",
  campaign_full: "Campaign full. Every tester slot is taken.",
  budget: "This campaign has no unreserved budget left right now.",
  not_live: "This campaign is not live yet.",
  duplicate_evidence: "This recording was already submitted. Each step needs its own recording.",
  hash_mismatch: "The upload did not arrive intact. Try again.",
  duration_out_of_range: "The recording is outside this step's allowed length.",
  wrong_network: `This invoice is for another network. Proba here pays only ${NET.label.toLowerCase()} (${NET.invoiceCurrency}) invoices.`,
  policy_breach: "This step is not allowed on Proba.",
  invoice_rejected: "Proba could not accept that invoice. Your wallet will issue a new one.",
  sponsor_disabled: "Sponsored onboarding is turned off on this server.",
  claim_expired: "This step's reservation expired. Start the step again.",
};

export function errorMessage(err: unknown): string {
  if (err instanceof ApiCallError) {
    if (err.status === 0 && err.code in COPY) return COPY[err.code]!;
    return COPY[err.code] ?? err.message;
  }
  if (err instanceof TypeError && /fetch|network/i.test(err.message)) return COPY.network!;
  if (err instanceof Error) return err.message;
  return "Something went wrong. Try again.";
}

export function errorCode(err: unknown): string | null {
  return err instanceof ApiCallError ? err.code : null;
}

export function isUnauthorized(err: unknown): boolean {
  return err instanceof ApiCallError && err.status === 401;
}
