/**
 * Enrollment, claims and the tester's task feed.
 *
 * A claim reserves its step payout against the campaign's available budget. Claims lock the campaign row
 * FOR UPDATE, so concurrent claims are serialised and can never reserve more than is available.
 *
 * Occurrence keys: "once" for single steps, "n1".."nK" for repeatable steps, "d1".."d14" for daily opens by
 * campaign day (one per day), and the bug submission id for reproductions. A submitted claim uses its
 * occurrence for good; an expired or released claim is revived on the next claim of the same key.
 */
import { randomInt } from "node:crypto";
import { ACCOUNTS_PER_BROWSER, MAX_OPEN_STEPS, MAX_STARTS, MAX_WRONG_ANSWERS, START_AGAIN_S, TEMPLATES, type LostPlaceDto, type ReproductionTargetDto, type TaskBlockedReason, type TaskFeedDetailDto, type TaskFeedStepDto, tooFewApproved, usdToShannons } from "@proba/shared";
import type { Ctx } from "../context.js";
import { sql, type Db, type Tx } from "../db/index.js";
import type { Account, Campaign, Claim, Enrollment, StepDef } from "../db/types.js";
import { conflict, forbidden, notFound } from "../http/errors.js";
import { campaignBudget } from "./budget.js";
import { campaignSteps, isUuid, publicCampaignDto } from "./campaigns.js";
import { campaignDay, campaignDayEnd, claimExpiry, closeGraceEnd, realMs } from "./clock.js";
import { attachEarly } from "./confirmations.js";
import { othersInBrowser } from "./devices.js";
import { claimOpen, expireOverdue, lateUntil } from "./late.js";
import { pausedMs, pausesOf, type Pause } from "./pause.js";
import { claimDto, stepDto } from "./dto.js";
import { freePlacesOf, makeRoomInTx } from "./places.js";
import { PLAY_BLOCKED_WORDS, ownPlayPlace, playBlocked, playPlaces, playRun, rejectedForGood, runBroken } from "./play.js";
import { approvedSteps, blockedBy, isBlocked } from "./testers.js";
import { deleteUpload } from "./evidence.js";
import { isDaily, noTriesLeft } from "./proofs.js";

/** No 0/O, 1/I/L: readable on a phone recording. */
export const SESSION_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

export function newSessionCode(): string {
  return Array.from({ length: 6 }, () => SESSION_ALPHABET[randomInt(SESSION_ALPHABET.length)]).join("");
}

/** A code no other claim of this campaign has. The caller holds the campaign row lock, so two claims cannot pick one. */
async function uniqueSessionCode(tx: Tx, campaignId: string): Promise<string> {
  for (;;) {
    const code = newSessionCode();
    const taken = await tx
      .selectFrom("claim")
      .innerJoin("enrollment", "enrollment.id", "claim.enrollment_id")
      .select("claim.id")
      .where("enrollment.campaign_id", "=", campaignId)
      .where("claim.session_code", "=", code)
      .executeTakeFirst();
    if (!taken) return code;
  }
}

const COUNTRY_RE = /^[A-Z]{2}$/;
/** Cloudflare's "unknown" and "Tor" pseudo-countries. */
const NOT_A_COUNTRY = new Set(["XX", "T1"]);

export function countryFromHeader(v: string | string[] | undefined): string | null {
  const s = (Array.isArray(v) ? v[0] : v)?.trim().toUpperCase();
  return s && COUNTRY_RE.test(s) && !NOT_A_COUNTRY.has(s) ? s : null;
}

// ---------- Enrollment ----------

