/**
 * A campaign's budget, computed from the database alone.
 *
 *   funded    = Received (locked) + Settled (or settling) tranches
 *   committed = step payouts that are not failed_final (paid or on their way)
 *   reserved  = claims in progress, and submitted claims whose submission is still undecided
 *   available = funded - committed - reserved      (what new claims may reserve)
 *   returned  = cancelled or expired tranches + refunds paid to the builder
 *   refunding = the builder's refund, queued but not paid yet
 */
import { sql } from "kysely";
import type { Db, Tx } from "../db/index.js";

export interface Budget {
  locked: bigint;
  settled: bigint;
  funded: bigint;
  paid: bigint;
  committed: bigint;
  reserved: bigint;
  returned: bigint;
  refunding: bigint;
  available: bigint;
}

export async function campaignBudget(db: Db | Tx, campaignId: string): Promise<Budget> {
  const r = await sql<{
    locked: bigint; settled: bigint; cancelled: bigint; paid: bigint; committed: bigint; refunds: bigint; refunding: bigint; reserved: bigint;
  }>`
    SELECT
      (SELECT coalesce(sum(amount_shannons), 0)::int8 FROM tranche WHERE campaign_id = ${campaignId} AND status = 'received') AS locked,
      (SELECT coalesce(sum(amount_shannons), 0)::int8 FROM tranche WHERE campaign_id = ${campaignId} AND status IN ('settled', 'settling')) AS settled,
      -- Only holds that actually locked money count as returned; an invoice the wallet never paid moved nothing.
      (SELECT coalesce(sum(amount_shannons), 0)::int8 FROM tranche WHERE campaign_id = ${campaignId} AND status IN ('cancelled', 'expired', 'failed') AND received_at IS NOT NULL) AS cancelled,
      (SELECT coalesce(sum(amount_shannons), 0)::int8 FROM payout WHERE campaign_id = ${campaignId} AND kind <> 'refund' AND status = 'paid') AS paid,
      (SELECT coalesce(sum(amount_shannons), 0)::int8 FROM payout WHERE campaign_id = ${campaignId} AND kind <> 'refund' AND status NOT IN ('failed_final')) AS committed,
      (SELECT coalesce(sum(amount_shannons), 0)::int8 FROM payout WHERE campaign_id = ${campaignId} AND kind = 'refund' AND status = 'paid') AS refunds,
      (SELECT coalesce(sum(amount_shannons), 0)::int8 FROM payout WHERE campaign_id = ${campaignId} AND kind = 'refund' AND status NOT IN ('paid', 'failed_final')) AS refunding,
      (SELECT coalesce(sum(c.reserved_shannons), 0)::int8
         FROM claim c
         JOIN enrollment e ON e.id = c.enrollment_id
         LEFT JOIN submission s ON s.claim_id = c.id
        WHERE e.campaign_id = ${campaignId}
          AND (c.status = 'active' OR (c.status = 'submitted' AND s.status IN ('pending_review', 'appealed')))) AS reserved
  `.execute(db);
  const row = r.rows[0]!;
  const funded = row.locked + row.settled;
  return {
    locked: row.locked,
    settled: row.settled,
    funded,
    paid: row.paid,
    committed: row.committed,
    reserved: row.reserved,
    returned: row.cancelled + row.refunds,
    refunding: row.refunding,
    // A refund leaves the funded budget: counting it as free as well as returned would count it twice.
    available: funded - row.committed - row.reserved - row.refunds - row.refunding,
  };
}
