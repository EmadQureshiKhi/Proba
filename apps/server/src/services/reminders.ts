/**
 * Reminders for people who closed Proba: work waiting for a builder's decision, money waiting for a wallet, a step whose
 * time is nearly over. Each rule finds what is waiting; `reminder` remembers what was sent, so nothing is sent twice for
 * the same news and a busy hour is one message, not twenty.
 *
 * Only accounts with a browser that asked for reminders are looked at.
 */
import { MarketFilters, MarketQuery, PLAY_DAYS, PLAY_TESTERS, REJECT_REASONS, inMarket, shannonsToUsd, type PushMessage, type RejectReason } from "@proba/shared";
import type { Ctx } from "../context.js";
import { sql } from "../db/index.js";
import type { Campaign } from "../db/types.js";
import type { Job } from "../workers/runner.js";
import { campaignSteps } from "./campaigns.js";
import { planOccurrence } from "./claims.js";
import { systemNow, type Now } from "./clock.js";
import { blockedFor } from "./devices.js";
import { openCampaigns, seenBy, withTagsNow } from "./market.js";
import { waitingForOperator } from "./moderation.js";
import { pausesOf } from "./pause.js";
import { isIdle, placesOf } from "./places.js";
import { playMoney, playRun, runOver } from "./play.js";
import { isDaily } from "./proofs.js";
import { appealRoute } from "./review.js";
import { notify } from "./push.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

interface Candidate {
  accountId: string;
  kind: string;
  /** What it is about; one thing is remembered once per kind. */
  ref: string;
  /** When this became news. A reminder already sent after it is enough. */
  since: Date;
  /** Never two about the same thing closer together than this. */
  gapMs: number;
  /** Worth nothing to the reader after this long. */
  ttlS: number;
  message: Omit<PushMessage, "tag">;
}

/** Something still waiting is news again after a day, three times at most. */
function again(first: Date, now: Date): Date {
  const times = Math.min(3, Math.floor((now.getTime() - first.getTime()) / DAY));
  return new Date(first.getTime() + times * DAY);
}

const count = (n: number, one: string, many = `${one}s`) => (n === 1 ? `1 ${one}` : `${n} ${many}`);

function inWords(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / MIN));
  if (minutes < 90) return count(minutes, "minute");
  return `${count(Math.round(minutes / 60), "hour")}`;
}

const ago = (now: Date, ms: number) => new Date(now.getTime() - ms);
const subscribed = sql<boolean>`EXISTS (SELECT 1 FROM push_subscription ps WHERE ps.account_id = a.id)`;

// ---------- For builders ----------

async function reviews(ctx: Ctx, now: Date): Promise<Candidate[]> {
  const rows = await ctx.db
    .selectFrom("submission as s")
    .innerJoin("campaign as c", "c.id", "s.campaign_id")
    .innerJoin("account as a", "a.id", "c.builder_id")
    .select(["c.id", "c.builder_id", "c.title", "c.clock_speed"])
    .select((eb) => [
      eb.fn.countAll<string>().as("n"),
      eb.fn.max("s.created_at").as("newest"),
      eb.fn.min("s.review_due_at").as("due"),
      sql<string>`count(*) FILTER (WHERE s.review_due_at <= ${new Date(now.getTime() + 6 * HOUR)})`.as("soon"),
    ])
    .where("s.status", "=", "pending_review")
    .where("s.review_due_at", "is not", null)
    .where(subscribed)
    .groupBy(["c.id", "c.builder_id", "c.title", "c.clock_speed"])
    .execute();
  return rows.flatMap((r): Candidate[] => {
    const url = `/build/${r.id}/review`;
    const news: Candidate = {
      accountId: r.builder_id,
      kind: "review",
      ref: r.id,
      since: r.newest,
      gapMs: 30 * MIN,
      ttlS: 12 * 3600,
      message: { title: `${count(Number(r.n), "step")} to review`, body: `${r.title}. Testers are paid when you approve.`, url },
    };
    // On the demo clock a review is over in a minute, so there is nothing to warn about.
    if (r.clock_speed > 1 || !r.due || Number(r.soon) === 0 || r.due <= now) return [news];
    const left = inWords(r.due.getTime() - now.getTime());
    return [
      news,
      {
        accountId: r.builder_id,
        kind: "review_due",
        ref: r.id,
        since: ago(r.due, 6 * HOUR),
        gapMs: 3 * HOUR,
        ttlS: Math.max(300, Math.floor((r.due.getTime() - now.getTime()) / 1000)),
        message: { title: `Decide within ${left}`, body: `${r.title}: ${count(Number(r.soon), "step is", "steps are")} approved and paid by itself if you do not look.`.replace("steps are approved and paid by itself", "steps are approved and paid by themselves"), url },
      },
    ];
  });
}

