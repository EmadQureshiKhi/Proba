import { ApiCallError } from "./client";
import { NET } from "../lib/network";

/** Plain-language copy for the server's stable error codes; falls back to the server's message. */
const COPY: Record<string, string> = {
  network: "Proba could not be reached. Check your connection and try again.",
  unreadable: "Proba's server is restarting or busy. Wait a few seconds and try again.",
  unauthorized: "Your session ended. Sign in again; nothing you did is lost.",
  campaign_full: "Campaign full. Every tester slot is taken.",
  budget: "This campaign has no unreserved budget left right now. Try again later: a place frees up when a step is not finished in time.",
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
    return COPY[err.code] ?? err.message;
  }
  if (err instanceof TypeError && /fetch|network/i.test(err.message)) return COPY.network!;
  if (err instanceof Error && err.message) return err.message;
  return "That did not work, and the browser gave no reason. Reload the page and try again.";
}

export function errorCode(err: unknown): string | null {
  return err instanceof ApiCallError ? err.code : null;
}

export function isUnauthorized(err: unknown): boolean {
  return err instanceof ApiCallError && err.status === 401;
}