export async function enroll(ctx: Ctx, account: Account, campaignId: string, meta: { ip: string | null; country: string | null; now?: Date }): Promise<{ enrollment: Enrollment; created: boolean }> {
  const now = meta.now ?? new Date();
  return ctx.db.transaction().execute(async (tx) => {
    const c = await tx.selectFrom("campaign").selectAll().where("id", "=", campaignId).forUpdate().executeTakeFirst();
    if (!c) throw notFound("Campaign not found");
    if (c.builder_id === account.id) throw forbidden("You cannot test your own campaign.");
    const existing = await tx.selectFrom("enrollment").selectAll().where("campaign_id", "=", c.id).where("tester_id", "=", account.id).executeTakeFirst();
    if (existing?.status === "active") return { enrollment: existing, created: false };
    if (existing?.status === "removed") throw forbidden("You were removed from this campaign.");
    if (await isBlocked(tx, c.builder_id, account.id)) throw conflict("blocked", "This builder does not take you as a tester. Other campaigns are open to you.");
    if (c.status !== "live" || pastEnd(c, now)) throw conflict("not_live", "This campaign is not taking testers.");
    if (c.paused_at) throw conflict("paused", "The builder has paused this campaign. Come back when it goes on.");
    const allowed = ACCOUNTS_PER_BROWSER[ctx.env.PROBA_POLICY];
    if ((await othersInBrowser(tx, c.id, account.id)) >= allowed) {
      throw conflict("browser_limit", allowed === 1 ? "Another account used in this browser already joined this campaign. Each person tests it once." : `${allowed} accounts used in this browser already joined this campaign, which is the most it can have.`);
    }
    // Whoever had a place before met the builder's terms of that day.
    const tooFew = c.min_approved && !existing ? tooFewApproved(c.min_approved, await approvedSteps(tx, account.id)) : null;
    if (tooFew) throw conflict("too_few_approved", tooFew);
    if (existing && playRun(c) && (await runBroken(tx, existing.id))) throw conflict("run_over", "You were away from this test for three days, so your place went to somebody else. Google counts 14 days in a row, so a run cannot be picked up again.");
    if (!(await makeRoomInTx(tx, c, now))) throw conflict("campaign_full", "This campaign has all the testers it needs.");
    if (existing) {
      const again = await tx.updateTable("enrollment").set({ status: "active", active_since: now, released_at: null, email_at: null, added_at: null, ip: meta.ip, ip_country: meta.country }).where("id", "=", existing.id).returningAll().executeTakeFirstOrThrow();
      return { enrollment: again, created: true };
    }
    const enrollment = await tx
      .insertInto("enrollment")
      .values({ campaign_id: c.id, tester_id: account.id, ip: meta.ip, ip_country: meta.country, active_since: now })
      .returningAll()
      .executeTakeFirstOrThrow();
    return { enrollment, created: true };
  });
}

// ---------- Occurrences ----------

export interface OccurrencePlan {
  key: string | null;
  remaining: number;
  /** ended: a daily step whose days are over for this tester, with some days missed. */
  blocked: "done" | "wait_next_day" | "ended" | "no_tries" | null;
  /** Daily steps: when the occurrence's day ends (a claim never outlives it). */
  dayEnd?: Date;
}

/** Past the day it ends by itself: nobody new joins or starts, though it may still be finishing. */
const pastEnd = (c: Campaign, now: Date) => c.auto_end && c.closes_at !== null && c.closes_at.getTime() <= now.getTime();

/**
 * Tries of this step that ended without a hand-in and still count, and when a new one is possible if there were too many.
 * A day's step has its own tries, so the next day is never waited for longer than it takes to come; on the last day there
 * is none, which is `over`.
 */
function triesOf(step: StepDef, campaign: Campaign, mine: Claim[], plan: Pick<OccurrencePlan, "key" | "remaining" | "dayEnd">, fixedAt: Date | null, now: Date): { counted: Claim[]; left: number; again: Date | null; over: boolean } {
  const waitMs = realMs(campaign.clock_speed, START_AGAIN_S);
  const free = (c: Claim) => c.expires_at.getTime() + waitMs;
  // Elsewhere another number of the same step is not a way around the wait.
  const counted = mine
    .filter((c) => c.status !== "submitted" && (!isDaily(step) || c.occurrence_key === plan.key) && now.getTime() < free(c) && !(fixedAt && fixedAt > c.started_at))
    .sort((a, b) => a.expires_at.getTime() - b.expires_at.getTime());
  let used = counted.reduce((n, c) => n + c.starts, 0);
  const left = Math.max(0, MAX_STARTS - used);
  if (left > 0) return { counted, left, again: null, over: false };
  // The oldest tries stop counting first.
  const last = counted.find((c) => (used -= c.starts) < MAX_STARTS)!;
  const day = plan.dayEnd && plan.dayEnd.getTime() <= free(last) ? plan.dayEnd : null;
  return { counted, left, again: day ?? new Date(free(last)), over: day !== null && plan.remaining <= 1 };
}