async function problems(ctx: Ctx): Promise<Candidate[]> {
  const rows = await ctx.db
    .selectFrom("app_problem as p")
    .innerJoin("campaign as c", "c.id", "p.campaign_id")
    .innerJoin("account as a", "a.id", "c.builder_id")
    .select(["c.id", "c.builder_id", "c.title"])
    .select((eb) => [eb.fn.count<string>("p.tester_id").distinct().as("n"), eb.fn.max("p.created_at").as("newest")])
    .where("p.resolved_at", "is", null)
    .where("c.status", "in", ["live", "closing"])
    .where(subscribed)
    .groupBy(["c.id", "c.builder_id", "c.title"])
    .execute();
  return rows.map((r) => ({
    accountId: r.builder_id,
    kind: "problem",
    ref: r.id,
    since: r.newest,
    gapMs: 30 * MIN,
    ttlS: 86_400,
    message: { title: Number(r.n) === 1 ? "A tester says your app isn't working" : `${r.n} testers say your app isn't working`, body: `${r.title}. See what they wrote, and pause the campaign if you need time.`, url: `/build/${r.id}` },
  }));
}

/** Money that moves only while the builder's own wallet is open. */
async function builderWallet(ctx: Ctx, now: Date): Promise<Candidate[]> {
  const waiting = await ctx.db
    .selectFrom("tranche as t")
    .innerJoin("campaign as c", "c.id", "t.campaign_id")
    .innerJoin("account as a", "a.id", "c.builder_id")
    .select(["c.id", "c.builder_id", "c.title", "t.status"])
    .select((eb) => eb.fn.min(sql<Date>`coalesce(t.settle_requested_at, t.created_at)`).as("first"))
    .where((eb) => eb.or([eb.and([eb("t.status", "=", "settling"), eb("t.settle_requested_at", "<=", ago(now, 5 * MIN))]), eb.and([eb("t.status", "=", "requested"), eb("t.invoice", "is not", null), eb("c.status", "=", "live"), eb("t.created_at", "<=", ago(now, 5 * MIN))])]))
    .where(subscribed)
    .groupBy(["c.id", "c.builder_id", "c.title", "t.status"])
    .execute();
  return waiting.map((r) => ({
    accountId: r.builder_id,
    kind: r.status === "settling" ? "wallet" : "fund",
    ref: r.id,
    since: again(r.first, now),
    gapMs: 20 * HOUR,
    ttlS: 86_400,
    message:
      r.status === "settling"
        ? { title: "Open Proba for a minute", body: `${r.title}: your wallet has to be open to pass on a payment your testers already got.`, url: `/build/${r.id}` }
        : { title: "Your campaign needs its next tranche", body: `${r.title}: new steps stop when the locked budget is used up.`, url: `/build/${r.id}/fund` },
  }));
}

async function endings(ctx: Ctx, now: Date): Promise<Candidate[]> {
  const rows = await ctx.db
    .selectFrom("campaign as c")
    .innerJoin("account as a", "a.id", "c.builder_id")
    .select(["c.id", "c.builder_id", "c.title", "c.closes_at", "c.paused_at", "c.ended_itself_at", "c.template", "c.demo"])
    // A long pause ends any campaign, also one without an end of its own.
    .where((eb) => eb.or([eb.and([eb("c.auto_end", "=", true), eb("c.status", "=", "live"), eb("c.paused_at", "is", null), eb("c.closes_at", "<=", new Date(now.getTime() + DAY))]), eb.and([eb("c.status", "=", "live"), eb("c.paused_at", "<=", ago(now, 2 * DAY))]), eb("c.ended_itself_at", ">", ago(now, DAY))]))
    .where(subscribed)
    .execute();
  return rows.flatMap((r): Candidate[] => ending(r, now));
}

