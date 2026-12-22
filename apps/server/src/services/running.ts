/**
 * What happens to a campaign between publishing and closing: its builder pauses it, it ends by itself, and testers say
 * the app does not work.
 */
import { LATE_REVIEW_S, checkStepPolicy, type AppProblemDto, type ReportProblemBody } from "@proba/shared";
import type { Ctx } from "../context.js";
import type { Db, Tx } from "../db/index.js";
import type { Account, Campaign } from "../db/types.js";
import { badRequest, conflict } from "../http/errors.js";
import type { Job } from "../workers/runner.js";
import { campaignSteps, startClosingInTx } from "./campaigns.js";
import { claimOpen } from "./late.js";
import { ownedClaim } from "./claims.js";
import { CLOSE_GRACE_S, campaignDay, realMs, systemNow, type Now } from "./clock.js";
import { appendLedger } from "./ledger.js";
import { endPauseInTx, pauseEndsAt, pausedMs, pausesOf, startPauseInTx } from "./pause.js";
import { isDaily } from "./proofs.js";
import { testerLabels } from "./pseudonym.js";

/** Words a builder sends to testers follow the same line as the steps. */
export function assertWords(note: string | null): void {
  const v = checkStepPolicy({ note });
  if (v.length) throw badRequest("policy_breach", v[0]!.message, { violations: v });
}

// ---------- Pausing ----------

export async function pauseCampaign(ctx: Ctx, campaignId: string, note: string | null, now: Date): Promise<Campaign> {
  assertWords(note);
  const c = await ctx.db.transaction().execute(async (tx) => {
    const c = await tx.selectFrom("campaign").selectAll().where("id", "=", campaignId).forUpdate().executeTakeFirstOrThrow();
    if (c.status !== "live") throw conflict("not_live", "Only a live campaign can be paused.");
    // Pausing again changes what testers read, never how long the pause can last.
    if (c.paused_at) return tx.updateTable("campaign").set({ pause_note: note, updated_at: new Date() }).where("id", "=", c.id).returningAll().executeTakeFirstOrThrow();
    const paused = await startPauseInTx(tx, c, note, now);
    await appendLedger(tx, { campaignId, type: "campaign.paused", refId: campaignId, data: { note, endsAt: pauseEndsAt(now).toISOString() } });
    return paused;
  });
  ctx.bus.publish({ type: "campaign.updated", campaignId });
  return c;
}

export async function resumeCampaign(ctx: Ctx, campaignId: string, now: Date): Promise<Campaign> {
  const res = await ctx.db.transaction().execute(async (tx) => {
    const c = await tx.selectFrom("campaign").selectAll().where("id", "=", campaignId).forUpdate().executeTakeFirstOrThrow();
    if (c.status !== "live") throw conflict("not_live", "This campaign has ended, so it cannot go on.");
    if (!c.paused_at) return { campaign: c, changed: false };
    const on = await endPauseInTx(tx, c, now);
    const closesAt = await laterEnd(tx, c, now);
    const updated = closesAt ? await tx.updateTable("campaign").set({ closes_at: closesAt }).where("id", "=", c.id).returningAll().executeTakeFirstOrThrow() : on;
    await appendLedger(tx, {
      campaignId,
      type: "campaign.resumed",
      refId: campaignId,
      data: { pausedS: Math.round((now.getTime() - c.paused_at.getTime()) / 1000), closesAt: updated.auto_end ? (updated.closes_at?.toISOString() ?? null) : null },
    });
    return { campaign: updated, changed: true };
  });
  if (res.changed) ctx.bus.publish({ type: "campaign.updated", campaignId });
  return res.campaign;
}

/**
 * The end moves by as long as the pause took, as far as the locked budget allows: a hold cannot be made longer, and
 * everything handed in on the last day still needs its time to be decided. A Play pass renews its holds anyway.
 */
async function laterEnd(tx: Tx, c: Campaign, now: Date): Promise<Date | null> {
  if (!c.auto_end || !c.closes_at || !c.paused_at) return null;
  const wanted = c.closes_at.getTime() + (now.getTime() - c.paused_at.getTime());
  if (c.template === "play_pass") return new Date(wanted);
  const [hold, steps] = await Promise.all([
    tx.selectFrom("tranche").select((eb) => eb.fn.min("settle_deadline_at").as("at")).where("campaign_id", "=", c.id).where("status", "=", "received").executeTakeFirst(),
    campaignSteps(tx, c.id),
  ]);
  if (!hold?.at) return new Date(wanted);
  const reviewS = Math.max(LATE_REVIEW_S, ...steps.map((s) => s.timeout_s ?? 0));
  const latest = hold.at.getTime() - realMs(c.clock_speed, reviewS + CLOSE_GRACE_S);
  return new Date(Math.max(c.closes_at.getTime(), Math.min(wanted, latest)));
}

// ---------- Ending by itself ----------