/** Running steps of one tester over all campaigns; those of a paused campaign wait and do not count. */
async function openSteps(db: Db | Tx, testerId: string, now: Date): Promise<number> {
  const r = await db
    .selectFrom("claim")
    .innerJoin("enrollment", "enrollment.id", "claim.enrollment_id")
    .select((eb) => eb.fn.countAll<string>().as("n"))
    .where("enrollment.tester_id", "=", testerId)
    .where("claim.status", "=", "active")
    .where("claim.frozen_left_ms", "is", null)
    .where("claim.expires_at", ">", now)
    .executeTakeFirstOrThrow();
  return Number(r.n);
}

const isLive = (c: Claim, now: Date) => c.status === "active" && c.expires_at.getTime() > now.getTime();

/**
 * When a tester's days of a daily step began: their first open (their first claim on it). Play's rule is consecutive days
 * per tester, so neither joining late nor a slow wallet setup costs a day, and the time a campaign was paused does not count.
 */
function dayOneOf(claims: Claim[], now: Date, pauses: Pause[]): Date {
  const first = claims.reduce<Date | null>((m, c) => (m === null || c.created_at < m ? c.created_at : m), null);
  return first ? new Date(first.getTime() + pausedMs(pauses, first, now)) : now;
}
const dayKey = (day: number) => `d${day}`;

/** The occurrence of today, from this tester's claims on a daily step. */
export const todayKey = (claims: Claim[], clockSpeed: number, now: Date, pauses: Pause[]): string => dayKey(campaignDay(dayOneOf(claims, now, pauses), clockSpeed, now));

/** Next occurrence for a non-reproduction step, from this tester's claims on it. */
export function planOccurrence(step: StepDef, campaign: Campaign, claims: Claim[], now: Date, requested?: string, pauses: Pause[] = []): OccurrencePlan {
  const submitted = new Set(claims.filter((c) => c.status === "submitted").map((c) => c.occurrence_key));
  const active = claims.find((c) => isLive(c, now));
  // Out of tries on a checked answer: that occurrence is closed to this tester.
  const spent = new Set(claims.filter((c) => c.status !== "submitted" && c.wrong_answers >= MAX_WRONG_ANSWERS).map((c) => c.occurrence_key));
  if (isDaily(step)) {
    const dayOne = dayOneOf(claims, now, pauses);
    const day = campaignDay(dayOne, campaign.clock_speed, now);
    // A tester who starts late in a campaign with an end gets the days that are left.
    const endsAt = campaign.auto_end && !playRun(campaign) ? campaign.closes_at : null;
    const times = endsAt ? Math.min(step.max_per_tester, campaignDay(dayOne, campaign.clock_speed, new Date(endsAt.getTime() - 1))) : step.max_per_tester;
    const dayEnd = campaignDayEnd(dayOne, campaign.clock_speed, day);
    if (day > times && !active) return { key: null, remaining: 0, blocked: submitted.size >= times ? "done" : "ended" };
    const key = dayKey(day);
    const doneToday = submitted.has(key);
    const remaining = times - day + (doneToday ? 0 : 1);
    if (active) return { key: active.occurrence_key, remaining, blocked: null, dayEnd };
    if (doneToday) return { key: null, remaining, blocked: day >= times ? "done" : "wait_next_day" };
    if (spent.has(key)) return { key: null, remaining: Math.max(0, remaining - 1), blocked: day >= times ? "no_tries" : "wait_next_day" };
    return { key, remaining, blocked: null, dayEnd };
  }
  const keys = step.max_per_tester === 1 ? ["once"] : Array.from({ length: step.max_per_tester }, (_, i) => `n${i + 1}`);
  const free = keys.filter((k) => !submitted.has(k) && !spent.has(k));
  if (active) return { key: active.occurrence_key, remaining: free.length, blocked: null };
  if (free.length === 0) return { key: null, remaining: 0, blocked: spent.size > 0 ? "no_tries" : "done" };
  const key = requested && free.includes(requested) ? requested : free[0]!;
  return { key, remaining: free.length, blocked: null };
}

interface BugTarget {
  id: string;
  testerId: string;
  form: Record<string, unknown>;
  decidesAppeal: boolean;
}

/**
 * Bugs another tester may reproduce right now: pending review (an advisory reproduction for the builder)
 * or under an open reproduction appeal (the reproduction decides it), with no live reproduction claim and
 * no counted reproduction yet. Bugs by `testerId` are excluded.
 */