function ending(r: Pick<Campaign, "id" | "builder_id" | "title" | "closes_at" | "paused_at" | "ended_itself_at" | "template" | "demo">, now: Date): Candidate[] {
  const base = { accountId: r.builder_id, ref: r.id, gapMs: DAY, ttlS: 43_200 };
  if (r.ended_itself_at) return [{ ...base, kind: "ended", since: r.ended_itself_at, message: { title: "Your campaign has ended", body: `${r.title}. What nobody used goes back to your wallet. Open Proba to receive it.`, url: `/build/${r.id}` } }];
  if (r.paused_at) return [{ ...base, kind: "pause_ending", since: new Date(r.paused_at.getTime() + 2 * DAY), message: { title: "Your paused campaign ends tomorrow", body: `${r.title}. Let it go on if the app works again.`, url: `/build/${r.id}` } }];
  // A Play run only stops taking new testers then.
  if (playRun(r)) return [];
  const at = r.closes_at!;
  return [{ ...base, kind: "ending", since: ago(at, DAY), message: { title: at <= now ? "Your campaign is ending" : `Your campaign ends in ${inWords(at.getTime() - now.getTime())}`, body: `${r.title}. Steps in progress get two more hours, and what nobody used comes back to you.`, url: `/build/${r.id}` } }];
}

// ---------- For testers ----------

/** Pay that waits for the payee's wallet: a tester's steps, or a builder's refund. */
async function money(ctx: Ctx, now: Date): Promise<Candidate[]> {
  const rows = await ctx.db
    .selectFrom("payout as p")
    .innerJoin("account as a", "a.id", "p.payee_account_id")
    .leftJoin("campaign as c", "c.id", "p.campaign_id")
    .select(["a.id", "a.role"])
    .select([sql<bigint>`sum(p.amount_shannons - p.deposit_shannons)::int8`.as("shannons"), sql<Date>`max(p.approved_at)`.as("newest"), sql<Date>`min(p.approved_at)`.as("first"), sql<string>`sum((p.amount_shannons - p.deposit_shannons) * coalesce(c.ckb_usd_rate, 0))`.as("worth")])
    .where("p.status", "in", ["needs_invoice", "waiting_payee"])
    .where("p.approved_at", "<=", ago(now, 3 * MIN))
    .where(subscribed)
    .groupBy(["a.id", "a.role"])
    .execute();
  return rows.map((r) => {
    const usd = shannonsToUsd(BigInt(Math.round(Number(r.worth))), 1);
    const amount = usd >= 0.01 ? `$${usd.toFixed(2)}` : `${Number(r.shannons / 1_000_000n) / 100} CKB`;
    const since = again(r.first, now);
    return {
      accountId: r.id,
      kind: "payout",
      ref: "wallet",
      since: r.newest > since ? r.newest : since,
      gapMs: 2 * HOUR,
      ttlS: 86_400,
      message: { title: `${amount} is waiting for you`, body: "Open Proba and unlock your wallet: it arrives in seconds.", url: r.role === "builder" ? "/wallet" : "/earnings" },
    };
  });
}

async function runningOut(ctx: Ctx, now: Date): Promise<Candidate[]> {
  const rows = await ctx.db
    .selectFrom("claim as k")
    .innerJoin("enrollment as e", "e.id", "k.enrollment_id")
    .innerJoin("account as a", "a.id", "e.tester_id")
    .innerJoin("step_def as s", "s.id", "k.step_def_id")
    .innerJoin("campaign as c", "c.id", "e.campaign_id")
    .select(["k.id", "k.expires_at", "a.id as account_id", "s.id as step_id", "s.title", "s.claim_window_s", "c.id as campaign_id"])
    .where("k.status", "=", "active")
    .where("k.frozen_left_ms", "is", null)
    .where("k.expires_at", ">", now)
    .where("k.expires_at", "<=", new Date(now.getTime() + 2 * HOUR))
    .where("e.status", "=", "active")
    .where(subscribed)
    .execute();
  return rows.flatMap((r): Candidate[] => {
    // A long step gets an earlier word than a short one.
    const warnMs = (r.claim_window_s ?? 7200) >= 6 * 3600 ? 2 * HOUR : 20 * MIN;
    const left = r.expires_at.getTime() - now.getTime();
    if ((r.claim_window_s ?? 7200) <= 1800 || left > warnMs) return [];
    // Named after the end, so a step that was started again is warned about again.
    return [
      {
        accountId: r.account_id,
        kind: "claim",
        ref: `${r.id}:${r.expires_at.getTime()}`,
        since: new Date(r.expires_at.getTime() - warnMs),
        gapMs: DAY,
        ttlS: Math.max(60, Math.floor(left / 1000)),
        message: { title: `${inWords(left)} left`, body: `Hand in "${r.title}" before the time runs out.`, url: `/tasks/${r.campaign_id}/${r.step_id}` },
      },
    ];
  });
}

