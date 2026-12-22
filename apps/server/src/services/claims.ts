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
import { MAX_WRONG_ANSWERS, TEMPLATES, type ReproductionTargetDto, type TaskBlockedReason, type TaskFeedDetailDto, type TaskFeedStepDto, usdToShannons } from "@proba/shared";
import type { Ctx } from "../context.js";
import type { Db, Tx } from "../db/index.js";
import type { Account, Campaign, Claim, Enrollment, StepDef } from "../db/types.js";
import { conflict, forbidden, notFound } from "../http/errors.js";
import { campaignBudget } from "./budget.js";
import { campaignSteps, isUuid, publicCampaignDto } from "./campaigns.js";
import { campaignDay, campaignDayEnd, claimExpiry } from "./clock.js";
import { attachEarly } from "./confirmations.js";
import { claimDto, stepDto } from "./dto.js";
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

export async function enroll(ctx: Ctx, account: Account, campaignId: string, meta: { ip: string | null; country: string | null }): Promise<{ enrollment: Enrollment; created: boolean }> {
  return ctx.db.transaction().execute(async (tx) => {
    const c = await tx.selectFrom("campaign").selectAll().where("id", "=", campaignId).forUpdate().executeTakeFirst();
    if (!c) throw notFound("Campaign not found");
    if (c.builder_id === account.id) throw forbidden("You cannot test your own campaign.");
    const existing = await tx.selectFrom("enrollment").selectAll().where("campaign_id", "=", c.id).where("tester_id", "=", account.id).executeTakeFirst();
    if (existing) {
      if (existing.status === "removed") throw forbidden("You were removed from this campaign.");
      return { enrollment: existing, created: false };
    }
    if (c.status !== "live") throw conflict("not_live", "This campaign is not taking testers.");
    const n = await tx
      .selectFrom("enrollment")
      .select((eb) => eb.fn.countAll<string>().as("n"))
      .where("campaign_id", "=", c.id)
      .where("status", "=", "active")
      .executeTakeFirstOrThrow();
    if (Number(n.n) >= c.tester_cap) throw conflict("campaign_full", "This campaign has all the testers it needs.");
    const enrollment = await tx
      .insertInto("enrollment")
      .values({ campaign_id: c.id, tester_id: account.id, ip: meta.ip, ip_country: meta.country })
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

const isLive = (c: Claim, now: Date) => c.status === "active" && c.expires_at.getTime() > now.getTime();

/**
 * Next occurrence for a non-reproduction step, from this tester's claims on it. A daily step's days run from
 * the tester's first open (their first claim on it): Play's rule is consecutive days per tester, so neither
 * joining late nor a slow wallet setup costs a day.
 */
export function planOccurrence(step: StepDef, campaign: Campaign, claims: Claim[], now: Date, requested?: string): OccurrencePlan {
  const submitted = new Set(claims.filter((c) => c.status === "submitted").map((c) => c.occurrence_key));
  const active = claims.find((c) => isLive(c, now));
  // Out of tries on a checked answer: that occurrence is closed to this tester.
  const spent = new Set(claims.filter((c) => c.status !== "submitted" && c.wrong_answers >= MAX_WRONG_ANSWERS).map((c) => c.occurrence_key));
  if (isDaily(step)) {
    const first = claims.reduce<Date | null>((m, c) => (m === null || c.created_at < m ? c.created_at : m), null);
    const dayOne = first ?? now;
    const day = campaignDay(dayOne, campaign.clock_speed, now);
    const dayEnd = campaignDayEnd(dayOne, campaign.clock_speed, day);
    if (day > step.max_per_tester && !active) return { key: null, remaining: 0, blocked: submitted.size >= step.max_per_tester ? "done" : "ended" };
    const key = `d${day}`;
    const doneToday = submitted.has(key);
    const remaining = step.max_per_tester - day + (doneToday ? 0 : 1);
    if (active) return { key: active.occurrence_key, remaining, blocked: null, dayEnd };
    if (doneToday) return { key: null, remaining, blocked: day >= step.max_per_tester ? "done" : "wait_next_day" };
    if (spent.has(key)) return { key: null, remaining: Math.max(0, remaining - 1), blocked: day >= step.max_per_tester ? "no_tries" : "wait_next_day" };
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

export async function createClaim(ctx: Ctx, account: Account, body: { stepId: string; occurrenceKey?: string; device?: "phone" | "desktop" }, now: Date): Promise<{ claim: Claim; created: boolean }> {
  const step = await ctx.db.selectFrom("step_def").selectAll().where("id", "=", body.stepId).executeTakeFirst();
  if (!step) throw notFound("Step not found");
  const enrollment = await ctx.db
    .selectFrom("enrollment")
    .selectAll()
    .where("campaign_id", "=", step.campaign_id)
    .where("tester_id", "=", account.id)
    .where("status", "=", "active")
    .executeTakeFirst();
  if (!enrollment) throw forbidden("Join this campaign first.");
  if (step.device !== "any" && body.device !== step.device) {
    throw conflict("wrong_device", step.device === "phone" ? "This step is for phones only. Open Proba on your phone to do it." : "This step is for computers only. Open Proba on a computer to do it.");
  }
  const res = await ctx.db.transaction().execute(async (tx) => {
    const c = await tx.selectFrom("campaign").selectAll().where("id", "=", step.campaign_id).forUpdate().executeTakeFirstOrThrow();
    // Free reservations of claims that ran out before reading the budget.
    await tx
      .updateTable("claim")
      .set({ status: "expired" })
      .where("status", "=", "active")
      .where("expires_at", "<=", now)
      .where("enrollment_id", "in", (eb) => eb.selectFrom("enrollment").select("id").where("campaign_id", "=", c.id))
      .execute();
    await tx.selectFrom("enrollment").select("id").where("id", "=", enrollment.id).forUpdate().execute();
    const mine = await tx.selectFrom("claim").selectAll().where("enrollment_id", "=", enrollment.id).where("step_def_id", "=", step.id).execute();
    const active = mine.find((x) => isLive(x, now));
    // A claim already running stays available while the campaign closes.
    if (active) return { claim: active, created: false, staleUploads: [] as string[] };
    if (c.status !== "live") throw conflict("not_live", "This campaign is not taking new steps.");

    let key: string;
    let expiresAt = claimExpiry(now, c.clock_speed, step.claim_window_s);
    if (step.kind === "reproduction") {
      const done = mine.filter((x) => x.status === "submitted").length;
      if (done >= step.max_per_tester) throw conflict("done", "You have done all the reproductions you can for this campaign.");
      const requested = body.occurrenceKey;
      if (requested !== undefined) {
        if (!isUuid(requested)) throw notFound("Bug not found");
        const bug = await tx.selectFrom("submission").select(["id", "tester_id", "campaign_id"]).where("id", "=", requested).forUpdate().executeTakeFirst();
        if (!bug || bug.campaign_id !== c.id) throw notFound("Bug not found");
        if (bug.tester_id === account.id) throw forbidden("You cannot reproduce your own bug.");
      }
      const targets = await reproductionTargets(tx, c.id, step.id, account.id, now);
      const target = requested !== undefined ? targets.find((t) => t.id === requested) : targets[0];
      if (!target) throw conflict("no_target", requested ? "This bug is not open for reproduction." : "No bug is waiting for a reproduction right now.");
      if (requested === undefined) await tx.selectFrom("submission").select("id").where("id", "=", target.id).forUpdate().execute();
      key = target.id;
    } else {
      const plan = planOccurrence(step, c, mine, now, body.occurrenceKey);
      if (plan.blocked === "done") throw conflict("done", "You have completed this step.");
      if (plan.blocked === "ended") throw conflict("ended", "Your days for this step are over.");
      if (plan.blocked === "no_tries") throw noTriesLeft();
      if (plan.blocked === "wait_next_day") throw conflict("wait_next_day", "You are done for today. Come back tomorrow for the next day.");
      key = plan.key!;
      if (body.occurrenceKey !== undefined && body.occurrenceKey !== key) throw conflict("wrong_occurrence", "That occurrence is not open.");
      if (plan.dayEnd && plan.dayEnd < expiresAt) expiresAt = plan.dayEnd;
    }

    const reserve = await reservationFor(tx, step, c, enrollment.id);
    const budget = await campaignBudget(tx, c.id);
    if (budget.available < reserve) throw conflict("budget_exhausted", "This campaign is full for now. Try again later.");

    const previous = mine.find((x) => x.occurrence_key === key);
    // An app may already have written this claim's code into an invoice the tester paid just before time ran out: a step
    // with its own proofs keeps its code, so that payment still counts when the tester starts again.
    const code = previous && step.proofs ? previous.session_code : await uniqueSessionCode(tx, c.id);
    const values = { reserved_shannons: reserve, session_code: code, status: "active" as const, expires_at: expiresAt };
    const claim = previous
      ? await tx.updateTable("claim").set(values).where("id", "=", previous.id).returningAll().executeTakeFirstOrThrow()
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
  const campaigns = await Promise.all(
    enrollments.map(async (e) => {
      const c = await ctx.db.selectFrom("campaign").selectAll().where("id", "=", e.campaign_id).executeTakeFirstOrThrow();
      const [steps, claims, confirmed, approved, budget, card] = await Promise.all([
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
        publicCampaignDto(ctx.db, c, account.id),
      ]);
      const cheapest = steps.reduce<bigint | null>((m, s) => (m === null || s.tester_payout_shannons < m ? s.tester_payout_shannons : m), null);
      const out: TaskFeedStepDto[] = [];
      for (const step of steps) {
        const mine = claims.filter((x) => x.step_def_id === step.id);
        const active = mine.find((x) => isLive(x, now)) ?? null;
        let blocked: TaskBlockedReason | null = null;
        let remaining: number;
        let next: string | null;
        let targets: ReproductionTargetDto[] | null = null;
        if (step.kind === "reproduction") {
          const open = await reproductionTargets(ctx.db, c.id, step.id, account.id, now);
          targets = open.map(targetDto);
          remaining = Math.max(0, step.max_per_tester - mine.filter((x) => x.status === "submitted").length);
          next = active?.occurrence_key ?? open[0]?.id ?? null;
          if (!active) blocked = remaining === 0 ? "done" : open.length === 0 ? "no_target" : null;
        } else {
          const plan = planOccurrence(step, c, mine, now);
          remaining = plan.remaining;
          next = plan.key;
          blocked = plan.blocked;
        }
        if (!active && blocked === null) {
          if (c.status !== "live") blocked = "not_live";
          else if (budget.available < step.tester_payout_shannons) blocked = cheapest !== null && budget.available < cheapest ? "campaign_full" : "budget";
        }
        out.push({
          step: stepDto(step),
          completed: Number(approved.find((a) => a.step_def_id === step.id)?.n ?? 0),
          remaining,
          activeClaim: active ? claimDto(active, confirmed.find((a) => a.claim_id === active.id)) : null,
          blocked,
          nextOccurrenceKey: blocked ? null : next,
          targets,
        });
      }
      return { campaign: card, steps: out };
    }),
  );
  return { campaigns };
}