export async function reproductionTargets(db: Db | Tx, campaignId: string, reproStepId: string, testerId: string, now: Date): Promise<BugTarget[]> {
  const bugs = await db
    .selectFrom("submission as s")
    .innerJoin("step_def as sd", "sd.id", "s.step_def_id")
    .leftJoin("appeal as a", "a.submission_id", "s.id")
    .select(["s.id", "s.tester_id", "s.form", "s.status", "a.created_at as appeal_at", "a.route as appeal_route", "a.status as appeal_status"])
    .where("s.campaign_id", "=", campaignId)
    .where("sd.kind", "=", "bug_report")
    .where("s.tester_id", "<>", testerId)
    .where((eb) =>
      eb.or([
        eb("s.status", "=", "pending_review"),
        eb.and([eb("s.status", "=", "appealed"), eb("a.route", "=", "reproduction"), eb("a.status", "=", "open")]),
      ]),
    )
    .orderBy("s.created_at")
    .execute();
  if (bugs.length === 0) return [];
  const repro = await db
    .selectFrom("claim as c")
    .innerJoin("enrollment as e", "e.id", "c.enrollment_id")
    .leftJoin("submission as rs", "rs.claim_id", "c.id")
    .select(["c.occurrence_key", "c.status", "c.expires_at", "e.tester_id", "rs.created_at as sub_at", "rs.reason_code as sub_reason"])
    .where("c.step_def_id", "=", reproStepId)
    .where(
      "c.occurrence_key",
      "in",
      bugs.map((b) => b.id),
    )
    .execute();
  return bugs
    .filter((b) => {
      const mine = repro.filter((r) => r.occurrence_key === b.id);
      if (mine.some((r) => r.tester_id === testerId && r.status === "submitted")) return false;
      if (mine.some((r) => r.tester_id !== testerId && r.status === "active" && r.expires_at.getTime() > now.getTime())) return false;
      const counted = mine.some(
        (r) => r.status === "submitted" && r.sub_at !== null && r.sub_reason !== "duplicate_evidence" && (b.status !== "appealed" || (b.appeal_at !== null && r.sub_at >= b.appeal_at)),
      );
      return !counted;
    })
    .map((b) => ({ id: b.id, testerId: b.tester_id, form: b.form, decidesAppeal: b.status === "appealed" }));
}

const str = (v: unknown) => (typeof v === "string" ? v : "");

export function targetDto(t: BugTarget): ReproductionTargetDto {
  return { submissionId: t.id, title: str(t.form.title), steps: str(t.form.steps), expected: str(t.form.expected), actual: str(t.form.actual), device: str(t.form.device), decidesAppeal: t.decidesAppeal };
}

/** Shannons a claim reserves: the step payout, plus the completion bonus on the claim that would complete a Play pass. */
async function reservationFor(tx: Tx, step: StepDef, campaign: Campaign, enrollmentId: string): Promise<bigint> {
  const bonusUsd = TEMPLATES[campaign.template].completionBonusUsd;
  if (!isDaily(step) || !bonusUsd) return step.tester_payout_shannons;
  // Days still in review count too: they may all be approved by the time this one is.
  const counted = await tx
    .selectFrom("submission")
    .innerJoin("claim", "claim.id", "submission.claim_id")
    .select((eb) => eb.fn.countAll<string>().as("n"))
    .where("claim.enrollment_id", "=", enrollmentId)
    .where("submission.step_def_id", "=", step.id)
    .where("submission.status", "<>", "rejected")
    .executeTakeFirstOrThrow();
  const completing = Number(counted.n) === step.max_per_tester - 1;
  return step.tester_payout_shannons + (completing ? usdToShannons(bonusUsd, Number(campaign.ckb_usd_rate)) : 0n);
}

// ---------- Claims ----------

const placeLost = () => conflict("place_lost", "Your place went to somebody else, because nothing was handed in for too long.");