async function rejections(ctx: Ctx, now: Date): Promise<Candidate[]> {
  const rows = await ctx.db
    .selectFrom("submission as s")
    .innerJoin("account as a", "a.id", "s.tester_id")
    .innerJoin("step_def as d", "d.id", "s.step_def_id")
    .leftJoin("appeal as p", "p.submission_id", "s.id")
    .select(["s.id", "a.id as account_id", "s.decided_at", "s.reason_code", "s.late_by_s", "d.title", "d.dispute_rule", "p.id as appeal_id"])
    .where("s.status", "=", "rejected")
    .where("s.decided_by", "in", ["builder", "operator", "reproduction"])
    .where("s.decided_at", ">", ago(now, DAY))
    .where(subscribed)
    .execute();
  return rows.map((r) => {
    const reason = REJECT_REASONS[r.reason_code as RejectReason] ?? "see the reason";
    const canAppeal = !r.appeal_id && (appealRoute(r.dispute_rule) !== null || r.late_by_s !== null);
    return {
      accountId: r.account_id,
      kind: r.appeal_id ? "appeal_lost" : "rejected",
      ref: r.id,
      since: r.decided_at!,
      gapMs: DAY,
      ttlS: 86_400,
      message: { title: `"${r.title}" was not approved`, body: `Reason: ${reason}.${canAppeal ? " You can appeal once, best within a day." : ""}`, url: "/submissions" },
    };
  });
}

const notBlocked = sql<boolean>`NOT ${blockedFor("c.builder_id", "e.tester_id")}`;

