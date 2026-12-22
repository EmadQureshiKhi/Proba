/**
 * A pause stops the clock for testers: a claim keeps the time it had left, and the days of a daily step do not run. While
 * a campaign is paused its claims are parked past the end of the longest pause, so nothing that reads `expires_at` has to
 * know about pauses.
 */
import { PAUSE_MAX_S, RESUME_MIN_S } from "@proba/shared";
import { sql, type Db, type Tx } from "../db/index.js";
import type { Campaign } from "../db/types.js";

/** Longer than the longest pause, so the job that ends the campaign always comes before the one that expires claims. */
const PARKED_EXTRA_MS = 3_600_000;

export interface Pause {
  started_at: Date;
  ended_at: Date | null;
}

export const pauseEndsAt = (pausedAt: Date): Date => new Date(pausedAt.getTime() + PAUSE_MAX_S * 1000);

/** Park every running claim. The caller holds the campaign row lock. */
export async function startPauseInTx(tx: Tx, c: Campaign, note: string | null, now: Date): Promise<Campaign> {
  await tx.insertInto("campaign_pause").values({ campaign_id: c.id, started_at: now }).execute();
  await sql`
    UPDATE claim SET frozen_left_ms = (extract(epoch FROM (expires_at - ${now}::timestamptz)) * 1000)::int, expires_at = ${new Date(pauseEndsAt(now).getTime() + PARKED_EXTRA_MS)}
     WHERE status = 'active' AND expires_at > ${now}
       AND enrollment_id IN (SELECT id FROM enrollment WHERE campaign_id = ${c.id})`.execute(tx);
  return tx.updateTable("campaign").set({ paused_at: now, pause_note: note, updated_at: new Date() }).where("id", "=", c.id).returningAll().executeTakeFirstOrThrow();
}

/** Let the clocks run again; running claims get at least half an hour. The caller holds the campaign row lock. */
export async function endPauseInTx(tx: Tx, c: Campaign, now: Date): Promise<Campaign> {
  if (!c.paused_at) return c;
  await tx.updateTable("campaign_pause").set({ ended_at: now }).where("campaign_id", "=", c.id).where("ended_at", "is", null).execute();
  await sql`
    UPDATE claim SET expires_at = ${now}::timestamptz + make_interval(secs => greatest(frozen_left_ms / 1000.0, ${RESUME_MIN_S})::float8), frozen_left_ms = NULL
     WHERE status = 'active' AND frozen_left_ms IS NOT NULL
       AND enrollment_id IN (SELECT id FROM enrollment WHERE campaign_id = ${c.id})`.execute(tx);
  return tx.updateTable("campaign").set({ paused_at: null, pause_note: null, updated_at: new Date() }).where("id", "=", c.id).returningAll().executeTakeFirstOrThrow();
}

export const pausesOf = (db: Db | Tx, campaignId: string): Promise<Pause[]> =>
  db.selectFrom("campaign_pause").select(["started_at", "ended_at"]).where("campaign_id", "=", campaignId).orderBy("started_at").execute();

/** Milliseconds of `pauses` between two instants. */
export function pausedMs(pauses: Pause[], from: Date, to: Date): number {
  return pauses.reduce((ms, p) => ms + Math.max(0, Math.min((p.ended_at ?? to).getTime(), to.getTime()) - Math.max(p.started_at.getTime(), from.getTime())), 0);
}