export async function createClaim(ctx: Ctx, account: Account, body: { stepId: string; occurrenceKey?: string; device?: "phone" | "desktop" }, now: Date): Promise<{ claim: Claim; created: boolean }> {
  const step = await ctx.db.selectFrom("step_def").selectAll().where("id", "=", body.stepId).executeTakeFirst();
  if (!step) throw notFound("Step not found");
  const enrollment = await ctx.db
    .selectFrom("enrollment")
    .selectAll()
    .where("campaign_id", "=", step.campaign_id)
    .where("tester_id", "=", account.id)
    .executeTakeFirst();
  if (enrollment?.status === "released") throw placeLost();
  if (enrollment?.status !== "active") throw forbidden("Join this campaign first.");
  if (step.device !== "any" && body.device !== step.device) {
    throw conflict("wrong_device", step.device === "phone" ? "This step is for phones only. Open Proba on your phone to do it." : "This step is for computers only. Open Proba on a computer to do it.");
  }
  const res = await ctx.db.transaction().execute(async (tx) => {
    const c = await tx.selectFrom("campaign").selectAll().where("id", "=", step.campaign_id).forUpdate().executeTakeFirstOrThrow();
    await expireOverdue(tx, c.id, now);
    const place = await tx.selectFrom("enrollment").select("status").where("id", "=", enrollment.id).forUpdate().executeTakeFirstOrThrow();
    if (place.status !== "active") throw placeLost();
    const mine = await tx.selectFrom("claim").selectAll().where("enrollment_id", "=", enrollment.id).where("step_def_id", "=", step.id).execute();
    const active = mine.find((x) => isLive(x, now));
    // A claim already running stays available while the campaign closes.
    if (active) return { claim: active, created: false, staleUploads: [] as string[] };
    if (c.status !== "live") throw conflict("not_live", "This campaign is not taking new steps.");
    if (c.paused_at) throw conflict("paused", "The builder has paused this campaign. You can start steps again when it goes on.");
    // Everybody who joined a Play run in time has all of their days; elsewhere nobody starts anything after the end.
    if (pastEnd(c, now) && !playRun(c)) throw conflict("not_live", "This campaign has ended, so no new steps start.");
    // What they began to do once a day goes on to its last day; anything else a blocked tester cannot start.
    if (!(isDaily(step) && mine.length > 0) && (await isBlocked(tx, c.builder_id, account.id))) throw conflict("blocked", "This builder takes no new steps from you. What you handed in is still decided and paid.");
    if (playRun(c)) {
      const [here] = (await playPlaces(tx, [c.id], now)).filter((p) => p.enrollmentId === enrollment.id);
      const [steps, claims] = await Promise.all([campaignSteps(tx, c.id), tx.selectFrom("claim").selectAll().where("enrollment_id", "=", enrollment.id).execute()]);
      const why = playBlocked(here!.standing, step, steps, claims, await rejectedForGood(tx, enrollment.id, now));
      if (why) throw conflict(`play_${why}`, PLAY_BLOCKED_WORDS[why]);
    }
    // Two campaigns do not lock each other, so the count of running steps has its own lock.
    await sql`SELECT pg_advisory_xact_lock(hashtext(${`tester:${account.id}`}))`.execute(tx);
    if ((await openSteps(tx, account.id, now)) >= MAX_OPEN_STEPS) throw conflict("too_many_open", `You have ${MAX_OPEN_STEPS} steps running. Hand one in or stop one first.`);

    let plan: Pick<OccurrencePlan, "key" | "remaining" | "dayEnd">;
    let expiresAt = claimExpiry(now, c.clock_speed, step.claim_window_s);
    if (step.kind === "reproduction") {
      const done = mine.filter((x) => x.status === "submitted").length;
      if (done >= step.max_per_tester) throw conflict("done", "You have done all the reproductions you can for this campaign.");
      const requested = body.occurrenceKey;
      if (requested !== undefined) {
        if (!isUuid(requested)) throw notFound("Bug not found");
        const bug = await tx.selectFrom("submission").select(["id", "tester_id", "campaign_id"]).where("id", "=", requested).executeTakeFirst();
        if (!bug || bug.campaign_id !== c.id) throw notFound("Bug not found");
        if (bug.tester_id === account.id) throw forbidden("You cannot reproduce your own bug.");
      }
      const targets = await reproductionTargets(tx, c.id, step.id, account.id, now);
      const target = requested !== undefined ? targets.find((t) => t.id === requested) : targets[0];
      if (!target) throw conflict("no_target", requested ? "This bug is not open for reproduction." : "No bug is waiting for a reproduction right now.");
      plan = { key: target.id, remaining: step.max_per_tester - done };
    } else {
      const next = planOccurrence(step, c, mine, now, body.occurrenceKey, await pausesOf(tx, c.id));
      plan = next;
      if (next.blocked === "done") throw conflict("done", "You have completed this step.");
      if (next.blocked === "ended") throw conflict("ended", "Your days for this step are over.");
      if (next.blocked === "no_tries") throw noTriesLeft();
      if (next.blocked === "wait_next_day") throw conflict("wait_next_day", "You are done for today. Come back tomorrow for the next day.");
      if (body.occurrenceKey !== undefined && body.occurrenceKey !== next.key) throw conflict("wrong_occurrence", "That occurrence is not open.");
      if (plan.dayEnd && plan.dayEnd < expiresAt) expiresAt = plan.dayEnd;
    }
    const key = plan.key!;
    const fixed = await tx.selectFrom("app_problem").select((eb) => eb.fn.max("resolved_at").as("at")).where("tester_id", "=", account.id).where("step_def_id", "=", step.id).executeTakeFirst();
    const tries = triesOf(step, c, mine, plan, fixed?.at ?? null, now);
    if (tries.over) throw conflict("ended", `You started this step ${MAX_STARTS} times today without handing it in, and today was its last day.`);
    if (tries.again) throw conflict("try_later", `You started this step ${MAX_STARTS} times without handing it in. Your tasks page shows when you can start it again.`, { at: tries.again.toISOString() });
    // The campaign's end cuts every step short, so the tester sees the real time from the start.
    if (c.auto_end && c.closes_at && !playRun(c)) {
      const last = closeGraceEnd(c.closes_at, c.clock_speed);
      if (last < expiresAt) expiresAt = last;
    }

    const reserve = await reservationFor(tx, step, c, enrollment.id);
    const budget = await campaignBudget(tx, c.id);
    if (budget.available < reserve) throw conflict("budget_exhausted", "This campaign is full for now. Try again later.");

    const previous = mine.find((x) => x.occurrence_key === key);
    // An app may already have written this claim's code into an invoice the tester paid just before time ran out: a step
    // with its own proofs keeps its code, so that payment still counts when the tester starts again.
    const code = previous && step.proofs ? previous.session_code : await uniqueSessionCode(tx, c.id);
    const values = { reserved_shannons: reserve, session_code: code, status: "active" as const, expires_at: expiresAt, frozen_left_ms: null, started_at: now, starts: 1 };
    const claim = previous
      ? await tx.updateTable("claim").set({ ...values, starts: tries.counted.includes(previous) ? previous.starts + 1 : 1 }).where("id", "=", previous.id).returningAll().executeTakeFirstOrThrow()
      : await tx.insertInto("claim").values({ enrollment_id: enrollment.id, step_def_id: step.id, occurrence_key: key, ...values }).returningAll().executeTakeFirstOrThrow();
    // A revived claim was never submitted, so its earlier uploads are abandoned: the new attempt starts clean.
    if (!previous) await attachEarly(tx, claim);
    const staleUploads = previous
      ? (await tx.selectFrom("evidence_upload").select("id").where("claim_id", "=", previous.id).where("deleted_at", "is", null).execute()).map((u) => u.id)
      : [];
    return { claim, created: true, staleUploads };
  });
  for (const id of res.staleUploads) await deleteUpload(ctx, id, "orphan", now);
  return { claim: res.claim, created: res.created };
}