/** A place is about to go to somebody else, or it did. */
async function places(ctx: Ctx, now: Date): Promise<Candidate[]> {
  const [mine, lost] = await Promise.all([
    ctx.db
      .selectFrom("enrollment as e")
      .innerJoin("campaign as c", "c.id", "e.campaign_id")
      .innerJoin("account as a", "a.id", "e.tester_id")
      .select(["e.id", "e.campaign_id", "e.tester_id", "e.email_at", "c.title", "c.template", "c.demo"])
      .where("e.status", "=", "active")
      .where("c.status", "=", "live")
      .where("c.paused_at", "is", null)
      .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM submission s WHERE s.tester_id = e.tester_id AND s.campaign_id = e.campaign_id)`)
      .where(notBlocked)
      .where(subscribed)
      .execute(),
    ctx.db
      .selectFrom("enrollment as e")
      .innerJoin("campaign as c", "c.id", "e.campaign_id")
      .innerJoin("account as a", "a.id", "e.tester_id")
      .select(["e.id", "e.tester_id", "e.released_at", "c.title", "c.slug", "c.template", "c.demo"])
      .where("e.status", "=", "released")
      .where("e.released_at", ">", ago(now, DAY))
      .where("c.status", "=", "live")
      .where(notBlocked)
      .where(subscribed)
      .execute(),
  ]);
  const kept = new Map((await placesOf(ctx.db, [...new Set(mine.map((m) => m.campaign_id))], now)).map((p) => [p.enrollmentId, p]));
  return [
    ...mine.flatMap((m): Candidate[] => {
      const p = kept.get(m.id);
      const left = p?.keptUntil && !p.busy ? p.keptUntil.getTime() - now.getTime() : 0;
      if (left <= 0 || left > 4 * HOUR) return [];
      const until = p!.keptUntil!;
      return [{ accountId: m.tester_id, kind: "place", ref: `${m.id}:${until.getTime()}`, since: ago(until, 4 * HOUR), gapMs: DAY, ttlS: Math.floor(left / 1000), message: { title: `Your place is kept for ${inWords(left)}`, body: `${m.title}. ${playRun(m) ? (m.email_at ? "Join the test and hand in the first step to keep it." : "Give your Google account to keep it.") : "Start a step to keep it."}`, url: "/tasks" } }];
    }),
    ...(await Promise.all(
      lost.map(async (l) => {
        const over = playRun(l) ? await runOver(ctx.db, l.id, now) : null;
        return { accountId: l.tester_id, kind: "place_lost", ref: l.id, since: l.released_at!, gapMs: DAY, ttlS: 43_200, message: { title: "Your place went to somebody else", body: `${l.title}: ${over === "refused" ? "your first step was not approved. Other campaigns are open to you." : over ? "nothing was handed in for three days. Other campaigns are open to you." : "nothing was handed in for too long. You can join again while there is a place."}`, url: over ? "/campaigns" : `/c/${l.slug}` } };
      }),
    )),
  ];
}

/** The campaign goes on, or the builder says the app works again. */
async function backAgain(ctx: Ctx, now: Date): Promise<Candidate[]> {
  const [resumed, fixed] = await Promise.all([
    ctx.db
      .selectFrom("campaign_pause as p")
      .innerJoin("campaign as c", "c.id", "p.campaign_id")
      .innerJoin("enrollment as e", "e.campaign_id", "c.id")
      .innerJoin("account as a", "a.id", "e.tester_id")
      .select(["p.id", "p.ended_at", "a.id as account_id", "c.title"])
      .where("p.ended_at", ">", ago(now, DAY))
      // A pause of a few minutes is not worth a word.
      .where(sql<boolean>`p.ended_at - p.started_at > interval '10 minutes'`)
      .where("c.status", "=", "live")
      .where("c.paused_at", "is", null)
      .where("e.status", "=", "active")
      .where(subscribed)
      .execute(),
    ctx.db
      .selectFrom("app_problem as p")
      .innerJoin("campaign as c", "c.id", "p.campaign_id")
      .innerJoin("step_def as s", "s.id", "p.step_def_id")
      .innerJoin("account as a", "a.id", "p.tester_id")
      .select(["p.id", "p.resolved_at", "p.answer", "a.id as account_id", "s.id as step_id", "s.title", "c.id as campaign_id"])
      .where("p.resolved_at", ">", ago(now, DAY))
      .where("c.status", "in", ["live", "closing"])
      .where(subscribed)
      .execute(),
  ]);
  return [
    ...resumed.map((r) => ({ accountId: r.account_id, kind: "resumed", ref: r.id, since: r.ended_at!, gapMs: DAY, ttlS: 43_200, message: { title: "The campaign goes on", body: `${r.title}. The steps you had started kept their time.`, url: "/tasks" } })),
    ...fixed.map((r) => ({ accountId: r.account_id, kind: "fixed", ref: r.id, since: r.resolved_at!, gapMs: DAY, ttlS: 43_200, message: { title: "The builder answered you", body: r.answer ? `"${r.title}": ${r.answer}` : `"${r.title}" should work again. Try it once more.`, url: `/tasks/${r.campaign_id}/${r.step_id}` } })),
  ];
}

/** Steps done once a day: a new day is open. */
async function newDays(ctx: Ctx, now: Date): Promise<Candidate[]> {
  const rows = await ctx.db
    .selectFrom("enrollment as e")
    .innerJoin("campaign as c", "c.id", "e.campaign_id")
    .innerJoin("account as a", "a.id", "e.tester_id")
    .select(["e.id", "e.campaign_id", "a.id as account_id"])
    .where("e.status", "=", "active")
    .where("c.status", "=", "live")
    .where("c.clock_speed", "=", 1)
    .where("c.paused_at", "is", null)
    .where(subscribed)
    .where(sql<boolean>`EXISTS (SELECT 1 FROM step_def d WHERE d.campaign_id = c.id AND (d.daily OR d.kind = 'daily_open'))`)
    .execute();
  const out: Candidate[] = [];
  for (const e of rows) {
    const [campaign, steps, claims, pauses] = await Promise.all([
      ctx.db.selectFrom("campaign").selectAll().where("id", "=", e.campaign_id).executeTakeFirstOrThrow(),
      campaignSteps(ctx.db, e.campaign_id),
      ctx.db.selectFrom("claim").selectAll().where("enrollment_id", "=", e.id).execute(),
      pausesOf(ctx.db, e.campaign_id),
    ]);
    for (const step of steps.filter(isDaily)) {
      const mine = claims.filter((k) => k.step_def_id === step.id);
      const plan = planOccurrence(step, campaign, mine, now, undefined, pauses);
      const started = mine.some((k) => k.occurrence_key === plan.key);
      if (!mine.length || !plan.key || plan.blocked || started) continue;
      out.push({ accountId: e.account_id, kind: "day", ref: `${e.id}:${step.id}:${plan.key}`, since: now, gapMs: DAY, ttlS: 12 * 3600, message: { title: `Day ${plan.key.slice(1)} is open`, body: `"${step.title}" in ${campaign.title}.`, url: `/tasks/${campaign.id}/${step.id}` } });
    }
  }
  return out;
}

/** Google Play runs: who is waited for, on both sides. */
async function playRuns(ctx: Ctx, now: Date): Promise<Candidate[]> {
  const campaigns = await ctx.db
    .selectFrom("campaign as c")
    .selectAll()
    .where("c.template", "=", "play_pass")
    .where("c.demo", "=", false)
    .where("c.status", "=", "live")
    .where("c.paused_at", "is", null)
    .where(sql<boolean>`(EXISTS (SELECT 1 FROM push_subscription ps WHERE ps.account_id = c.builder_id) OR EXISTS (SELECT 1 FROM enrollment e JOIN push_subscription ps ON ps.account_id = e.tester_id WHERE e.campaign_id = c.id AND e.status = 'active'))`)
    .execute();
  const out: Candidate[] = [];
  for (const c of campaigns) {
    const places = await placesOf(ctx.db, [c.id], now);
    const url = `/build/${c.id}/play`;
    const toAdd = places.filter((p) => p.play!.standing.state === "to_add" && !p.play!.blocked);
    const newest = (at: number[]) => new Date(Math.max(...at));
    if (toAdd.length) {
      out.push({ accountId: c.builder_id, kind: "play_add", ref: c.id, since: again(newest(toAdd.map((p) => p.play!.facts.emailAt!)), now), gapMs: 3 * HOUR, ttlS: 43_200, message: { title: toAdd.length === 1 ? "A tester waits to be added to your test" : `${toAdd.length} testers wait to be added to your test`, body: `${c.title}. Put their Google accounts on the test's list in Play Console, then say so on Proba.`, url } });
    }
    const inTest = places.filter((p) => p.play!.facts.firstAt !== null && !isIdle(p, now));
    const gone = places.filter((p) => p.play!.facts.firstAt !== null && isIdle(p, now));
    if (gone.length) {
      const short = (await playMoney(ctx.db, c, now)).missing > 0n;
      out.push({ accountId: c.builder_id, kind: "play_away", ref: c.id, since: newest(gone.map((p) => p.keptUntil!.getTime())), gapMs: 12 * HOUR, ttlS: 86_400, message: { title: gone.length === 1 ? "A tester stopped coming" : `${gone.length} testers stopped coming`, body: `${c.title}: ${count(inTest.length, "tester is", "testers are")} in the test, and Google asks for ${PLAY_TESTERS}.${short ? " A replacement needs a little more budget." : ""}`, url } });
    }
    const done = inTest.map((p) => p.play!.facts.firstAt! + PLAY_DAYS * DAY).filter((at) => at <= now.getTime()).sort((a, b) => a - b);
    if (done.length >= PLAY_TESTERS) {
      out.push({ accountId: c.builder_id, kind: "play_done", ref: c.id, since: new Date(done[PLAY_TESTERS - 1]!), gapMs: 60 * DAY, ttlS: 86_400, message: { title: `${PLAY_TESTERS} testers have done their ${PLAY_DAYS} days`, body: `${c.title}. Apply for production in Play Console, then close the campaign: what is left comes back to you.`, url } });
    }
    for (const p of places) {
      const { facts, standing, shut, blocked } = p.play!;
      // Nothing they could start.
      if (shut || (blocked && standing.state !== "testing")) continue;
      if (standing.state === "invited") out.push({ accountId: p.testerId, kind: "play_added", ref: `${p.enrollmentId}:${facts.addedAt}`, since: new Date(facts.addedAt!), gapMs: DAY, ttlS: 86_400, message: { title: "You are on the test's list", body: `${c.title}. Join the test and open the app in the next two days to keep your place.`, url: "/tasks" } });
      // A day before the place goes: the last chance to keep the days in a row.
      const until = standing.state === "testing" && !p.busy ? (p.keptUntil?.getTime() ?? 0) : 0;
      if (until > now.getTime() && until - now.getTime() <= DAY) out.push({ accountId: p.testerId, kind: "play_keep", ref: `${p.enrollmentId}:${until}`, since: new Date(until - DAY), gapMs: DAY, ttlS: Math.floor((until - now.getTime()) / 1000), message: { title: "Open the app today to keep your place", body: `${c.title}: nothing came from you for two days, and Google counts days in a row.`, url: "/tasks" } });
    }
  }
  if (!out.length) return out;
  const asked = new Set((await ctx.db.selectFrom("push_subscription").select("account_id").where("account_id", "in", [...new Set(out.map((o) => o.accountId))]).execute()).map((r) => r.account_id));
  return out.filter((o) => asked.has(o.accountId));
}

