/**
 * Campaign lifecycle on the builder side: create and edit drafts, publish, close.
 * Tranches and the draft -> funding move belong to the tranche service.
 */
import { randomInt } from "node:crypto";
import type { Insertable } from "kysely";
import {
  STEP_RULES,
  TEMPLATES,
  checkStepPolicy,
  shannonsToUsd,
  usdToShannons,
  type BuilderCampaignDto,
  type CampaignTimesDto,
  type CreateCampaignBody,
  type PolicyViolation,
  type PublicCampaignDto,
  type StepInput,
  type TemplateId,
  UpdateCampaignBody,
} from "@proba/shared";
import type { Ctx } from "../context.js";
import type { Db, Tx } from "../db/index.js";
import type { Account, Campaign, StepDef, StepDefTable } from "../db/types.js";
import { badRequest, conflict, forbidden, notFound } from "../http/errors.js";
import { campaignBudget } from "./budget.js";
import { budgetDto, campaignDto, trancheDto } from "./dto.js";
import { closeGraceEnd, closesAtFor } from "./clock.js";
import { appendLedger } from "./ledger.js";
import { currentCkbUsdRate } from "./rates.js";

/** daily_open occurrences are keyed d1..d14. */
export const MAX_DAILY_DAYS = 14;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PUBLIC_LISTING_RE = /^https?:\/\/(play\.google\.com\/store\/apps|apps\.apple\.com\/|itunes\.apple\.com\/)/i;
const SLUG_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

export function isUuid(v: string): boolean {
  return UUID_RE.test(v);
}

export interface CampaignDraft {
  template: TemplateId;
  title: string;
  appUrl: string;
  appNodePubkey: string | null;
  steps: StepInput[];
}

/** Template default steps, minus Fiber-app-only steps when the builder gave no app node. */
export function templateSteps(template: TemplateId, appNodePubkey: string | null): StepInput[] {
  const t = TEMPLATES[template];
  const fiberOnly = new Set(t.fiberAppOnly ?? []);
  return t.steps
    .filter((s) => appNodePubkey || !fiberOnly.has(s.kind))
    .map((s) => ({ kind: s.kind, title: s.title, instructions: s.instructions, priceUsd: s.priceUsd, maxPerTester: s.maxPerTester }));
}

export function policyViolations(d: Pick<CampaignDraft, "title" | "appUrl" | "steps">): PolicyViolation[] {
  const fields: Record<string, string> = { title: d.title };
  d.steps.forEach((s, i) => {
    fields[`steps.${i}.title`] = s.title;
    fields[`steps.${i}.instructions`] = s.instructions;
  });
  const out = checkStepPolicy(fields);
  if (PUBLIC_LISTING_RE.test(d.appUrl)) {
    out.push({ field: "appUrl", term: "public install", message: "Link the closed-test opt-in page, not a public store listing." });
  }
  return out;
}

function assertPolicy(d: Pick<CampaignDraft, "title" | "appUrl" | "steps">): void {
  const v = policyViolations(d);
  if (v.length) throw badRequest("policy_breach", "This campaign is not allowed on Proba: no step may reward a rating, a review or a public install.", { violations: v });
}

const roundPrice = (usd: number) => Math.round(usd * 100) / 100;