/** Stop a running step: its money is free for others at once, and what was uploaded for it goes. It can be started again. */
export async function stopClaim(ctx: Ctx, account: Account, claimId: string, now: Date): Promise<Claim> {
  const { campaign } = await ownedClaim(ctx.db, account.id, claimId);
  const { claim, uploads } = await ctx.db.transaction().execute(async (tx) => {
    const locked = await tx.selectFrom("claim").selectAll().where("id", "=", claimId).forUpdate().executeTakeFirstOrThrow();
    if (!isLive(locked, now)) throw conflict("claim_not_active", locked.status === "submitted" ? "You already handed this step in." : "This step is not running any more.");
    const stopped = await tx.updateTable("claim").set({ status: "released", expires_at: now, frozen_left_ms: null }).where("id", "=", claimId).returningAll().executeTakeFirstOrThrow();
    const files = await tx.selectFrom("evidence_upload").select("id").where("claim_id", "=", claimId).where("deleted_at", "is", null).execute();
    return { claim: stopped, uploads: files.map((u) => u.id) };
  });
  for (const id of uploads) await deleteUpload(ctx, id, "orphan", now);
  ctx.bus.publish({ type: "campaign.updated", campaignId: campaign.id });
  return claim;
}

/** The claim with its enrollment, step and campaign, if it belongs to `testerId`. */
export async function ownedClaim(db: Db, testerId: string, claimId: string) {
  const claim = await db.selectFrom("claim").selectAll().where("id", "=", claimId).executeTakeFirst();
  if (!claim) throw notFound("Claim not found");
  const enrollment = await db.selectFrom("enrollment").selectAll().where("id", "=", claim.enrollment_id).executeTakeFirstOrThrow();
  if (enrollment.tester_id !== testerId) throw notFound("Claim not found");
  const [step, campaign] = await Promise.all([
    db.selectFrom("step_def").selectAll().where("id", "=", claim.step_def_id).executeTakeFirstOrThrow(),
    db.selectFrom("campaign").selectAll().where("id", "=", enrollment.campaign_id).executeTakeFirstOrThrow(),
  ]);
  return { claim, enrollment, step, campaign };
}

