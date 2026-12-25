/**
 * Places in a campaign. A tester who has handed in nothing keeps their place for a day after the last thing they did; then
 * it counts as free, and the next tester who joins a full campaign takes the one that has been idle the longest. Nothing is
 * taken away while nobody else wants it.
 *
 * An open report that the app does not work, a running step and a paused campaign all keep the place. A blocked tester's
 * place is free as soon as nothing of theirs is open, also after work was handed in. A rejection they can still appeal is
 * open: the campaign has money for one tester per place, so the place and the money for the appeal go together.
 *
 * A Google Play run has its own times (services/play.ts), since a tester who stops coming breaks the 14 days in a row. There
 * a place is free only as far as the locked budget pays for another whole run.
 */
import { PLACE_IDLE_S } from "@proba/shared";
import { sql, type Db, type Tx } from "../db/index.js";
import type { Campaign, StepDef } from "../db/types.js";
import { campaignBudgets } from "./budget.js";
import { blockedFor } from "./devices.js";
import { forgetEmail, playPlaces, playRun, runCost, type PlayPlace } from "./play.js";

interface PlaceRow {
  enrollmentId: string;
  campaignId: string;
  testerId: string;
  /** When somebody else may have it; null while it is theirs for good, or as long as things are as they are. */
  keptUntil: Date | null;
  /** A step is running right now. */
  busy: boolean;
  /** In a Google Play run. */
  play: PlayPlace | null;
}

export async function placesOf(db: Db | Tx, campaignIds: string[], now: Date): Promise<PlaceRow[]> {
  if (!campaignIds.length) return [];
  const { rows } = await sql<{ id: string; campaign_id: string; tester_id: string; joinable: boolean; handed_in: boolean; undecided: boolean; daily: boolean; waiting: boolean; blocked: boolean; busy: boolean; ended: Date | null; appeal_until: Date | null; last: Date }>`
    SELECT e.id, e.campaign_id, e.tester_id, k.busy, k.daily, k.ended,
      c.status = 'live' AND c.paused_at IS NULL AND NOT (c.auto_end AND c.closes_at IS NOT NULL AND c.closes_at <= ${now}) AS joinable,
      EXISTS (SELECT 1 FROM submission s WHERE s.tester_id = e.tester_id AND s.campaign_id = e.campaign_id) AS handed_in,
      EXISTS (SELECT 1 FROM submission s WHERE s.tester_id = e.tester_id AND s.campaign_id = e.campaign_id AND s.status IN ('pending_review', 'appealed')) AS undecided,
      (SELECT max(s.appeal_until) FROM submission s WHERE s.tester_id = e.tester_id AND s.campaign_id = e.campaign_id AND s.status = 'rejected') AS appeal_until,
      EXISTS (SELECT 1 FROM app_problem p WHERE p.tester_id = e.tester_id AND p.campaign_id = e.campaign_id AND p.resolved_at IS NULL) AS waiting,
      ${blockedFor("c.builder_id", "e.tester_id")} AS blocked,
      greatest(e.active_since, k.ended,
        (SELECT max(p.resolved_at) FROM app_problem p WHERE p.tester_id = e.tester_id AND p.campaign_id = e.campaign_id),
        (SELECT max(a.created_at) FROM app_confirmation a WHERE a.enrollment_id = e.id),
        (SELECT max(u.ended_at) FROM campaign_pause u WHERE u.campaign_id = e.campaign_id)) AS last
    FROM enrollment e
    JOIN campaign c ON c.id = e.campaign_id
    LEFT JOIN LATERAL (
      SELECT coalesce(bool_or(m.status = 'active' AND m.expires_at > ${now}), false) AS busy,
        coalesce(bool_or(m.days_end > ${now}), false) AS daily,
        -- A step given up, or closed after too many wrong answers, ended when that happened, not when its time would have.
        max(CASE WHEN m.status = 'active' THEN m.expires_at ELSE least(m.expires_at, ${now}) END) FILTER (WHERE m.status <> 'submitted') AS ended
      FROM (
        -- The days of a daily step run from its first start; the time the campaign was paused does not count.
        SELECT x.*, CASE WHEN d.daily OR d.kind = 'daily_open' THEN min(x.created_at) OVER (PARTITION BY x.step_def_id) + make_interval(secs => d.max_per_tester * 86400.0 / c.clock_speed)
          + coalesce((SELECT sum(u.ended_at - u.started_at) FROM campaign_pause u WHERE u.campaign_id = c.id), interval '0') END AS days_end
        FROM claim x JOIN step_def d ON d.id = x.step_def_id WHERE x.enrollment_id = e.id
      ) m
    ) k ON true
    WHERE e.campaign_id = ANY(${campaignIds}::uuid[]) AND e.status = 'active'`.execute(db);
  const play = new Map((await playPlaces(db, campaignIds, now)).map((p) => [p.enrollmentId, p]));
  const day = (from: Date) => new Date(from.getTime() + PLACE_IDLE_S * 1000);
  return rows.map((r) => {
    const inPlay = play.get(r.id) ?? null;
    let keptUntil: Date | null = null;
    // A place matters only while somebody could take it.
    if (r.joinable) {
      // A blocked tester can only finish what is running, hand it in late, wait for a decision, or go on with daily steps.
      if (r.blocked) keptUntil = r.undecided || r.daily ? null : new Date(Math.max(r.ended ? day(r.ended).getTime() : 0, r.appeal_until?.getTime() ?? 0));
      else if (inPlay) {
        const until = inPlay.standing.keptUntil;
        // A step that is running keeps the place until its time is over.
        keptUntil = until === null || r.waiting ? null : new Date(Math.max(until, r.busy ? r.ended!.getTime() : 0));
      } else if (!r.handed_in && !r.waiting) keptUntil = day(r.last);
    }
    return { enrollmentId: r.id, campaignId: r.campaign_id, testerId: r.tester_id, busy: r.busy, keptUntil, play: inPlay };
  });
}

