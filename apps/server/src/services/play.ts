/**
 * The Google Play run (shared rules in packages/shared/src/play.ts): where each tester stands, what the locked budget still
 * owes them, and the Google accounts they gave.
 *
 * Money. Everybody in the run can earn every day they have left, so a new tester is taken only when the budget pays for
 * their whole run on top of that. A hold lasts 8 days at most and a run takes 14: what the testers can still earn is
 * collected at the hold's deadline instead of being let go, and comes back at the close as far as nobody earned it.
 *
 * Addresses are sealed, read only for the campaign's own builder and the tester, never logged and never in the ledger.
 */
import { TEMPLATES, isPlayRun, playDaysDone, playHoldsOpen, playOptInLink, playPackage, playReadyAt, playStanding, sameGoogleAccount, usdToShannons, type PlayFacts, type PlayOver, type PlayPlaceDto, type PlayRunDto, type PlayStanding, type TaskBlockedReason } from "@proba/shared";
import type { Ctx } from "../context.js";
import { sql, type Db, type Tx } from "../db/index.js";
import type { Account, Campaign, Claim, Enrollment, StepDef } from "../db/types.js";
import { conflict, notFound } from "../http/errors.js";
import { campaignBudget } from "./budget.js";
import { campaignDay } from "./clock.js";
import { blockedFor } from "./devices.js";
import { claimOpen, lateUntil } from "./late.js";
import { pausedMs, type Pause } from "./pause.js";
import { isDaily } from "./proofs.js";
import { testerLabels } from "./pseudonym.js";

const DAY_MS = 86_400_000;

/** Whether this is a Play run on the real clock. */
export const playRun = (c: Pick<Campaign, "template" | "demo">): boolean => isPlayRun(c);

// ---------- Where everybody stands ----------

export interface PlayPlace {
  enrollmentId: string;
  campaignId: string;
  testerId: string;
  facts: PlayFacts;
  /** By the times of the run alone. */
  standing: PlayStanding;
  /**
   * When somebody else may have the place, in milliseconds: the standing's time, or later while a step is running. Null
   * while it is theirs for good, or as long as things are as they are. The builder's page and joining both go by this.
   */
  keptUntil: number | null;
  /** The builder takes nothing new from them. */
  blocked: boolean;
  /** Their first step was refused for good, so their days cannot begin. */
  shut: boolean;
  /** After the last day to join: the campaign goes on for them. */
  holdsOpen: boolean;
  /** What they can still earn and nothing has set aside yet. */
  owed: bigint;
}

/** What one tester costs from the first step to the bonus. */
export function runCost(c: Pick<Campaign, "template" | "ckb_usd_rate">, steps: StepDef[]): bigint {
  return steps.reduce((a, s) => a + s.tester_payout_shannons * BigInt(s.max_per_tester), 0n) + (steps.some(isDaily) ? bonusOf(c) : 0n);
}
const bonusOf = (c: Pick<Campaign, "template" | "ckb_usd_rate">): bigint => usdToShannons(TEMPLATES[c.template].completionBonusUsd ?? 0, Number(c.ckb_usd_rate));

/** What a claim sets aside: the step's pay, and the bonus with the claim that would complete a tester's days. */
export async function reservationFor(tx: Tx, step: StepDef, campaign: Campaign, enrollmentId: string): Promise<bigint> {
  if (!isDaily(step)) return step.tester_payout_shannons;
  // Days still in review count too: they may all be approved by the time this one is.
  const counted = await tx
    .selectFrom("submission")
    .innerJoin("claim", "claim.id", "submission.claim_id")
    .select((eb) => eb.fn.countAll<string>().as("n"))
    .where("claim.enrollment_id", "=", enrollmentId)
    .where("submission.step_def_id", "=", step.id)
    .where("submission.status", "<>", "rejected")
    .executeTakeFirstOrThrow();
  return step.tester_payout_shannons + (Number(counted.n) === step.max_per_tester - 1 ? bonusOf(campaign) : 0n);
}