/** Validate a draft and build its step rows at the campaign's frozen rate. Throws ApiError. */
export function buildStepRows(campaignId: string, d: CampaignDraft, rate: number): Array<Insertable<StepDefTable>> {
  assertPolicy(d);
  const kinds = new Set(d.steps.map((s) => s.kind));
  if (kinds.has("make_payment") && !d.appNodePubkey) {
    throw badRequest("app_node_required", "A payment step needs your app's Fiber node public key.");
  }
  if (kinds.has("reproduction") && !kinds.has("bug_report")) {
    throw badRequest("reproduction_needs_bug_step", "A reproduction step needs a bug report step in the same campaign.");
  }
  return d.steps.map((s, i) => {
    if (s.kind === "daily_open" && s.maxPerTester > MAX_DAILY_DAYS) {
      throw badRequest("too_many_days", `A daily step runs for at most ${MAX_DAILY_DAYS} days.`);
    }
    const price = roundPrice(s.priceUsd);
    const payout = usdToShannons(price, rate);
    if (payout <= 0n) throw badRequest("price_too_low", `"${s.title}" pays less than 1 CKB at the current rate.`);
    const rule = STEP_RULES[s.kind];
    return {
      campaign_id: campaignId,
      position: i + 1,
      kind: s.kind,
      title: s.title,
      instructions: s.instructions,
      builder_price_usd: price.toFixed(2),
      tester_payout_shannons: payout,
      reviewer: rule.reviewer,
      dispute_rule: rule.dispute,
      timeout_s: rule.autoApproveAfterS,
      max_per_tester: s.maxPerTester,
      min_duration_s: rule.recording?.minS ?? null,
      max_duration_s: rule.recording?.maxS ?? null,
    };
  });
}

function newSlug(title: string): string {
  const base = title
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24)
    .replace(/-+$/, "");
  const rand = (n: number) => Array.from({ length: n }, () => SLUG_ALPHABET[randomInt(SLUG_ALPHABET.length)]).join("");
  return base ? `${base}-${rand(5)}` : rand(8);
}

function isUniqueViolation(err: unknown, constraint?: string): boolean {
  const e = err as { code?: string; constraint?: string };
  return e?.code === "23505" && (!constraint || e.constraint === constraint);
}

const normPubkey = (p: string | undefined | null) => (p ? p.replace(/^0x/, "").toLowerCase() : null);

export async function createCampaign(ctx: Ctx, builderId: string, body: CreateCampaignBody): Promise<Campaign> {
  const appNodePubkey = normPubkey(body.appNodePubkey);
  const draft: CampaignDraft = {
    template: body.template,
    title: body.title,
    appUrl: body.appUrl,
    appNodePubkey,
    steps: body.steps ?? templateSteps(body.template, appNodePubkey),
  };
  const { rate } = await currentCkbUsdRate();
  // Validate before any write so a breach never leaves a half-created draft.
  buildStepRows("00000000-0000-0000-0000-000000000000", draft, rate);
  const clockSpeed = body.demoClock ? ctx.env.PROBA_DEMO_CLOCK_SPEED : 1;
  for (let attempt = 0; ; attempt++) {
    try {
      return await ctx.db.transaction().execute(async (tx) => {
        const c = await tx
          .insertInto("campaign")
          .values({
            slug: newSlug(body.title),
            builder_id: builderId,
            template: body.template,
            title: body.title,
            app_url: body.appUrl,
            app_node_pubkey: appNodePubkey,
            ckb_usd_rate: rate.toString(),
            tester_cap: body.testers,
            clock_speed: clockSpeed,
            demo: body.demoClock,
          })
          .returningAll()
          .executeTakeFirstOrThrow();
        const rows = buildStepRows(c.id, draft, rate);
        await tx.insertInto("step_def").values(rows).execute();
        await appendLedger(tx, {
          campaignId: c.id,
          type: "campaign.created",
          refId: c.id,
          data: {
            template: c.template,
            testerCap: c.tester_cap,
            ckbUsdRate: c.ckb_usd_rate,
            demo: c.demo,
            clockSpeed: c.clock_speed,
            steps: rows.map((r) => ({ kind: r.kind, priceUsd: r.builder_price_usd, payoutShannons: String(r.tester_payout_shannons), maxPerTester: r.max_per_tester })),
          },
        });
        return c;
      });
    } catch (err) {
      if (attempt < 5 && isUniqueViolation(err, "campaign_slug_key")) continue;
      throw err;
    }
  }
}

function stepInputs(steps: StepDef[]): StepInput[] {
  return [...steps]
    .sort((a, b) => a.position - b.position)
    .map((s) => ({ kind: s.kind, title: s.title, instructions: s.instructions, priceUsd: Number(s.builder_price_usd), maxPerTester: s.max_per_tester }));
}