/** A campaign opened that a tester asked to hear about. Proba's own practice campaigns are always there, so they are no news. */
async function newCampaigns(ctx: Ctx, now: Date): Promise<Candidate[]> {
  const watches = await ctx.db
    .selectFrom("market_watch as w")
    .innerJoin("account as a", "a.id", "w.account_id")
    .leftJoin("reminder as r", (j) => j.onRef("r.account_id", "=", "w.account_id").on("r.kind", "=", "market").on("r.ref", "=", "open"))
    .select(["w.account_id", "w.filters", "w.created_at", "r.sent_at"])
    .where(subscribed)
    .execute();
  if (!watches.length) return [];
  const fresh = (await openCampaigns(ctx.db, now)).filter((c) => !c.practice && c.newsAt > ago(now, DAY));
  const out: Candidate[] = [];
  for (const w of watches) {
    const heard = w.sent_at && w.sent_at > w.created_at ? w.sent_at : w.created_at;
    const news = fresh.filter((c) => c.newsAt > heard);
    if (!news.length) continue;
    const q = MarketQuery.parse(await withTagsNow(ctx.db, MarketFilters.parse(w.filters)));
    const mine = (await seenBy(ctx.db, news, w.account_id)).filter((c) => !c.joined && inMarket(c, q)).sort((a, b) => b.newsAt.getTime() - a.newsAt.getTime());
    const [one] = mine;
    if (!one) continue;
    const pay = `up to $${one.perTesterUsd.toFixed(2)}`;
    out.push({
      accountId: w.account_id,
      kind: "market",
      ref: "open",
      since: one.newsAt,
      gapMs: 4 * HOUR,
      ttlS: 86_400,
      message:
        mine.length === 1
          ? { title: "A new campaign is open", body: `${one.title}: ${pay}, ${count(one.slotsLeft, "place")} free.`, url: `/c/${one.slug}` }
          : { title: `${mine.length} new campaigns are open`, body: `${one.title}, ${pay}, and ${count(mine.length - 1, "more", "more")}.`, url: "/campaigns" },
    });
  }
  return out;
}

