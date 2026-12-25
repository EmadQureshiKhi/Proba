/**
 * Campaign lifecycle on the builder side: create and edit drafts, publish, close.
 * Tranches and the draft -> funding move belong to the tranche service.
 */
import { randomInt } from "node:crypto";
import type { Insertable } from "kysely";
import {
  DEMO_KINDS,
  MAX_HELD_DAYS,
  PRACTICE_BUILDER,
  TEMPLATES,
  campaignEvents,
  checkEventPolicy,
  checkStepPolicy,
  customProblems,
  maxCampaignDays,
  reviewModeOf,
  shannonsToUsd,
  stepTerms,
  templateStepsFor,
  PLAY_DAYS,
  isPlayRun,
  optInFromStoreLink,
  playLinkProblem,
  usdToShannons,
  type BuilderCampaignDto,
  type CreateCampaignBody,
  type CustomStep,
  type Network,
  type PolicyViolation,
  type StepTerms,
  type PublicCampaignDto,
  type StepInput,
  type TagDto,
  type TemplateId,
  UpdateCampaignBody,
} from "@proba/shared";
import type { Ctx } from "../context.js";
import type { Db, Tx } from "../db/index.js";
import type { Account, Campaign, StepDef, StepDefTable } from "../db/types.js";
import { badRequest, conflict, forbidden, notFound } from "../http/errors.js";
import { campaignBudget } from "./budget.js";
import { budgetDto, campaignDto, trancheDto } from "./dto.js";
import { campaignDays, closeGraceEnd, closesAtFor } from "./clock.js";
import { appendLedger } from "./ledger.js";
import { endPauseInTx } from "./pause.js";
import { playRun, runOver } from "./play.js";
import { freePlaces, isIdle, placesOf } from "./places.js";
import { campaignTags, setTags } from "./tags.js";
import { currentCkbUsdRate } from "./rates.js";
import { isSampleMerchant } from "./sample-merchant.js";
import { approvedSteps, isBlocked } from "./testers.js";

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
  testers: number;
  durationDays: number | null;
  demo: boolean;
}

/** Template default steps, minus Fiber-app-only steps when the builder gave no app node. */
export function templateSteps(template: TemplateId, appNodePubkey: string | null, policy: Network = "testnet", demo = false): StepInput[] {
  const fiberOnly = new Set(TEMPLATES[template].fiberAppOnly ?? []);
  return templateStepsFor(template, policy, demo)
    .filter((s) => appNodePubkey || !fiberOnly.has(s.kind))
    .map((s) => ({ kind: s.kind, title: s.title, instructions: s.instructions, priceUsd: s.priceUsd, maxPerTester: s.maxPerTester, ...(s.custom ? { custom: s.custom } : {}) }));
}

export function policyViolations(d: Pick<CampaignDraft, "title" | "appUrl" | "steps">): PolicyViolation[] {
  const fields: Record<string, string> = { title: d.title };
  const events: PolicyViolation[] = [];
  d.steps.forEach((s, i) => {
    fields[`steps.${i}.title`] = s.title;
    fields[`steps.${i}.instructions`] = s.instructions;
    if (!s.custom) return;
    fields[`steps.${i}.custom.doneRule`] = s.custom.doneRule;
    s.custom.proofs.forEach((p, j) => {
      fields[`steps.${i}.custom.proofs.${j}.label`] = p.label;
      if (p.type === "confirm") events.push(...checkEventPolicy(`steps.${i}.custom.proofs.${j}.event`, p.event));
    });
  });
  const out = [...checkStepPolicy(fields), ...events];
  if (PUBLIC_LISTING_RE.test(d.appUrl)) {
    const test = optInFromStoreLink(d.appUrl);
    out.push({ field: "appUrl", term: "public install", message: `Link the closed-test opt-in page, not a public store listing.${test ? ` For this app that is ${test}` : ""}` });
  }
  return out;
}

const POLICY_LINE = "This campaign is not allowed on Proba: no step may reward a rating, a review, a follow or a public install.";