/** PATCH a draft. Keys absent from the raw body keep their value (zod would default demoClock to false). */
type UpdateCampaignInput = ReturnType<typeof UpdateCampaignBody.parse>;

export async function updateCampaign(ctx: Ctx, campaignId: string, raw: unknown): Promise<Campaign> {
  const body = UpdateCampaignBody.parse(raw ?? {});
  const has = (k: string) => typeof raw === "object" && raw !== null && k in raw;
  return ctx.db.transaction().execute(async (tx) => {
    const c = await tx.selectFrom("campaign").selectAll().where("id", "=", campaignId).where("deleted_at", "is", null).forUpdate().executeTakeFirstOrThrow();
    if (c.status === "live") return updateWording(tx, c, body);
    if (c.status === "funding") throw conflict("funding", "Change the budget first: that cancels the holds and makes the campaign editable again.");
    if (c.status !== "draft") throw conflict("not_draft", "This campaign can no longer be edited.");
    const current = await tx.selectFrom("step_def").selectAll().where("campaign_id", "=", c.id).execute();
    const draft: CampaignDraft = {
      template: c.template,
      title: body.title ?? c.title,
      appUrl: body.appUrl ?? c.app_url,
      appNodePubkey: has("appNodePubkey") ? normPubkey(body.appNodePubkey) : c.app_node_pubkey,
      steps: body.steps ?? stepInputs(current),
    };
    const rows = buildStepRows(c.id, draft, Number(c.ckb_usd_rate));
    const demo = has("demoClock") ? Boolean(body.demoClock) : c.demo;
    const updated = await tx
      .updateTable("campaign")
      .set({
        title: draft.title,
        app_url: draft.appUrl,
        app_node_pubkey: draft.appNodePubkey,
        tester_cap: body.testers ?? c.tester_cap,
        demo,
        clock_speed: demo ? ctx.env.PROBA_DEMO_CLOCK_SPEED : 1,
        updated_at: new Date(),
      })
      .where("id", "=", c.id)
      .returningAll()
      .executeTakeFirstOrThrow();
    if (body.steps) {
      await tx.deleteFrom("step_def").where("campaign_id", "=", c.id).execute();
      await tx.insertInto("step_def").values(rows).execute();
    }
    return updated;
  });
}

/**
 * A live campaign's wording can change (its title, and each step's title and instructions); what testers are paid,
 * how often and how many places there are cannot, because testers joined on those terms and the budget is locked for
 * them. Anything else in the request must match what the campaign already has.
 */
async function updateWording(tx: Tx, c: Campaign, body: UpdateCampaignInput): Promise<Campaign> {
  const locked = "Only the wording of a live campaign can change. To change prices, steps or places, close it and start a new one.";
  const current = await tx.selectFrom("step_def").selectAll().where("campaign_id", "=", c.id).orderBy("position").execute();
  if (body.testers !== undefined && body.testers !== c.tester_cap) throw conflict("live_locked", locked);
  if (body.appUrl !== undefined && body.appUrl !== c.app_url) throw conflict("live_locked", locked);
  if (body.demoClock !== undefined && body.demoClock !== c.demo) throw conflict("live_locked", locked);
  if (body.appNodePubkey !== undefined && normPubkey(body.appNodePubkey) !== c.app_node_pubkey) throw conflict("live_locked", locked);
  const steps = body.steps ?? stepInputs(current);
  if (steps.length !== current.length) throw conflict("live_locked", locked);
  for (const [i, s] of steps.entries()) {
    const was = current[i]!;
    if (s.kind !== was.kind || s.maxPerTester !== was.max_per_tester || roundPrice(s.priceUsd).toFixed(2) !== Number(was.builder_price_usd).toFixed(2)) throw conflict("live_locked", locked);
  }
  const title = body.title ?? c.title;
  assertPolicy({ title, appUrl: c.app_url, steps });
  const changes: Array<Record<string, string>> = [];
  if (title !== c.title) changes.push({ field: "title", before: c.title, after: title });
  for (const [i, s] of steps.entries()) {
    const was = current[i]!;
    if (s.title === was.title && s.instructions === was.instructions) continue;
    changes.push({ field: `step ${was.position}`, before: `${was.title}\n${was.instructions}`, after: `${s.title}\n${s.instructions}` });
    await tx.updateTable("step_def").set({ title: s.title, instructions: s.instructions }).where("id", "=", was.id).execute();
  }
  if (!changes.length) return c;
  // Testers who already claimed a step read the old wording: the ledger keeps both, so an appeal can see what they saw.
  await appendLedger(tx, { campaignId: c.id, type: "campaign.reworded", refId: c.id, data: { changes } });
  return tx.updateTable("campaign").set({ title, updated_at: new Date() }).where("id", "=", c.id).returningAll().executeTakeFirstOrThrow();
}