/** A hand-in that still counts: not rejected, or rejected and open to an appeal. */
const counts = (now: Date) => sql<boolean>`(s.status <> 'rejected' OR coalesce(s.appeal_until > ${now}, false))`;

/** Everybody with a place in these Play runs; other campaigns among the ids have no rows. */
export async function playPlaces(db: Db | Tx, campaignIds: string[], now: Date): Promise<PlayPlace[]> {
  if (!campaignIds.length) return [];
  const campaigns = await db.selectFrom("campaign").selectAll().where("id", "in", campaignIds).where("template", "=", "play_pass").where("demo", "=", false).execute();
  if (!campaigns.length) return [];
  const ids = campaigns.map((c) => c.id);
  const [{ rows }, steps, pauses, claims] = await Promise.all([
    sql<{ id: string; campaign_id: string; tester_id: string; active_since: Date; email_at: Date | null; added_at: Date | null; first_at: Date | null; last_at: Date | null; waiting: boolean; answered_at: Date | null; blocked: boolean }>`
      SELECT e.id, e.campaign_id, e.tester_id, e.active_since, e.email_at, e.added_at, h.first_at, h.last_at, ${blockedFor("c.builder_id", "e.tester_id")} AS blocked,
        EXISTS (SELECT 1 FROM app_problem p WHERE p.tester_id = e.tester_id AND p.campaign_id = e.campaign_id AND p.resolved_at IS NULL) AS waiting,
        (SELECT max(p.resolved_at) FROM app_problem p WHERE p.tester_id = e.tester_id AND p.campaign_id = e.campaign_id) AS answered_at
      FROM enrollment e JOIN campaign c ON c.id = e.campaign_id
      LEFT JOIN LATERAL (
        SELECT min(s.created_at) AS first_at, max(s.created_at) AS last_at FROM submission s JOIN claim k ON k.id = s.claim_id WHERE k.enrollment_id = e.id AND ${counts(now)}
      ) h ON true
      WHERE e.campaign_id = ANY(${ids}::uuid[]) AND e.status = 'active'`.execute(db),
    db.selectFrom("step_def").selectAll().where("campaign_id", "in", ids).orderBy("position").execute(),
    db.selectFrom("campaign_pause").select(["campaign_id", "started_at", "ended_at"]).where("campaign_id", "in", ids).orderBy("started_at").execute(),
    db
      .selectFrom("claim as k")
      .innerJoin("enrollment as e", "e.id", "k.enrollment_id")
      .leftJoin("submission as s", "s.claim_id", "k.id")
      .select(["k.id", "k.enrollment_id", "k.step_def_id", "k.status", "k.occurrence_key", "k.reserved_shannons", "k.created_at", "k.started_at", "k.expires_at", "k.wrong_answers", "s.status as decision", "s.appeal_until", "s.decided_at"])
      .where("e.campaign_id", "in", ids)
      .where("e.status", "=", "active")
      .execute(),
  ]);
  const bonuses = new Set((await db.selectFrom("payout").select(["campaign_id", "payee_account_id"]).where("campaign_id", "in", ids).where("kind", "=", "bonus").where("status", "<>", "failed_final").execute()).map((p) => `${p.campaign_id}:${p.payee_account_id}`));
  return rows.map((r): PlayPlace => {
    const c = campaigns.find((x) => x.id === r.campaign_id)!;
    const mySteps = steps.filter((s) => s.campaign_id === c.id);
    const mine = claims.filter((k) => k.enrollment_id === r.id);
    const myPauses = pauses.filter((p) => p.campaign_id === c.id);
    const daily = mySteps.find(isDaily);
    const begun = daily ? firstDay(mine.filter((k) => k.step_def_id === daily.id), myPauses, now) : null;
    const facts: PlayFacts = {
      since: r.active_since.getTime(),
      emailAt: r.email_at?.getTime() ?? null,
      addedAt: r.added_at?.getTime() ?? null,
      firstAt: r.first_at?.getTime() ?? null,
      lastAt: r.last_at?.getTime() ?? null,
      runEndsAt: begun && daily ? begun.getTime() + daily.max_per_tester * DAY_MS : null,
      // While it is paused nobody can be late, nor while the app did not work for them.
      resumedAt: myPauses.reduce<number | null>((m, p) => Math.max(m ?? 0, (p.ended_at ?? now).getTime()), r.answered_at?.getTime() ?? null),
    };
    const standing = playStanding(facts, now.getTime());
    const refused = (k: (typeof mine)[number]) => k.decision === "rejected" && !(k.appeal_until && k.appeal_until > now);
    // The first step refused for good: the days cannot begin any more.
    const first = mySteps[0]!;
    const tried = mine.filter((k) => k.step_def_id === first.id && k.status === "submitted");
    const shut = !begun && !isDaily(first) && tried.length >= first.max_per_tester && tried.every(refused);
    const running = mine.filter((k) => k.status === "active" && k.expires_at > now);
    const latest = (at: Array<Date | null>) => at.reduce((m, d) => Math.max(m, d?.getTime() ?? 0), 0);
    const late = (k: (typeof mine)[number]) => claimOpen(k, mySteps.find((s) => s.id === k.step_def_id)!, now) !== null;
    let keptUntil: number | null;
    if (shut) keptUntil = latest([...running.map((k) => k.expires_at), ...tried.map((k) => k.decided_at)]);
    // A blocked tester whose days have not begun finishes what is open, and that is all.
    else if (r.blocked && !begun) keptUntil = mine.some((k) => k.decision === "pending_review" || k.decision === "appealed") ? null : latest([r.active_since, ...mine.map((k) => k.appeal_until), ...mine.filter(late).map(lateUntil)]);
    else if (r.waiting && !r.blocked) keptUntil = null;
    else keptUntil = standing.keptUntil === null ? null : Math.max(standing.keptUntil, latest(running.map((k) => k.expires_at)));
    const canGoOn = !shut && !(r.blocked && !begun);
    // A step started when the place was over already is no reason to go on, or the campaign might never end.
    const holdsOpen = (canGoOn && playHoldsOpen(facts, now.getTime())) || running.some((k) => standing.keptUntil === null || k.started_at.getTime() <= standing.keptUntil);
    let owed = 0n;
    for (const s of shut ? [] : mySteps) {
      const on = mine.filter((k) => k.step_def_id === s.id);
      const running = on.filter((k) => k.status === "active");
      const used = on.filter((k) => k.status === "submitted");
      if (!isDaily(s)) {
        const left = Math.max(0, s.max_per_tester - used.length - running.length);
        // A blocked tester starts nothing new, but can still hand in late.
        owed += s.tester_payout_shannons * BigInt(r.blocked ? Math.min(left, on.filter((k) => k.status === "expired" && late(k)).length) : left);
        continue;
      }
      if (r.blocked && !on.length) continue;
      const day = begun ? campaignDay(begun, c.clock_speed, now) : 1;
      const today = on.some((k) => k.occurrence_key === `d${day}` && k.status !== "expired" && k.status !== "released");
      const left = Math.max(0, s.max_per_tester - day + (today ? 0 : 1));
      owed += s.tester_payout_shannons * BigInt(left);
      const good = used.filter((k) => !refused(k)).length;
      // The claim that completes the run has the bonus in what it reserves.
      const reserved = on.some((k) => (k.status === "active" || k.decision === "pending_review" || k.decision === "appealed" || (k.decision === "rejected" && k.appeal_until !== null)) && k.reserved_shannons > s.tester_payout_shannons);
      if (good + running.length + left >= s.max_per_tester && !reserved && !bonuses.has(`${c.id}:${r.tester_id}`)) owed += bonusOf(c);
    }
    return { enrollmentId: r.id, campaignId: r.campaign_id, testerId: r.tester_id, facts, standing, keptUntil, blocked: r.blocked, shut, holdsOpen, owed };
  });
}