/** An operator took the campaign off the list, or closed it. */
async function takenDown(ctx: Ctx, now: Date): Promise<Candidate[]> {
  const rows = await ctx.db
    .selectFrom("campaign as c")
    .innerJoin("account as a", "a.id", "c.builder_id")
    .select(["c.id", "c.builder_id", "c.title", "c.hidden_at", "c.hidden_note", "c.stopped_at", "c.stopped_note"])
    .where((eb) => eb.or([eb("c.stopped_at", ">", ago(now, DAY)), eb.and([eb("c.hidden_at", ">", ago(now, DAY)), eb("c.status", "=", "live")])]))
    .where(subscribed)
    .execute();
  return rows.map((r) => {
    const stopped = r.stopped_at !== null;
    return { accountId: r.builder_id, kind: stopped ? "stopped" : "hidden", ref: r.id, since: (r.stopped_at ?? r.hidden_at)!, gapMs: HOUR, ttlS: 86_400, message: { title: stopped ? "Proba stopped your campaign" : "Proba took your campaign off the public list", body: `${r.title}: ${r.stopped_note ?? r.hidden_note}`, url: `/build/${r.id}` } };
  });
}

// ---------- For operators ----------

async function operators(ctx: Pick<Ctx, "db">, now: Date): Promise<Candidate[]> {
  const who = await ctx.db.selectFrom("account as a").select("a.id").where("a.role", "=", "operator").where(subscribed).execute();
  if (!who.length) return [];
  const [reports, appeals, alerts] = await Promise.all([
    waitingForOperator(ctx.db),
    ctx.db.selectFrom("appeal").select((eb) => [eb.fn.countAll<string>().as("n"), eb.fn.max("created_at").as("newest"), eb.fn.min("due_at").as("due")]).where("status", "=", "open").where("route", "=", "operator").executeTakeFirstOrThrow(),
    ctx.db.selectFrom("ops_alert").select(["kind", "message", "created_at"]).where("resolved_at", "is", null).orderBy("created_at", "desc").limit(20).execute(),
  ]);
  // One message per kind: a second thing that goes wrong is not hidden by the first.
  const kinds = [...new Map([...alerts].reverse().map((a) => [a.kind, a])).values()];
  return who.flatMap(({ id }): Candidate[] => [
    ...(Number(appeals.n) ? [{ accountId: id, kind: "appeals", ref: "open", since: appeals.newest, gapMs: HOUR, ttlS: 86_400, message: { title: `${count(Number(appeals.n), "appeal")} to decide`, body: "An appeal nobody decides in 48 hours goes to the tester.", url: "/ops/appeals" } }] : []),
    ...(reports.newest ? [{ accountId: id, kind: "reports", ref: "open", since: reports.newest, gapMs: HOUR, ttlS: 86_400, message: { title: `${count(reports.campaigns, "campaign")} to look at`, body: "Somebody reported it, or its builder changed what you asked for.", url: "/ops/campaigns" } }] : []),
    ...kinds.map((a) => ({ accountId: id, kind: "alert", ref: a.kind, since: again(a.created_at, now), gapMs: 6 * HOUR, ttlS: 86_400, message: { title: "Proba needs a look", body: a.message, url: "/ops" } })),
  ]);
}