export async function publishCampaign(ctx: Ctx, campaignId: string, now: Date): Promise<{ campaign: Campaign; changed: boolean }> {
  const res = await ctx.db.transaction().execute(async (tx) => {
    const c = await tx.selectFrom("campaign").selectAll().where("id", "=", campaignId).forUpdate().executeTakeFirstOrThrow();
    if (c.status === "live") return { campaign: c, changed: false };
    if (c.status !== "funding") throw conflict("not_funding", "Fund the campaign before publishing it.");
    const steps = await tx.selectFrom("step_def").selectAll().where("campaign_id", "=", c.id).execute();
    assertPolicy({ title: c.title, appUrl: c.app_url, steps: stepInputs(steps) });
    const budget = await campaignBudget(tx, c.id);
    if (budget.funded <= 0n) throw conflict("not_funded", "No tranche is locked yet. Pay at least one tranche first.");
    const closesAt = closesAtFor(now, c.clock_speed, TEMPLATES[c.template].durationDays);
    const updated = await tx
      .updateTable("campaign")
      .set({ status: "live", published_at: now, policy_attested_at: now, closes_at: closesAt, updated_at: new Date() })
      .where("id", "=", c.id)
      .returningAll()
      .executeTakeFirstOrThrow();
    await appendLedger(tx, {
      campaignId: c.id,
      type: "campaign.published",
      refId: c.id,
      data: { policyAttested: true, fundedShannons: budget.funded.toString(), closesAt: closesAt.toISOString() },
    });
    return { campaign: updated, changed: true };
  });
  if (res.changed) ctx.bus.publish({ type: "campaign.updated", campaignId });
  return res;
}

/**
 * Move a live (or funded, unpublished) campaign to closing inside the caller's transaction, which must hold
 * the campaign row lock. In-progress claims keep a grace period (see closeGraceEnd).
 */
export async function startClosingInTx(tx: Tx, c: Campaign, now: Date, reason: "builder" | "operator" | "schedule"): Promise<Campaign> {
  const updated = await tx
    .updateTable("campaign")
    .set({ status: "closing", updated_at: new Date() })
    .where("id", "=", c.id)
    .returningAll()
    .executeTakeFirstOrThrow();
  const graceEnd = closeGraceEnd(now, c.clock_speed);
  await tx
    .updateTable("claim")
    .set({ expires_at: graceEnd })
    .where("status", "=", "active")
    .where("expires_at", ">", graceEnd)
    .where("enrollment_id", "in", (eb) => eb.selectFrom("enrollment").select("id").where("campaign_id", "=", c.id))
    .execute();
  await appendLedger(tx, { campaignId: c.id, type: "campaign.closing", refId: c.id, data: { by: reason, claimGraceEndsAt: graceEnd.toISOString() } });
  return updated;
}

export async function closeCampaign(ctx: Ctx, campaignId: string, now: Date, by: "builder" | "operator"): Promise<Campaign> {
  const res = await ctx.db.transaction().execute(async (tx) => {
    const c = await tx.selectFrom("campaign").selectAll().where("id", "=", campaignId).forUpdate().executeTakeFirstOrThrow();
    if (c.status === "closing" || c.status === "closed") return { campaign: c, changed: false };
    if (c.status === "draft") throw conflict("not_published", "A draft has nothing to close.");
    return { campaign: await startClosingInTx(tx, c, now, by), changed: true };
  });
  if (res.changed) ctx.bus.publish({ type: "campaign.updated", campaignId });
  return res.campaign;
}