/** When a tester's days began, moved on by the time the campaign was paused since. */
function firstDay(claims: Array<{ created_at: Date }>, pauses: Pause[], now: Date): Date | null {
  const first = claims.reduce<Date | null>((m, k) => (!m || k.created_at < m ? k.created_at : m), null);
  return first && new Date(first.getTime() + pausedMs(pauses, first, now));
}

/** Everybody who could still come back is owed their days, whoever else might take the place. */
export async function playOwed(db: Db | Tx, campaignId: string, now: Date): Promise<bigint> {
  return (await playPlaces(db, [campaignId], now)).reduce((a, p) => a + p.owed, 0n);
}

/** What the budget has left once everything promised is taken off. Read inside the transaction that changes either. */
export async function spareBudget(tx: Tx, c: Campaign, now: Date): Promise<bigint> {
  const { available } = await campaignBudget(tx, c.id);
  return c.status === "live" && playRun(c) ? available - (await playOwed(tx, c.id, now)) : available;
}

// ---------- What stops a step ----------

/**
 * The account first, then the builder's list, then the campaign's first step, which is joining the test. Days that have
 * begun go on whatever is decided about the first step later.
 */
export function playBlocked(standing: PlayStanding, step: StepDef, steps: StepDef[], claims: Array<Pick<Claim, "step_def_id" | "status">>, rejectedForGood: Set<string>): Extract<TaskBlockedReason, "email" | "not_added" | "earlier" | "earlier_rejected"> | null {
  if (standing.state === "needs_email") return "email";
  if (standing.state === "to_add") return "not_added";
  const first = [...steps].sort((a, b) => a.position - b.position)[0]!;
  if (step.id === first.id || isDaily(first)) return null;
  if (isDaily(step) && claims.some((k) => k.step_def_id === step.id)) return null;
  if (!claims.some((k) => k.step_def_id === first.id && k.status === "submitted")) return "earlier";
  return rejectedForGood.has(first.id) ? "earlier_rejected" : null;
}