// ---------- Sending ----------

/** Claim the right to send: false when it was sent already. Two servers, or a restart, cannot send it twice. */
async function first(ctx: Pick<Ctx, "db">, c: Candidate, now: Date): Promise<boolean> {
  const row = await ctx.db
    .insertInto("reminder")
    .values({ account_id: c.accountId, kind: c.kind, ref: c.ref, sent_at: now })
    .onConflict((oc) =>
      oc
        .columns(["account_id", "kind", "ref"])
        .doUpdateSet({ sent_at: now })
        .where("reminder.sent_at", "<", c.since)
        .where("reminder.sent_at", "<=", ago(now, c.gapMs)),
    )
    .returning("ref")
    .executeTakeFirst();
  return row !== undefined;
}

/** Accounts whose push service did not answer, and when to try again, so one that is down does not hold up the others. */
const unreachable = new Map<string, number>();
const TRY_AGAIN_MS = 10 * MIN;

export async function runReminders(ctx: Ctx, now: Date): Promise<number> {
  if (!ctx.push) return 0;
  if (!(await ctx.db.selectFrom("push_subscription").select("id").limit(1).executeTakeFirst())) return 0;
  for (const [id, at] of unreachable) if (at <= now.getTime()) unreachable.delete(id);
  const found = (await Promise.all([reviews(ctx, now), problems(ctx), builderWallet(ctx, now), endings(ctx, now), money(ctx, now), runningOut(ctx, now), rejections(ctx, now), places(ctx, now), backAgain(ctx, now), newDays(ctx, now), playRuns(ctx, now), newCampaigns(ctx, now), takenDown(ctx, now), operators(ctx, now)])).flat();
  const sent = await sendAll(ctx, found, now);
  await ctx.db.deleteFrom("reminder").where("sent_at", "<", ago(now, 60 * DAY)).execute();
  return sent;
}

/** Only what operators have to know, for a process that runs beside the API. */
export const remindOperators = async (ctx: Pick<Ctx, "db" | "push">, now: Date): Promise<number> => (ctx.push ? sendAll(ctx, await operators(ctx, now), now) : 0);

async function sendAll(ctx: Pick<Ctx, "db" | "push">, found: Candidate[], now: Date): Promise<number> {
  let sent = 0;
  for (const c of found) {
    if ((unreachable.get(c.accountId) ?? 0) > now.getTime()) continue;
    if (!(await first(ctx, c, now))) continue;
    const outcome = await notify(ctx, c.accountId, { ...c.message, tag: `${c.kind}:${c.ref}` }, c.ttlS);
    if (outcome === "delivered") sent++;
    // Nothing got out, so nothing was said: a later round tries again while it still matters.
    else if (outcome === "later") {
      unreachable.set(c.accountId, now.getTime() + TRY_AGAIN_MS);
      await ctx.db.deleteFrom("reminder").where("account_id", "=", c.accountId).where("kind", "=", c.kind).where("ref", "=", c.ref).execute();
    }
  }
  return sent;
}

export const remindersJob = (ctx: Ctx, opts: { now?: Now } = {}): Job => ({ name: "reminders", everyMs: 60_000, run: () => runReminders(ctx, (opts.now ?? systemNow)()) });
