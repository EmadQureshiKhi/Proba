/**
 * Pseudonymous tester references for public output. Stable per campaign, unlinkable across campaigns
 * without the account id. The public report shows "Tester 3f9a"; the ledger stores a longer reference.
 */
import { createHash } from "node:crypto";

function digest(campaignId: string, testerId: string): string {
  return createHash("sha256").update(`proba:tester:${campaignId}:${testerId}`).digest("hex");
}

/** 16 hex characters, for ledger data. */
export function testerRef(campaignId: string, testerId: string): string {
  return digest(campaignId, testerId).slice(0, 16);
}

/**
 * Labels for every tester of one campaign: 4 hex characters, lengthened only for testers whose
 * 4-character prefix collides, so labels on one report are always distinct.
 */
export function testerLabels(campaignId: string, testerIds: Iterable<string>): Map<string, string> {
  const full = new Map<string, string>();
  for (const id of testerIds) full.set(id, digest(campaignId, id));
  const out = new Map<string, string>();
  for (const [id, d] of full) {
    let len = 4;
    while (len < 16 && [...full].some(([other, od]) => other !== id && od.slice(0, len) === d.slice(0, len))) len += 2;
    out.set(id, `Tester ${d.slice(0, len)}`);
  }
  return out;
}