/** Steps of this tester whose every hand-in was rejected, with nothing left to appeal. */
export async function rejectedForGood(db: Db | Tx, enrollmentId: string, now: Date): Promise<Set<string>> {
  const rows = await db
    .selectFrom("submission as s")
    .innerJoin("claim as k", "k.id", "s.claim_id")
    .select("s.step_def_id")
    .select(sql<boolean>`bool_and(NOT ${counts(now)})`.as("over"))
    .where("k.enrollment_id", "=", enrollmentId)
    .groupBy("s.step_def_id")
    .execute();
  return new Set(rows.filter((r) => r.over).map((r) => r.step_def_id));
}

export const PLAY_BLOCKED_WORDS: Record<"email" | "not_added" | "earlier" | "earlier_rejected", string> = {
  email: "Give the Google account you use on your phone first, so the builder can add you to the test.",
  not_added: "The builder has to add your Google account to the test first. This step opens when that is done.",
  earlier: "Hand in the first step first: it shows that you have joined the test.",
  earlier_rejected: "The builder did not approve your first step, so the daily step stays closed.",
};

/**
 * Why somebody whose place is gone cannot start again. away: their run had begun, and Google counts days in a row. refused:
 * the builder did not approve their first step. Null: they never began.
 */
export async function runOver(db: Db | Tx, enrollmentId: string, now: Date): Promise<PlayOver | null> {
  const claims = await db
    .selectFrom("claim as k")
    .innerJoin("step_def as d", "d.id", "k.step_def_id")
    .select(["k.status", "k.step_def_id", "d.daily", "d.kind", "d.position"])
    .where("k.enrollment_id", "=", enrollmentId)
    .orderBy("d.position")
    .execute();
  if (claims.some(isDaily)) return "away";
  const handedIn = claims.find((k) => k.status === "submitted");
  if (!handedIn) return null;
  return (await rejectedForGood(db, enrollmentId, now)).has(handedIn.step_def_id) ? "refused" : "away";
}
export const RUN_OVER_WORDS: Record<PlayOver, string> = {
  away: "You were away from this test for three days, so your place went to somebody else. Google counts 14 days in a row, so a run cannot be picked up again.",
  refused: "Your first step in this test was not approved, so you cannot start it again.",
};