// ---------- Task feed ----------

export async function taskFeed(ctx: Ctx, account: Account, now: Date): Promise<TaskFeedDetailDto> {
  const enrollments = await ctx.db
    .selectFrom("enrollment")
    .innerJoin("campaign", "campaign.id", "enrollment.campaign_id")
    .selectAll("enrollment")
    .where("enrollment.tester_id", "=", account.id)
    .where("enrollment.status", "=", "active")
    .orderBy("enrollment.created_at", "desc")
    .execute();
  const running = await openSteps(ctx.db, account.id, now);
  const campaigns = await Promise.all(
    enrollments.map(async (e) => {
      const c = await ctx.db.selectFrom("campaign").selectAll().where("id", "=", e.campaign_id).executeTakeFirstOrThrow();
      const [steps, claims, confirmed, approved, budget, card, pauses, problems] = await Promise.all([
        campaignSteps(ctx.db, c.id),
        ctx.db.selectFrom("claim").selectAll().where("enrollment_id", "=", e.id).execute(),
        ctx.db.selectFrom("app_confirmation").selectAll().where("enrollment_id", "=", e.id).execute(),
        ctx.db
          .selectFrom("submission")
          .select(["step_def_id", (eb) => eb.fn.countAll<string>().as("n")])
          .where("campaign_id", "=", c.id)
          .where("tester_id", "=", account.id)
          .where("status", "=", "approved")
          .groupBy("step_def_id")
          .execute(),
        campaignBudget(ctx.db, c.id),
        publicCampaignDto(ctx.db, c, account, now),
        pausesOf(ctx.db, c.id),
        ctx.db.selectFrom("app_problem").selectAll().where("campaign_id", "=", c.id).where("tester_id", "=", account.id).orderBy("created_at", "desc").execute(),
      ]);
      const play = playRun(c) ? ((await playPlaces(ctx.db, [c.id], now)).find((p) => p.enrollmentId === e.id) ?? null) : null;
      const playRejected = play ? await rejectedForGood(ctx.db, e.id, now) : new Set<string>();
      const cheapest = steps.reduce<bigint | null>((m, s) => (m === null || s.tester_payout_shannons < m ? s.tester_payout_shannons : m), null);
      const out: TaskFeedStepDto[] = [];
      for (const step of steps) {
        const mine = claims.filter((x) => x.step_def_id === step.id);
        const active = mine.find((x) => isLive(x, now)) ?? null;
        let blocked: TaskBlockedReason | null = null;
        let remaining: number;
        let next: string | null;
        let dayEnd: Date | undefined;
        let targets: ReproductionTargetDto[] | null = null;
        let availableAt: string | null = null;
        if (step.kind === "reproduction") {
          const open = await reproductionTargets(ctx.db, c.id, step.id, account.id, now);
          targets = open.map(targetDto);
          remaining = Math.max(0, step.max_per_tester - mine.filter((x) => x.status === "submitted").length);
          next = active?.occurrence_key ?? open[0]?.id ?? null;
          if (!active) blocked = remaining === 0 ? "done" : open.length === 0 ? "no_target" : null;
        } else {
          const plan = planOccurrence(step, c, mine, now, undefined, pauses);
          remaining = plan.remaining;
          next = plan.key;
          blocked = plan.blocked;
          dayEnd = plan.dayEnd;
        }
        const fixedAt = problems.reduce<Date | null>((m, p) => (p.step_def_id === step.id && p.resolved_at && (!m || p.resolved_at > m) ? p.resolved_at : m), null);
        const tries = triesOf(step, c, mine, { key: next, remaining, dayEnd }, fixedAt, now);
        if (!active && blocked === null) {
          if (c.status !== "live" || (pastEnd(c, now) && !playRun(c))) blocked = "not_live";
          else if (c.paused_at) blocked = "paused";
          else if (card.place?.state === "blocked" && !(isDaily(step) && mine.length > 0)) blocked = "blocked";
          else if (play && (blocked = playBlocked(play.standing, step, steps, claims, playRejected))) {
            // Said on the page, with what to do about it.
          } else if (budget.available < step.tester_payout_shannons) blocked = cheapest !== null && budget.available < cheapest ? "campaign_full" : "budget";
          else {
            if (tries.over) blocked = "ended";
            else if (tries.again) {
              blocked = "try_later";
              availableAt = tries.again.toISOString();
            } else if (running >= MAX_OPEN_STEPS) blocked = "too_many_open";
          }
        }
        // Finished work whose time ran out, while there is still money for it.
        const last = active || c.finalizing_at || (c.status !== "live" && c.status !== "closing") ? undefined : mine.filter((x) => claimOpen(x, step, now) === "late").sort((a, b) => b.expires_at.getTime() - a.expires_at.getTime())[0];
        // Just run out, it is still counted as reserved, for this very step.
        const free = budget.available + (last?.status === "active" ? last.reserved_shannons : 0n);
        const problem = problems.find((p) => p.step_def_id === step.id);
        out.push({
          step: stepDto(step),
          completed: Number(approved.find((a) => a.step_def_id === step.id)?.n ?? 0),
          remaining,
          activeClaim: active ? claimDto(active, confirmed.find((a) => a.claim_id === active.id)) : null,
          blocked,
          nextOccurrenceKey: blocked ? null : next,
          availableAt,
          startsLeft: tries.left,
          targets,
          late: last && free >= step.tester_payout_shannons ? { claim: claimDto(last), until: lateEnd(c, last, now)?.toISOString() ?? null } : null,
          problem: problem ? { kind: problem.kind, note: problem.note, createdAt: problem.created_at.toISOString(), resolvedAt: problem.resolved_at?.toISOString() ?? null, answer: problem.answer } : null,
        });
      }
      return { campaign: card, steps: out, play: play ? await ownPlayPlace(ctx, c, e, play.standing) : null };
    }),
  );
  return { campaigns, lost: await lostPlaces(ctx.db, account.id, now) };
}

