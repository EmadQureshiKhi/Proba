/**
 * Public, read-only counters for the landing page: testers paid, steps approved, the median time from approval
 * to paid over Fiber, and how many countries approved testers come from (declared, else seen at enrolment). Totals only, never a row, a name or an id.
 * Computed at most once a minute per process, so the landing page cannot be used to load the database.
 */
import type { FastifyInstance } from "fastify";
import { sql } from "kysely";
import { STEP_RULES, type StatsDto } from "@proba/shared";
import type { Ctx } from "../../context.js";
import type { CampaignStatus } from "../../db/types.js";
import type { RouteModule } from "../app.js";
import { median } from "../../services/reports.js";

const TTL_MS = 60_000;
/** Payout kinds that pay for a step: everything but a builder's refund and the lab's probe payments. */
const STEP_PAYOUT_KINDS = ["base", "bonus", "repro_fee"] as const;

const round2 = (n: number) => Math.round(n * 100) / 100;
/** How many recent paid steps the landing page lists. */
const RECENT = 7;

export async function computeStats(ctx: Ctx): Promise<StatsDto> {
  const { db } = ctx;
  const [paid, approved, countries, recent, tranches] = await Promise.all([
    db
      .selectFrom("payout")
      .select(["payee_account_id", "approved_at", "paid_at", "deposit_shannons"])
      .where("status", "=", "paid")
      .where("paid_at", "is not", null)
      .where("campaign_id", "is not", null)
      .where("kind", "in", STEP_PAYOUT_KINDS)
      .execute(),
    db.selectFrom("submission").select((eb) => eb.fn.countAll<string>().as("n")).where("status", "=", "approved").executeTakeFirstOrThrow(),
    // A tester's declared country, else the country their enrolment came from (the same two the public report shows).
    db
      .selectFrom("submission")
      .innerJoin("account", "account.id", "submission.tester_id")
      .leftJoin("enrollment", (j) => j.onRef("enrollment.tester_id", "=", "submission.tester_id").onRef("enrollment.campaign_id", "=", "submission.campaign_id"))
      .select(sql<string>`count(distinct coalesce(account.country_declared, enrollment.ip_country))`.as("n"))
      .where("submission.status", "=", "approved")
      .executeTakeFirstOrThrow(),
    db
      .selectFrom("payout")
      .innerJoin("campaign", "campaign.id", "payout.campaign_id")
      .innerJoin("submission", "submission.id", "payout.submission_id")
      .innerJoin("step_def", "step_def.id", "submission.step_def_id")
      .select(["payout.paid_at", "payout.approved_at", "payout.amount_shannons", "payout.payment_hash", "payout.deposit_shannons", "step_def.title as step_title", "campaign.title as campaign_title", "campaign.slug", "campaign.listed", "campaign.status", "campaign.hidden_at", "campaign.stopped_at", "step_def.kind"])
      .where("payout.status", "=", "paid")
      .where("payout.paid_at", "is not", null)
      .where("payout.kind", "in", STEP_PAYOUT_KINDS)
      .where("campaign.published_at", "is not", null)
      .orderBy("payout.paid_at", "desc")
      .limit(RECENT)
      .execute(),
    db.selectFrom("tranche").select(["status", (eb) => eb.fn.sum<string>("amount_shannons").as("total")]).groupBy("status").execute(),
  ]);
  // The same delay the public report's median uses: approval to paid, per payout paid over Fiber. A mainnet payout
  // that also paid the tester's first deposit waited for an on-chain transaction, so it counts as a tester paid
  // but not in the Fiber payout time.
  const delays = paid.filter((p) => BigInt(p.deposit_shannons) === 0n).map((p) => (p.paid_at!.getTime() - p.approved_at.getTime()) / 1000);
  const med = median(delays);
  const sum = (...statuses: string[]) => tranches.filter((t) => statuses.includes(t.status)).reduce((a, t) => a + BigInt(t.total ?? 0), 0n).toString();
  return {
    testersPaid: new Set(paid.map((p) => p.payee_account_id).filter((id): id is string => id !== null)).size,
    stepsApproved: Number(approved.n),
    medianPayoutSeconds: med === null ? null : round2(med),
    countries: Number(countries.n),
    network: ctx.env.PROBA_NETWORK,
    recent: recent.map((r) => ({
      paidAt: r.paid_at!.toISOString(),
      // The builder's own words can name the app, so a campaign that is not named here shows the kind of step instead.
      stepTitle: known(r) ? r.step_title : STEP_RULES[r.kind].label,
      campaignTitle: known(r) ? r.campaign_title : null,
      reportSlug: known(r) ? r.slug : null,
      amountShannons: BigInt(r.amount_shannons).toString(),
      seconds: round2((r.paid_at!.getTime() - r.approved_at.getTime()) / 1000),
      paymentHash: r.payment_hash,
      viaDeposit: BigInt(r.deposit_shannons) > 0n,
    })),
    budget: { lockedShannons: sum("received", "settling"), settledShannons: sum("settled"), returnedShannons: sum("cancelled", "expired") },
  };
}

/** Whether this public list may name a campaign: not one shared by link only while it runs, nor one an operator took down. */
const known = (c: { listed: boolean; status: CampaignStatus; hidden_at: Date | null; stopped_at: Date | null }) => !c.hidden_at && !c.stopped_at && (c.listed || c.status === "closed");

/** `now` is injectable so tests can move past the cache without waiting. */
export function statsRoutesWith(opts: { now?: () => number; ttlMs?: number } = {}): RouteModule {
  const now = opts.now ?? Date.now;
  const ttl = opts.ttlMs ?? TTL_MS;
  return (app: FastifyInstance, ctx: Ctx) => {
    let cached: { at: number; value: Promise<StatsDto> } | null = null;
    app.get("/api/stats", async (_req, reply) => {
      const t = now();
      if (!cached || t - cached.at >= ttl) {
        const value = computeStats(ctx);
        cached = { at: t, value };
        // A failed read is not cached: the next request tries again.
        value.catch(() => {
          if (cached?.value === value) cached = null;
        });
      }
      reply.header("cache-control", "public, max-age=60");
      return cached.value;
    });
  };
}

export const statsRoutes: RouteModule = statsRoutesWith();
