/**
 * Append-only, hash-chained ledger per campaign (and one platform chain for events with no campaign).
 * hash = sha256(prev_hash | seq | type | ref_id | canonical JSON of data). Anyone holding the export can
 * recompute the chain and detect an edited or deleted row.
 */
import { createHash } from "node:crypto";
import { sql, type Tx, type Db } from "../db/index.js";

export const GENESIS = "0".repeat(64);

export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_k, v) => {
    if (typeof v === "bigint") return v.toString();
    if (v && typeof v === "object" && !Array.isArray(v)) {
      return Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)));
    }
    return v;
  });
}

export function eventHash(prev: string, seq: number, type: string, refId: string | null, data: unknown): string {
  return createHash("sha256").update(`${prev}|${seq}|${type}|${refId ?? ""}|${canonicalJson(data)}`).digest("hex");
}

export async function appendLedger(
  tx: Tx,
  e: { campaignId: string | null; type: string; refId?: string | null; data?: Record<string, unknown> },
): Promise<{ seq: number; hash: string }> {
  const lockKey = e.campaignId ?? "platform";
  // The row below refers to the campaign, so writing it waits for whoever is changing that campaign. Waiting for them
  // before taking the ledger's own lock keeps one order everywhere: somebody who holds the campaign may want the ledger.
  if (e.campaignId) await tx.selectFrom("campaign").select("id").where("id", "=", e.campaignId).forKeyShare().execute();
  await sql`SELECT pg_advisory_xact_lock(hashtext(${`ledger:${lockKey}`}))`.execute(tx);
  const last = await tx
    .selectFrom("ledger_event")
    .select(["seq", "hash"])
    .where((eb) => (e.campaignId ? eb("campaign_id", "=", e.campaignId) : eb("campaign_id", "is", null)))
    .orderBy("seq", "desc")
    .limit(1)
    .executeTakeFirst();
  const seq = (last?.seq ?? 0) + 1;
  const prev = last?.hash ?? GENESIS;
  const data = JSON.parse(canonicalJson(e.data ?? {})) as Record<string, unknown>;
  const hash = eventHash(prev, seq, e.type, e.refId ?? null, data);
  await tx
    .insertInto("ledger_event")
    .values({ campaign_id: e.campaignId, seq, type: e.type, ref_id: e.refId ?? null, data: JSON.stringify(data), prev_hash: prev, hash })
    .execute();
  return { seq, hash };
}

/** Recompute a chain; returns the first broken seq, or null if the chain is intact. */
export async function verifyLedger(db: Db, campaignId: string | null): Promise<number | null> {
  const rows = await db
    .selectFrom("ledger_event")
    .select(["seq", "type", "ref_id", "data", "prev_hash", "hash"])
    .where((eb) => (campaignId ? eb("campaign_id", "=", campaignId) : eb("campaign_id", "is", null)))
    .orderBy("seq")
    .execute();
  let prev = GENESIS;
  for (const r of rows) {
    if (r.prev_hash !== prev || eventHash(prev, r.seq, r.type, r.ref_id, r.data) !== r.hash) return r.seq;
    prev = r.hash;
  }
  return null;
}