/** Until when late work counts for sure; null once the campaign ends as soon as nothing is open in it. */
function lateEnd(c: Campaign, claim: Claim, now: Date): Date | null {
  if (c.status !== "live" || (c.auto_end && c.closes_at && c.closes_at <= now)) return null;
  const until = lateUntil(claim);
  return c.auto_end && c.closes_at && c.closes_at < until ? c.closes_at : until;
}

/** Places that went to somebody else in the past week, in campaigns that still run. */
async function lostPlaces(db: Db, testerId: string, now: Date): Promise<LostPlaceDto[]> {
  const rows = await db
    .selectFrom("enrollment as e")
    .innerJoin("campaign as c", "c.id", "e.campaign_id")
    .selectAll("c")
    .select(["e.id as enrollment_id", "e.released_at"])
    .where("e.tester_id", "=", testerId)
    .where("e.status", "=", "released")
    .where("e.released_at", ">", new Date(now.getTime() - 7 * 86_400_000))
    .where("c.status", "=", "live")
    .where("c.paused_at", "is", null)
    .orderBy("e.released_at", "desc")
    .execute();
  if (!rows.length) return [];
  // A blocked tester cannot come back, so there is nothing to offer them.
  const blocked = await blockedBy(db, testerId);
  const open = rows.filter((r) => !blocked.has(r.builder_id));
  const free = await freePlacesOf(db, open, now);
  return Promise.all(open.map(async (r) => ({ campaignId: r.id, slug: r.slug, title: r.title, at: r.released_at!.toISOString(), slotsLeft: free.get(r.id)!, final: playRun(r) && (await runBroken(db, r.enrollment_id)) })));
}