// ---------- Reads ----------

export async function findCampaign(db: Db, idOrSlug: string): Promise<Campaign | null> {
  const q = db.selectFrom("campaign").selectAll().where("deleted_at", "is", null);
  const row = isUuid(idOrSlug) ? await q.where("id", "=", idOrSlug).executeTakeFirst() : await q.where("slug", "=", idOrSlug).executeTakeFirst();
  return row ?? null;
}

/** The campaign if `account` owns it or is an operator. */
export async function ownedCampaign(db: Db, account: Account, campaignId: string): Promise<Campaign> {
  const c = isUuid(campaignId) ? await findCampaign(db, campaignId) : null;
  if (!c) throw notFound("Campaign not found");
  if (c.builder_id !== account.id && account.role !== "operator") throw forbidden("This is not your campaign.");
  return c;
}

export function isPublic(c: Campaign): boolean {
  return c.status === "live" || c.status === "closing" || c.status === "closed";
}

export async function campaignSteps(db: Db | Tx, campaignId: string): Promise<StepDef[]> {
  return db.selectFrom("step_def").selectAll().where("campaign_id", "=", campaignId).orderBy("position").execute();
}

async function activeEnrollmentCount(db: Db, campaignId: string): Promise<number> {
  const r = await db
    .selectFrom("enrollment")
    .select((eb) => eb.fn.countAll<string>().as("n"))
    .where("campaign_id", "=", campaignId)
    .where("status", "=", "active")
    .executeTakeFirstOrThrow();
  return Number(r.n);
}

export async function builderCampaignDto(db: Db, c: Campaign): Promise<BuilderCampaignDto & CampaignTimesDto> {
  const [steps, tranches, budget, testers, byStatus, paid] = await Promise.all([
    campaignSteps(db, c.id),
    db.selectFrom("tranche").selectAll().where("campaign_id", "=", c.id).orderBy("idx").execute(),
    campaignBudget(db, c.id),
    activeEnrollmentCount(db, c.id),
    db
      .selectFrom("submission")
      .select(["status", (eb) => eb.fn.countAll<string>().as("n")])
      .where("campaign_id", "=", c.id)
      .groupBy("status")
      .execute(),
    db
      .selectFrom("payout")
      .select((eb) => eb.fn.countAll<string>().as("n"))
      .where("campaign_id", "=", c.id)
      .where("status", "=", "paid")
      .where("kind", "<>", "refund")
      .executeTakeFirstOrThrow(),
  ]);
  const count = (s: string) => Number(byStatus.find((r) => r.status === s)?.n ?? 0);
  return {
    ...campaignDto(c, steps),
    tranches: tranches.map(trancheDto),
    budget: budgetDto(budget),
    counts: {
      testers,
      pendingReview: count("pending_review") + count("appealed"),
      approved: count("approved"),
      rejected: count("rejected"),
      paid: Number(paid.n),
    },
  };
}

export async function publicCampaignDto(db: Db, c: Campaign, viewerId: string | null): Promise<PublicCampaignDto & CampaignTimesDto> {
  const [steps, builder, enrolled, budget, mine] = await Promise.all([
    campaignSteps(db, c.id),
    db.selectFrom("account").select("display_name").where("id", "=", c.builder_id).executeTakeFirstOrThrow(),
    activeEnrollmentCount(db, c.id),
    campaignBudget(db, c.id),
    viewerId
      ? db.selectFrom("enrollment").select("id").where("campaign_id", "=", c.id).where("tester_id", "=", viewerId).where("status", "=", "active").executeTakeFirst()
      : Promise.resolve(undefined),
  ]);
  return {
    ...campaignDto(c, steps),
    builderName: builder.display_name,
    slotsLeft: Math.max(0, c.tester_cap - enrolled),
    fundedUsd: Math.round(shannonsToUsd(budget.funded, Number(c.ckb_usd_rate)) * 100) / 100,
    enrolled: Boolean(mine),
  };
}