function assertPolicy(d: Pick<CampaignDraft, "title" | "appUrl" | "steps">): void {
  const v = policyViolations(d);
  if (v.length) throw badRequest("policy_breach", v.every((x) => x.term === "personal secret") ? v[0]!.message : POLICY_LINE, { violations: v });
}

/** Real money is never paid for a step that only a demo proves. */
function assertRealProof(ctx: Ctx, steps: StepInput[]): void {
  if (ctx.env.PROBA_POLICY === "mainnet" && steps.some((s) => DEMO_KINDS.includes(s.kind))) {
    throw badRequest("demo_step", "The daily open is proven by a demo attestation, so it pays testnet money only. Use a custom step done once a day, with a screenshot as proof.");
  }
}

const roundPrice = (usd: number) => Math.round(usd * 100) / 100;

/** The event name is all that tells one step from another when the app calls, so each step has its own. */
function repeatedEvents(steps: StepInput[]): Array<{ field: string; message: string }> {
  const seen = new Set<string>();
  return steps.flatMap((s, i) =>
    (s.custom?.proofs ?? []).flatMap((p, j) => {
      if (p.type !== "confirm") return [];
      const again = seen.has(p.event);
      seen.add(p.event);
      return again ? [{ field: `steps.${i}.custom.proofs.${j}.event`, message: `Another step already waits for ${p.event}. Give this one a name of its own.` }] : [];
    }),
  );
}

function assertCustomSteps(d: CampaignDraft): void {
  const problems: Array<{ field: string; message: string }> = [];
  d.steps.forEach((s, i) => {
    if ((s.kind === "custom") !== Boolean(s.custom)) problems.push({ field: `steps.${i}.custom`, message: "A custom step needs its proofs and rules, and only a custom step has them." });
    if (!s.custom) return;
    const found = customProblems(s.custom, { testers: d.testers, times: s.maxPerTester, hasAppNode: Boolean(d.appNodePubkey), sampleShop: isSampleMerchant(d.appNodePubkey) });
    problems.push(...found.map((p) => ({ field: `steps.${i}.custom.${p.field}`, message: p.message })));
  });
  problems.push(...repeatedEvents(d.steps));
  if (problems.length) throw badRequest("invalid_step", `Step ${Number(problems[0]!.field.split(".")[1]) + 1}: ${problems[0]!.message}`, { problems });
}

/**
 * The campaign's days, the longest review and a day of grace must fit in one hold. Only what the builder can change is
 * held to it: their own days on the custom template, their own review times on the others. A Play pass outlives its holds.
 */
function assertHoldFits(d: CampaignDraft, terms: StepTerms[]): void {
  if (d.template === "play_pass") return;
  const reviews = terms.filter((_t, i) => d.template === "custom" || d.steps[i]!.custom).map((t) => t.timeoutS);
  const most = maxCampaignDays(reviews);
  if (campaignDays({ template: d.template, duration_days: d.durationDays }) <= most) return;
  const hours = Math.max(0, ...reviews.map((s) => (s ?? 0) / 3600));
  const fix = d.template === "custom" ? `run it for ${most} days or shorten the review time` : "shorten the review time";
  throw badRequest("too_long", `A locked budget can be held for ${MAX_HELD_DAYS} days. With ${hours} hours to review, ${fix}.`, { maxDays: most });
}

/** A Play run stands on Google's rule: a closed test's own link, and one step done once a day for 14 days. */
function assertPlayRun(d: CampaignDraft): void {
  if (!isPlayRun(d)) return;
  const link = playLinkProblem(d.appUrl);
  if (link) throw badRequest("play_link", link, { problems: [{ field: "appUrl", message: link }] });
  const i = d.steps.findIndex((s) => s.custom?.daily);
  if (d.steps.some((s) => s.kind === "daily_open")) throw badRequest("play_steps", "The attested daily open is for the demo clock. On the real clock testers hand in a screenshot each day.");
  if (i < 0 || d.steps.filter((s) => s.custom?.daily).length > 1) throw badRequest("play_steps", "A Play run has one step done once a day. Use a custom campaign for anything else.");
  if (d.steps[i]!.maxPerTester !== PLAY_DAYS) throw badRequest("play_steps", `Google counts ${PLAY_DAYS} days in a row, so the daily step is done ${PLAY_DAYS} times.`, { problems: [{ field: `steps.${i}.maxPerTester`, message: `Google counts ${PLAY_DAYS} days in a row.` }] });
}

