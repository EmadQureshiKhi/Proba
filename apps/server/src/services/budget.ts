/**
 * A campaign's budget, computed from the database alone.
 *
 *   funded    = Received (locked) + Settled (or settling) tranches
 *   committed = step payouts that are not failed_final (paid or on their way)
 *   reserved  = claims in progress, and submitted claims whose submission is undecided or was just rejected and can
 *               still be appealed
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

/** The budgets of several campaigns, read in one statement. */
export async function campaignBudgets(db: Db | Tx, campaignIds: string[]): Promise<Map<string, Budget>> {
  if (!campaignIds.length) return new Map();
  const r = await sql<{
    id: string; locked: bigint; settled: bigint; cancelled: bigint; paid: bigint; committed: bigint; refunds: bigint; refunding: bigint; reserved: bigint;
  }>`
    SELECT k.id,
      (SELECT coalesce(sum(amount_shannons), 0)::int8 FROM tranche WHERE campaign_id = k.id AND status = 'received') AS locked,
      (SELECT coalesce(sum(amount_shannons), 0)::int8 FROM tranche WHERE campaign_id = k.id AND status IN ('settled', 'settling')) AS settled,
      -- Only holds that actually locked money count as returned; an invoice the wallet never paid moved nothing.
      (SELECT coalesce(sum(amount_shannons), 0)::int8 FROM tranche WHERE campaign_id = k.id AND status IN ('cancelled', 'expired', 'failed') AND received_at IS NOT NULL) AS cancelled,
      (SELECT coalesce(sum(amount_shannons), 0)::int8 FROM payout WHERE campaign_id = k.id AND kind <> 'refund' AND status = 'paid') AS paid,
      (SELECT coalesce(sum(amount_shannons), 0)::int8 FROM payout WHERE campaign_id = k.id AND kind <> 'refund' AND status NOT IN ('failed_final')) AS committed,
      (SELECT coalesce(sum(amount_shannons), 0)::int8 FROM payout WHERE campaign_id = k.id AND kind = 'refund' AND status = 'paid') AS refunds,
      (SELECT coalesce(sum(amount_shannons), 0)::int8 FROM payout WHERE campaign_id = k.id AND kind = 'refund' AND status NOT IN ('paid', 'failed_final')) AS refunding,
      (SELECT coalesce(sum(c.reserved_shannons), 0)::int8
         FROM claim c
         JOIN enrollment e ON e.id = c.enrollment_id
         LEFT JOIN submission s ON s.claim_id = c.id
        WHERE e.campaign_id = k.id
          AND (c.status = 'active' OR (c.status = 'submitted' AND (s.status IN ('pending_review', 'appealed') OR (s.status = 'rejected' AND s.appeal_until IS NOT NULL))))) AS reserved
      FROM campaign k WHERE k.id = ANY(${campaignIds}::uuid[])
  `.execute(db);
  return new Map(r.rows.map((row) => [row.id, budgetOf(row)]));
}

export async function campaignBudget(db: Db | Tx, campaignId: string): Promise<Budget> {
  return (await campaignBudgets(db, [campaignId])).get(campaignId)!;
}

function budgetOf(row: Record<"locked" | "settled" | "cancelled" | "paid" | "committed" | "refunds" | "refunding" | "reserved", bigint>): Budget {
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