export const isIdle = (p: PlaceRow, now: Date): boolean => p.keptUntil !== null && p.keptUntil <= now;

/** What a Play run needs besides the places themselves: its steps and what its budget has left. */
interface Room {
  steps: StepDef[];
  available: bigint;
}

/** Whole runs the budget pays for on top of what `held` can still earn. */
function runsPaidFor(c: Campaign, held: PlaceRow[], room: Room): number {
  const cost = runCost(c, room.steps);
  const free = room.available - held.reduce((a, p) => a + (p.play?.owed ?? 0n), 0n);
  return cost > 0n && free > 0n ? Number(free / cost) : 0;
}

export function freePlaces(c: Campaign, places: PlaceRow[], now: Date, room: Room): number {
  const held = places.filter((p) => p.campaignId === c.id && !isIdle(p, now));
  const free = Math.max(0, c.tester_cap - held.length);
  return playRun(c) ? Math.min(free, runsPaidFor(c, held, room)) : free;
}

/** freePlaces for campaigns whose steps and budgets the caller has not read. */
export async function freePlacesOf(db: Db | Tx, campaigns: Campaign[], now: Date): Promise<Map<string, number>> {
  if (!campaigns.length) return new Map();
  const ids = campaigns.map((c) => c.id);
  const [places, steps, budgets] = await Promise.all([placesOf(db, ids, now), db.selectFrom("step_def").selectAll().where("campaign_id", "in", ids).execute(), campaignBudgets(db, ids)]);
  return new Map(campaigns.map((c) => [c.id, freePlaces(c, places, now, { steps: steps.filter((s) => s.campaign_id === c.id), available: budgets.get(c.id)!.available })]));
}

/** Make room for one more tester; false when every place is in use, or the budget pays for no other. The caller holds the campaign row lock. */
export async function makeRoomInTx(tx: Tx, c: Campaign, now: Date): Promise<boolean> {
  const places = await placesOf(tx, [c.id], now);
  const idle = places.filter((p) => isIdle(p, now)).sort((a, b) => a.keptUntil!.getTime() - b.keptUntil!.getTime());
  const room: Room | null = playRun(c)
    ? { steps: await tx.selectFrom("step_def").selectAll().where("campaign_id", "=", c.id).execute(), available: (await campaignBudgets(tx, [c.id])).get(c.id)!.available }
    : null;
  // The longest idle go first, and only as many as it takes.
  for (let n = 0; n <= idle.length; n++) {
    const gone = new Set(idle.slice(0, n));
    const rest = places.filter((p) => !gone.has(p));
    if (rest.length >= c.tester_cap || (room && runsPaidFor(c, rest, room) < 1)) continue;
    for (const p of gone) await releaseInTx(tx, p.enrollmentId, now);
    return true;
  }
  return false;
}

async function releaseInTx(tx: Tx, enrollmentId: string, now: Date): Promise<void> {
  await tx.updateTable("enrollment").set({ status: "released", released_at: now }).where("id", "=", enrollmentId).execute();
  await forgetEmail(tx, enrollmentId);
}