/** After the last day to join, whether somebody's days, or the builder's part, are still open. */
export async function playStillRunning(db: Db | Tx, campaignId: string, now: Date): Promise<boolean> {
  return (await playPlaces(db, [campaignId], now)).some((p) => p.holdsOpen);
}

// ---------- Google accounts ----------

/** The tester's place in a Play run that is still open, locked. */
async function lockPlace(tx: Tx, c: Campaign | undefined, testerId: string): Promise<Enrollment> {
  if (!c || !playRun(c)) throw notFound("Campaign not found");
  const e = await tx.selectFrom("enrollment").selectAll().where("campaign_id", "=", c.id).where("tester_id", "=", testerId).forUpdate().executeTakeFirst();
  if (e?.status !== "active") throw conflict("not_joined", "Join this campaign first.");
  if (c.status !== "live") throw conflict("not_live", "This campaign is closed.");
  return e;
}

const started = async (db: Db | Tx, enrollmentId: string): Promise<boolean> =>
  Boolean(await db.selectFrom("claim").select("id").where("enrollment_id", "=", enrollmentId).where("status", "in", ["active", "submitted"]).limit(1).executeTakeFirst());

/** A tester gives, or corrects, the Google account they use on their phone. A new one has to be added to the test again. */
export async function giveEmail(ctx: Ctx, account: Pick<Account, "id">, campaignId: string, email: string, now: Date): Promise<void> {
  const lookup = ctx.box.mark("play-email", sameGoogleAccount(email));
  await ctx.db.transaction().execute(async (tx) => {
    const c = await tx.selectFrom("campaign").selectAll().where("id", "=", campaignId).forUpdate().executeTakeFirst();
    const e = await lockPlace(tx, c, account.id);
    const before = await tx.selectFrom("tester_email").select("sealed").where("enrollment_id", "=", e.id).executeTakeFirst();
    if (before && e.email_at && ctx.box.open(before.sealed).toString("utf8") === email) return;
    if (await started(tx, e.id)) throw conflict("play_started", "You have started testing with this Google account, so it stays.");
    const taken = await tx.selectFrom("tester_email").select("enrollment_id").where("campaign_id", "=", campaignId).where("lookup", "=", lookup).where("enrollment_id", "<>", e.id).executeTakeFirst();
    if (taken) throw conflict("email_taken", "Another tester of this campaign gave this Google account. Use the one on your own phone.");
    const values = { sealed: ctx.box.seal(Buffer.from(email, "utf8")), lookup };
    await tx
      .insertInto("tester_email")
      .values({ enrollment_id: e.id, campaign_id: campaignId, ...values })
      .onConflict((oc) => oc.column("enrollment_id").doUpdateSet(values))
      .execute();
    await tx.updateTable("enrollment").set({ email_at: now, added_at: null }).where("id", "=", e.id).execute();
  });
  ctx.bus.publish({ type: "campaign.updated", campaignId });
}

/** The address goes with the place. */
export async function forgetEmail(tx: Tx, enrollmentId: string): Promise<void> {
  await tx.deleteFrom("tester_email").where("enrollment_id", "=", enrollmentId).execute();
}

/**
 * The builder says these accounts are on the test's list, or takes it back. Each comes with the time its address was
 * given, so one the tester has corrected in the meantime is not taken for added.
 */