/** Testers of a Play pass who are still opening the app every day finish their days after the campaign stopped taking new ones. */
async function daysStillRunning(tx: Tx, c: Campaign, now: Date): Promise<boolean> {
  if (c.template !== "play_pass") return false;
  const pauses = await pausesOf(tx, c.id);
  for (const step of (await campaignSteps(tx, c.id)).filter(isDaily)) {
    const rows = await tx
      .selectFrom("claim")
      .innerJoin("enrollment", "enrollment.id", "claim.enrollment_id")
      .select((eb) => [eb.fn.min("claim.created_at").as("first"), eb.fn.max("claim.created_at").as("last")])
      .where("claim.step_def_id", "=", step.id)
      .where("enrollment.status", "=", "active")
      .groupBy("claim.enrollment_id")
      .execute();
    for (const { first, last } of rows) {
      const dayOf = (at: Date) => campaignDay(new Date(first.getTime() + pausedMs(pauses, first, at)), c.clock_speed, at);
      // Somebody who stopped coming does not hold the campaign open.
      if (dayOf(now) <= step.max_per_tester && dayOf(now) - dayOf(last) <= 2) return true;
    }
  }
  return false;
}

/** End campaigns whose days are over, and those paused for as long as a pause can last. */
export async function endDueCampaigns(ctx: Ctx, now: Date): Promise<string[]> {
  const pausedSince = new Date(now.getTime() - (pauseEndsAt(now).getTime() - now.getTime()));
  const isDue = (c: Campaign) => c.status === "live" && (c.paused_at ? c.paused_at <= pausedSince : c.auto_end && c.closes_at !== null && c.closes_at <= now);
  const candidates = await ctx.db
    .selectFrom("campaign")
    .selectAll()
    .where("status", "=", "live")
    .where((eb) => eb.or([eb.and([eb("auto_end", "=", true), eb("paused_at", "is", null), eb("closes_at", "<=", now)]), eb("paused_at", "<=", pausedSince)]))
    .limit(100)
    .execute();
  const ended: string[] = [];
  for (const { id } of candidates.filter(isDue)) {
    const done = await ctx.db.transaction().execute(async (tx) => {
      const c = await tx.selectFrom("campaign").selectAll().where("id", "=", id).forUpdate().executeTakeFirstOrThrow();
      if (!isDue(c) || (!c.paused_at && (await daysStillRunning(tx, c, now)))) return false;
      await startClosingInTx(tx, c, now, c.paused_at ? "pause" : "schedule");
      return true;
    });
    if (!done) continue;
    ended.push(id);
    ctx.bus.publish({ type: "campaign.updated", campaignId: id });
  }
  return ended;
}

export const campaignEndsJob = (ctx: Ctx, opts: { now?: Now } = {}): Job => ({ name: "campaign-ends", everyMs: 15_000, run: () => endDueCampaigns(ctx, (opts.now ?? systemNow)()) });

// ---------- "The app isn't working" ----------

/** A tester's word about the app, on the step they are doing. Saying it again replaces what they said. */
export async function reportProblem(ctx: Ctx, account: Account, claimId: string, body: ReportProblemBody, now: Date): Promise<void> {
  const { claim, step, campaign } = await ownedClaim(ctx.db, account.id, claimId);
  if (campaign.status !== "live" && campaign.status !== "closing") throw conflict("not_live", "This campaign is closed.");
  if (!claimOpen(claim, step, now)) throw conflict("claim_not_active", "Start the step again first, then tell the builder what happens.");
  await ctx.db
    .insertInto("app_problem")
    .values({ campaign_id: campaign.id, step_def_id: step.id, tester_id: account.id, kind: body.kind, note: body.note, created_at: now })
    .onConflict((oc) => oc.columns(["step_def_id", "tester_id"]).where("resolved_at", "is", null).doUpdateSet({ kind: body.kind, note: body.note }))
    .execute();
  ctx.bus.publish({ type: "campaign.problem", campaignId: campaign.id, testerId: account.id });
}

export async function campaignProblems(db: Db, campaignId: string): Promise<AppProblemDto[]> {
  const rows = await db
    .selectFrom("app_problem as p")
    .innerJoin("step_def as s", "s.id", "p.step_def_id")
    .select(["p.id", "p.step_def_id", "s.title", "p.tester_id", "p.kind", "p.note", "p.created_at", "p.resolved_at"])
    .where("p.campaign_id", "=", campaignId)
    .orderBy("p.created_at", "desc")
    .limit(200)
    .execute();
  const testers = await db.selectFrom("enrollment").select("tester_id").where("campaign_id", "=", campaignId).execute();
  const labels = testerLabels(campaignId, testers.map((t) => t.tester_id));
  return rows.map((r) => ({
    id: r.id,
    stepId: r.step_def_id,
    stepTitle: r.title,
    tester: labels.get(r.tester_id) ?? "Tester",
    kind: r.kind,
    note: r.note,
    createdAt: r.created_at.toISOString(),
    resolvedAt: r.resolved_at?.toISOString() ?? null,
  }));
}

/** The builder says it works again, to everybody who said it did not. */
export async function resolveProblems(ctx: Ctx, campaignId: string, note: string | null, now: Date): Promise<number> {
  assertWords(note);
  const done = await ctx.db.updateTable("app_problem").set({ resolved_at: now, answer: note }).where("campaign_id", "=", campaignId).where("resolved_at", "is", null).returning("tester_id").execute();
  for (const testerId of new Set(done.map((d) => d.tester_id))) ctx.bus.publish({ type: "campaign.problem", campaignId, testerId });
  return done.length;
}