/** Validate a draft and build its step rows at the campaign's frozen rate. Throws ApiError. */
export function buildStepRows(campaignId: string, d: CampaignDraft, rate: number): Array<Insertable<StepDefTable>> {
  assertPolicy(d);
  if (!d.steps.length) throw badRequest("no_steps", "Add at least one step.");
  assertPlayRun(d);
  assertCustomSteps(d);
  const kinds = new Set(d.steps.map((s) => s.kind));
  if (kinds.has("make_payment") && !d.appNodePubkey) {
    throw badRequest("app_node_required", "A payment step needs your app's Fiber node public key.");
  }
  if (kinds.has("reproduction") && !kinds.has("bug_report")) {
    throw badRequest("reproduction_needs_bug_step", "A reproduction step needs a bug report step in the same campaign.");
  }
  const days = Math.min(MAX_DAILY_DAYS, campaignDays({ template: d.template, duration_days: d.durationDays }));
  const all = d.steps.map((s) => stepTerms(s, { sampleShop: isSampleMerchant(d.appNodePubkey) }));
  assertHoldFits(d, all);
  return d.steps.map((s, i) => {
    if (s.kind === "daily_open" && s.maxPerTester > MAX_DAILY_DAYS) {
      throw badRequest("too_many_days", `A daily step runs for at most ${MAX_DAILY_DAYS} days.`);
    }
    if (s.custom?.daily && d.demo) throw badRequest("daily_on_demo_clock", `"${s.title}" is done once a day, and on the demo clock a day is over in seconds. Turn the demo clock off, or let testers do the step without waiting a day.`);
    if (s.custom?.daily && s.maxPerTester > days) throw badRequest("too_many_days", `"${s.title}" is done once a day, and this campaign runs for ${days} days.`);
    const t = all[i]!;
    const price = roundPrice(s.priceUsd);
    const payout = usdToShannons(price, rate);
    if (payout <= 0n) throw badRequest("price_too_low", `"${s.title}" pays less than 1 CKB at the current rate.`);
    return {
      campaign_id: campaignId,
      position: i + 1,
      kind: s.kind,
      title: s.title,
      instructions: s.instructions,
      builder_price_usd: price.toFixed(2),
      tester_payout_shannons: payout,
      max_per_tester: s.maxPerTester,
      reviewer: t.reviewer,
      dispute_rule: t.disputeRule,
      timeout_s: t.timeoutS,
      min_duration_s: t.minDurationS,
      max_duration_s: t.maxDurationS,
      proofs: t.proofs ? JSON.stringify(t.proofs) : null,
      done_rule: t.doneRule,
      claim_window_s: t.claimWindowS,
      device: t.device,
      daily: t.daily,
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

/** `standingKey`: one of Proba's practice campaigns; the database allows one open campaign per key. */
export async function createCampaign(ctx: Ctx, builderId: string, body: CreateCampaignBody, standingKey: string | null = null): Promise<Campaign> {
  const appNodePubkey = normPubkey(body.appNodePubkey);
  const draft: CampaignDraft = {
    template: body.template,
    title: body.title,
    appUrl: body.appUrl,
    appNodePubkey,
    steps: body.steps ?? templateSteps(body.template, appNodePubkey, ctx.env.PROBA_POLICY, body.demoClock),
    testers: body.testers,
    durationDays: body.template === "custom" ? (body.durationDays ?? TEMPLATES.custom.durationDays) : null,
    demo: body.demoClock,
  };
  assertRealProof(ctx, draft.steps);
  const { rate } = await currentCkbUsdRate();
  // Validate before any write so a breach never leaves a half-created draft.
  buildStepRows("00000000-0000-0000-0000-000000000000", draft, rate);
  const clockSpeed = draft.demo ? ctx.env.PROBA_DEMO_CLOCK_SPEED : 1;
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
            duration_days: draft.durationDays,
            clock_speed: clockSpeed,
            demo: draft.demo,
            listed: body.listed ?? false,
            listed_at: body.listed ? new Date() : null,
            standing_key: standingKey,
            min_approved: body.minApproved ?? 0,
          })
          .returningAll()
          .executeTakeFirstOrThrow();
        if (body.tags?.length) await setTags(tx, c.id, body.tags, builderId);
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

/** A stored custom step as the builder wrote it. */
function customOf(s: StepDef): CustomStep | undefined {
  if (s.kind !== "custom") return undefined;
  return {
    doneRule: s.done_rule!,
    proofs: s.proofs!,
    review: reviewModeOf(s.reviewer),
    claimWindowS: s.claim_window_s!,
    // An automatic step has no review time of its own; the shortest one keeps the shape complete.
    reviewWindowS: s.timeout_s ?? 12 * 3600,
    device: s.device,
    daily: s.daily,
  };
}

function stepInputs(steps: StepDef[]): StepInput[] {
  return [...steps]
    .sort((a, b) => a.position - b.position)
    .map((s) => {
      const custom = customOf(s);
      const pay = s.kind === "make_payment" ? s.proofs?.[0] : undefined;
      return {
        kind: s.kind,
        title: s.title,
        instructions: s.instructions,
        priceUsd: Number(s.builder_price_usd),
        maxPerTester: s.max_per_tester,
        ...(custom ? { custom } : {}),
        ...(pay?.type === "payment" ? { paymentCode: pay.requireCode } : {}),
      };
    });
}

/** A custom step without its wording: what must not change while testers are at work. */
function lockedTerms(c: CustomStep | undefined): string {
  if (!c) return "";
  const { doneRule: _words, proofs, ...rest } = c;
  // No minimum and a minimum of 0 are the same rule.
  const settings = proofs.map((p) => Object.entries({ ...p, label: undefined }).filter(([k, v]) => v !== undefined && !(k === "minCkb" && v === 0)).sort(([a], [b]) => (a < b ? -1 : 1)));
  // An automatic step stores no review time, so it cannot differ.
  return JSON.stringify([rest.review, rest.review === "automatic" ? null : rest.reviewWindowS, rest.claimWindowS, rest.device, rest.daily, settings]);
}

type UpdateCampaignInput = Partial<ReturnType<typeof UpdateCampaignBody.parse>>;

/** PATCH a campaign. Keys absent from the raw body keep their value. */
export async function updateCampaign(ctx: Ctx, campaignId: string, raw: unknown): Promise<Campaign> {
  const body: UpdateCampaignInput = UpdateCampaignBody.parse(raw ?? {});
  const has = (k: string) => typeof raw === "object" && raw !== null && k in raw;
  // zod fills in defaults: what was not sent must not read as a change.
  for (const k of Object.keys(body) as Array<keyof UpdateCampaignInput>) if (!has(k)) delete body[k];
  return ctx.db.transaction().execute(async (tx) => {
    const found = await tx.selectFrom("campaign").selectAll().where("id", "=", campaignId).where("deleted_at", "is", null).forNoKeyUpdate().executeTakeFirstOrThrow();
    if (found.status === "closing" || found.status === "closed") throw conflict("not_draft", "This campaign can no longer be edited.");
    const c = await updateListing(tx, found, body);
    if (c.status === "live") return updateWording(tx, c, body);
    if (c.status === "funding") {
      // Who can find it has nothing to do with the locked budget.
      if (Object.keys(body).every((k) => LISTING_FIELDS.includes(k))) return c;
      throw conflict("funding", "Change the budget first: that cancels the holds and makes the campaign editable again.");
    }
    const current = await tx.selectFrom("step_def").selectAll().where("campaign_id", "=", c.id).execute();
    const draft: CampaignDraft = {
      template: c.template,
      title: body.title ?? c.title,
      appUrl: body.appUrl ?? c.app_url,
      appNodePubkey: has("appNodePubkey") ? normPubkey(body.appNodePubkey) : c.app_node_pubkey,
      steps: body.steps ?? stepInputs(current),
      testers: body.testers ?? c.tester_cap,
      durationDays: c.template === "custom" ? (body.durationDays ?? c.duration_days) : null,
      demo: has("demoClock") ? Boolean(body.demoClock) : c.demo,
    };
    assertRealProof(ctx, draft.steps);
    const rows = buildStepRows(c.id, draft, Number(c.ckb_usd_rate));
    const updated = await tx
      .updateTable("campaign")
      .set({
        title: draft.title,
        app_url: draft.appUrl,
        app_node_pubkey: draft.appNodePubkey,
        tester_cap: draft.testers,
        duration_days: draft.durationDays,
        demo: draft.demo,
        clock_speed: draft.demo ? ctx.env.PROBA_DEMO_CLOCK_SPEED : 1,
        updated_at: new Date(),
      })
      .where("id", "=", c.id)
      .returningAll()
      .executeTakeFirstOrThrow();
    // The rules of a payment step depend on whose node the app has, so a changed node rewrites the rows too.
    if (body.steps || draft.appNodePubkey !== c.app_node_pubkey) {
      await tx.deleteFrom("step_def").where("campaign_id", "=", c.id).execute();
      await tx.insertInto("step_def").values(rows).execute();
    }
    return updated;
  });
}

const LISTING_FIELDS = ["listed", "tags", "minApproved"];

/** Who can find the campaign and join it. No terms testers joined on, so it can change until the campaign closes. */
async function updateListing(tx: Tx, c: Campaign, body: UpdateCampaignInput): Promise<Campaign> {
  if (body.listed === undefined && body.tags === undefined && body.minApproved === undefined) return c;
  const before = (await campaignTags(tx, c.id)).tags;
  const tags = body.tags ? await setTags(tx, c.id, body.tags, c.builder_id) : before;
  const listed = body.listed ?? c.listed;
  const minApproved = body.minApproved ?? c.min_approved;
  const slugs = (list: TagDto[]) => list.map((t) => t.slug);
  if (listed === c.listed && minApproved === c.min_approved && slugs(tags).join() === slugs(before).join()) return c;
  if (c.status === "live") await appendLedger(tx, { campaignId: c.id, type: "campaign.listing", refId: c.id, data: { listed, tags: slugs(tags), minApproved } });
  return tx.updateTable("campaign").set({ listed, ...(listed && !c.listed_at ? { listed_at: new Date() } : {}), min_approved: minApproved, updated_at: new Date() }).where("id", "=", c.id).returningAll().executeTakeFirstOrThrow();
}

const words = (s: StepInput): string => [s.title, s.instructions, ...(s.custom ? [s.custom.doneRule, ...s.custom.proofs.map((p) => p.label)] : [])].join("\n");

/**
 * A live campaign's wording can change (its title, and each step's title, instructions, definition of done and proof names); what testers are paid,
 * how often and how many places there are cannot, because testers joined on those terms and the budget is locked for
 * them. Anything else in the request must match what the campaign already has.
 */
async function updateWording(tx: Tx, c: Campaign, body: UpdateCampaignInput): Promise<Campaign> {
  const locked = "Only the wording of a live campaign can change. To change prices, steps or places, close it and start a new one.";
  const current = await tx.selectFrom("step_def").selectAll().where("campaign_id", "=", c.id).orderBy("position").execute();
  if (body.testers !== undefined && body.testers !== c.tester_cap) throw conflict("live_locked", locked);
  if (body.appUrl !== undefined && body.appUrl !== c.app_url) throw conflict("live_locked", locked);
  if (body.demoClock !== undefined && body.demoClock !== c.demo) throw conflict("live_locked", locked);
  if (body.durationDays !== undefined && c.template === "custom" && body.durationDays !== c.duration_days) throw conflict("live_locked", locked);
  if (body.appNodePubkey !== undefined && normPubkey(body.appNodePubkey) !== c.app_node_pubkey) throw conflict("live_locked", locked);
  const steps = body.steps ?? stepInputs(current);
  if (steps.length !== current.length) throw conflict("live_locked", locked);
  const before = stepInputs(current);
  for (const [i, s] of steps.entries()) {
    const was = current[i]!;
    if (lockedTerms(s.custom) !== lockedTerms(before[i]!.custom)) throw conflict("live_locked", locked);
    if (s.paymentCode !== undefined && before[i]!.paymentCode !== undefined && s.paymentCode !== before[i]!.paymentCode) throw conflict("live_locked", locked);
    if (s.kind !== was.kind || s.maxPerTester !== was.max_per_tester || roundPrice(s.priceUsd).toFixed(2) !== Number(was.builder_price_usd).toFixed(2)) throw conflict("live_locked", locked);
  }
  const title = body.title ?? c.title;
  assertPolicy({ title, appUrl: c.app_url, steps });
  const changes: Array<Record<string, string>> = [];
  if (title !== c.title) changes.push({ field: "title", before: c.title, after: title });
  for (const [i, s] of steps.entries()) {
    const was = current[i]!;
    const now = words(s);
    const then = words(before[i]!);
    if (now === then) continue;
    changes.push({ field: `step ${was.position}`, before: then, after: now });
    await tx
      .updateTable("step_def")
      .set({ title: s.title, instructions: s.instructions, ...(s.custom ? { done_rule: s.custom.doneRule, proofs: JSON.stringify(s.custom.proofs) } : {}) })
      .where("id", "=", was.id)
      .execute();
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
    if (!steps.length) throw conflict("no_steps", "Add at least one step first.");
    assertPolicy({ title: c.title, appUrl: c.app_url, steps: stepInputs(steps) });
    const untested = untestedEvents(c, steps);
    if (untested.length) throw conflict("app_not_tested", `Your app has not reached Proba yet for ${untested.join(", ")}. Send a test from it first.`);
    const budget = await campaignBudget(tx, c.id);
    if (budget.funded <= 0n) throw conflict("not_funded", "No tranche is locked yet. Pay at least one tranche first.");
    const closesAt = closesAtFor(now, c.clock_speed, campaignDays(c));
    // On the demo clock the days pass in minutes, so only its builder ends it.
    const autoEnd = c.clock_speed === 1;
    const updated = await tx
      .updateTable("campaign")
      .set({ status: "live", published_at: now, policy_attested_at: now, closes_at: closesAt, auto_end: autoEnd, updated_at: new Date() })
      .where("id", "=", c.id)
      .returningAll()
      .executeTakeFirstOrThrow();
    await appendLedger(tx, {
      campaignId: c.id,
      type: "campaign.published",
      refId: c.id,
      data: { policyAttested: true, fundedShannons: budget.funded.toString(), closesAt: autoEnd ? closesAt.toISOString() : null },
    });
    return { campaign: updated, changed: true };
  });
  if (res.changed) ctx.bus.publish({ type: "campaign.updated", campaignId });
  return res;
}

/**
 * Move a live (or funded, unpublished) campaign to closing inside the caller's transaction, which must hold
 * the campaign row lock. In-progress claims keep a grace period (see closeGraceEnd), also when it was paused.
 */
export async function startClosingInTx(tx: Tx, c: Campaign, now: Date, reason: "builder" | "operator" | "schedule" | "pause"): Promise<Campaign> {
  await endPauseInTx(tx, c, now);
  const updated = await tx
    .updateTable("campaign")
    .set({ status: "closing", updated_at: new Date(), ended_itself_at: reason === "schedule" || reason === "pause" ? now : null })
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

/** Events the app has not been heard for, so testers could not finish their steps. */
function untestedEvents(c: Campaign, steps: StepDef[]): string[] {
  return campaignEvents([...steps].sort((a, b) => a.position - b.position)).flatMap((e) => (c.app_tests[e.event] ? [] : [e.event]));
}

export async function builderCampaignDto(db: Db, c: Campaign, now = new Date()): Promise<BuilderCampaignDto> {
  const [steps, tranches, budget, places, byStatus, paid, problems, { tags }, appeals] = await Promise.all([
    campaignSteps(db, c.id),
    db.selectFrom("tranche").selectAll().where("campaign_id", "=", c.id).orderBy("idx").execute(),
    campaignBudget(db, c.id),
    placesOf(db, [c.id], now),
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
    db
      .selectFrom("app_problem")
      .select((eb) => eb.fn.countAll<string>().as("n"))
      .where("campaign_id", "=", c.id)
      .where("resolved_at", "is", null)
      .executeTakeFirstOrThrow(),
    campaignTags(db, c.id),
    db
      .selectFrom("submission")
      .select((eb) => eb.fn.max("appeal_until").as("until"))
      .where("campaign_id", "=", c.id)
      .where("status", "=", "rejected")
      .where("appeal_until", ">", now)
      .executeTakeFirstOrThrow(),
  ]);
  const count = (s: string) => Number(byStatus.find((r) => r.status === s)?.n ?? 0);
  return {
    ...campaignDto(c, steps, { forBuilder: true }),
    tranches: tranches.map(trancheDto),
    budget: budgetDto(budget),
    untestedEvents: untestedEvents(c, steps),
    openProblems: Number(problems.n),
    tags,
    listed: c.listed,
    hidden: c.hidden_at ? { at: c.hidden_at.toISOString(), note: c.hidden_note ?? "" } : null,
    counts: {
      testers: places.length,
      idle: places.filter((p) => isIdle(p, now)).length,
      pendingReview: count("pending_review") + count("appealed"),
      approved: count("approved"),
      rejected: count("rejected"),
      paid: Number(paid.n),
    },
    appealsUntil: appeals.until?.toISOString() ?? null,
  };
}

export async function publicCampaignDto(db: Db, c: Campaign, viewer: Pick<Account, "id" | "role"> | null, now = new Date()): Promise<PublicCampaignDto> {
  const viewerId = viewer?.id ?? null;
  const [steps, builder, places, budget, mine, blocked, { tags }, approved] = await Promise.all([
    campaignSteps(db, c.id),
    db.selectFrom("account").select("display_name").where("id", "=", c.builder_id).executeTakeFirstOrThrow(),
    placesOf(db, [c.id], now),
    campaignBudget(db, c.id),
    viewerId ? db.selectFrom("enrollment").select(["id", "status"]).where("campaign_id", "=", c.id).where("tester_id", "=", viewerId).executeTakeFirst() : undefined,
    viewerId ? isBlocked(db, c.builder_id, viewerId) : false,
    campaignTags(db, c.id),
    c.min_approved && viewer?.role === "tester" ? approvedSteps(db, viewer.id) : null,
  ]);
  const own = places.find((p) => p.testerId === viewerId);
  const final = !own && mine?.status === "released" && playRun(c) ? await runOver(db, mine.id, now) : null;
  const keptUntil = own && !own.busy && !own.play?.shut && !blocked && c.status === "live" ? (own.keptUntil?.toISOString() ?? null) : null;
  return {
    ...campaignDto(c, steps),
    tags,
    builderName: c.standing_key ? PRACTICE_BUILDER : builder.display_name,
    slotsLeft: freePlaces(c, places, now, { steps, available: budget.available }),
    fundedUsd: Math.round(shannonsToUsd(budget.funded, Number(c.ckb_usd_rate)) * 100) / 100,
    enrolled: Boolean(own),
    viewerApproved: approved,
    place: blocked || mine?.status === "removed" ? { state: "blocked", keptUntil: null } : mine ? { state: own ? "held" : "released", keptUntil, ...(final ? { final } : {}) } : null,
  };
}