export async function markAdded(ctx: Ctx, campaignId: string, testers: Array<{ testerId: string; emailAt: string }>, added: boolean, now: Date): Promise<void> {
  await ctx.db.transaction().execute(async (tx) => {
    await tx.selectFrom("campaign").select("id").where("id", "=", campaignId).forUpdate().executeTakeFirstOrThrow();
    for (const t of testers) {
      const e = await tx.selectFrom("enrollment").selectAll().where("campaign_id", "=", campaignId).where("tester_id", "=", t.testerId).where("status", "=", "active").executeTakeFirst();
      if (!e?.email_at || e.email_at.getTime() !== new Date(t.emailAt).getTime() || Boolean(e.added_at) === added) continue;
      if (!added && (await started(tx, e.id))) continue;
      await tx.updateTable("enrollment").set({ added_at: added ? now : null }).where("id", "=", e.id).execute();
    }
  });
  ctx.bus.publish({ type: "campaign.updated", campaignId });
}

// ---------- What each side sees ----------

export async function ownPlayPlace(ctx: Pick<Ctx, "db" | "box">, c: Campaign, enrollment: Enrollment, { standing, keptUntil, shut }: PlayPlace): Promise<PlayPlaceDto> {
  const row = await ctx.db.selectFrom("tester_email").select("sealed").where("enrollment_id", "=", enrollment.id).executeTakeFirst();
  return {
    state: standing.state,
    email: row ? ctx.box.open(row.sealed).toString("utf8") : null,
    canChangeEmail: c.status === "live" && standing.day === 0 && !(await started(ctx.db, enrollment.id)),
    keptUntil: keptUntil === null ? null : new Date(keptUntil).toISOString(),
    shut,
    link: playPackage(c.app_url) ? playOptInLink(playPackage(c.app_url)!) : c.app_url,
  };
}

const isHeld = (p: PlayPlace, now: Date): boolean => p.keptUntil === null || p.keptUntil > now.getTime();

/**
 * What the budget covers, and what is missing: for the places still free, and for whoever is in the test if a hold was lost
 * or somebody came back whose money had gone on.
 */
export async function playMoney(db: Db | Tx, c: Campaign, now: Date, places?: PlayPlace[]): Promise<{ perRun: bigint; owed: bigint; covers: number; open: number; missing: bigint; waiting: bigint }> {
  const [steps, budget, all, asked] = await Promise.all([
    db.selectFrom("step_def").selectAll().where("campaign_id", "=", c.id).execute(),
    campaignBudget(db, c.id),
    places ?? playPlaces(db, [c.id], now),
    db.selectFrom("tranche").select((eb) => eb.fn.sum<string | null>("amount_shannons").as("n")).where("campaign_id", "=", c.id).where("status", "=", "requested").executeTakeFirst(),
  ]);
  const held = all.filter((p) => isHeld(p, now));
  const owed = held.reduce((a, p) => a + p.owed, 0n);
  const perRun = runCost(c, steps);
  const joining = c.status !== "live" || !c.closes_at || c.closes_at > now;
  const open = joining ? Math.max(0, c.tester_cap - held.length) : 0;
  const free = budget.available - owed;
  const covers = perRun > 0n && free > 0n ? Math.min(open, Number(free / perRun)) : 0;
  const requested = BigInt(asked?.n ?? 0);
  const over = BigInt(open) * perRun - free;
  const short = over > 0n ? over : 0n;
  const waiting = short < requested ? short : requested;
  return { perRun, owed, covers, open, missing: short - waiting, waiting };
}

/** The builder's page. `withEmails` only for the campaign's own builder. */
export async function playRunDto(ctx: Pick<Ctx, "db" | "box">, c: Campaign, withEmails: boolean, now: Date): Promise<PlayRunDto> {
  const [places, people, emails, opens, notes] = await Promise.all([
    playPlaces(ctx.db, [c.id], now),
    ctx.db.selectFrom("enrollment as e").innerJoin("account as a", "a.id", "e.tester_id").selectAll("e").select("a.display_name").where("e.campaign_id", "=", c.id).where("e.status", "<>", "removed").orderBy("e.active_since").execute(),
    withEmails ? ctx.db.selectFrom("tester_email").select(["enrollment_id", "sealed"]).where("campaign_id", "=", c.id).execute() : [],
    sql<{ enrollment_id: string; opens: string; first_at: Date | null; last_at: Date | null }>`
      SELECT k.enrollment_id, count(*) FILTER (WHERE d.daily AND ${counts(now)}) AS opens, min(s.created_at) FILTER (WHERE ${counts(now)}) AS first_at, max(s.created_at) FILTER (WHERE ${counts(now)}) AS last_at
      FROM submission s JOIN claim k ON k.id = s.claim_id JOIN step_def d ON d.id = s.step_def_id
      WHERE s.campaign_id = ${c.id} GROUP BY k.enrollment_id`.execute(ctx.db),
    sql<{ n: string }>`
      SELECT count(*) AS n FROM submission s, jsonb_array_elements(CASE WHEN jsonb_typeof(s.proofs) = 'array' THEN s.proofs ELSE '[]'::jsonb END) p
      WHERE s.campaign_id = ${c.id} AND ${counts(now)} AND p->>'type' = 'text' AND length(trim(coalesce(p->>'text', ''))) > 0`.execute(ctx.db),
  ]);
  const labels = testerLabels(c.id, people.map((p) => p.tester_id));
  const byPlace = new Map(places.map((p) => [p.enrollmentId, p]));
  const address = new Map(emails.map((e) => [e.enrollment_id, ctx.box.open(e.sealed).toString("utf8")]));
  const done = new Map(opens.rows.map((o) => [o.enrollment_id, o]));
  const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
  const testers = people.map((e): PlayRunDto["testers"][number] => {
    const p = byPlace.get(e.id);
    const o = done.get(e.id);
    const at = p ? now.getTime() : (e.released_at ?? now).getTime();
    const facts: PlayFacts = p?.facts ?? { since: e.active_since.getTime(), emailAt: e.email_at?.getTime() ?? null, addedAt: e.added_at?.getTime() ?? null, firstAt: o?.first_at?.getTime() ?? null, lastAt: o?.last_at?.getTime() ?? null, runEndsAt: null, resumedAt: null };
    const standing = p?.standing ?? playStanding(facts, at);
    return {
      testerId: e.tester_id,
      tester: labels.get(e.tester_id)!,
      displayName: e.display_name,
      email: address.get(e.id) ?? null,
      state: standing.state,
      place: !p ? "left" : isHeld(p, now) ? "held" : "away",
      blocked: p?.blocked ?? false,
      shut: p?.shut ?? false,
      joinedAt: e.active_since.toISOString(),
      emailAt: iso(facts.emailAt),
      addedAt: iso(facts.addedAt),
      optedInAt: iso(facts.firstAt),
      lastAt: iso(facts.lastAt),
      keptUntil: p ? iso(p.keptUntil) : null,
      day: standing.day,
      opens: Number(o?.opens ?? 0),
    };
  });
  const inTest = testers.filter((t) => t.place === "held" && t.optedInAt).map((t) => Date.parse(t.optedInAt!));
  const money = await playMoney(ctx.db, c, now, places);
  return {
    testers,
    inTest: inTest.length,
    finished: playDaysDone(inTest, now.getTime()),
    readyAt: iso(playReadyAt(inTest)),
    joinUntil: c.closes_at?.toISOString() ?? null,
    money: { perRunShannons: money.perRun.toString(), owedShannons: money.owed.toString(), covers: money.covers, open: money.open, missingShannons: money.missing.toString(), waitingShannons: money.waiting.toString() },
    facts: { opens: testers.reduce((a, t) => a + t.opens, 0), notes: Number(notes.rows[0]?.n ?? 0), optedIn: testers.filter((t) => t.optedInAt).length },
  };
}
