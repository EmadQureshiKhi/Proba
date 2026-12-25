/**
 * What the public list of campaigns shows: live ones their builder listed, which a tester could join and be paid in right
 * now. The list is the same for everybody and read at most every few seconds; who is looking only decides what they have
 * joined already and which builders take no steps from them.
 */
import { MarketFilters, PRACTICE_BUILDER, deviceOf, marketPage, proofTypesOf, shannonsToUsd, tagsAsked, type MarketCampaignDto, type MarketDto, type MarketQuery, type MarketWatchDto } from "@proba/shared";
import type { Ctx } from "../context.js";
import type { Db } from "../db/index.js";
import type { Account, StepDef } from "../db/types.js";
import { campaignBudgets } from "./budget.js";
import { freePlaces, placesOf } from "./places.js";
import { runCost } from "./play.js";
import { isSampleMerchant } from "./sample-merchant.js";
import { tagsNow, tagsOf } from "./tags.js";
import { approvedSteps, blockedBy } from "./testers.js";

/** More than this many open at once are not all looked at; the newest are. */
const MOST = 500;
const FRESH_MS = 5_000;

type Listed = MarketCampaignDto & { builderId: string; /** When testers could first find it. */ newsAt: Date };

/** What a new tester could start with: a bug to reproduce exists only once somebody has found one. */
const firstPrice = (steps: StepDef[]): bigint | null => {
  const prices = steps.filter((s) => s.kind !== "reproduction").map((s) => s.tester_payout_shannons);
  return prices.length ? prices.reduce((a, b) => (b < a ? b : a)) : null;
};

export async function openCampaigns(db: Db, now: Date): Promise<Listed[]> {
  const rows = await db
    .selectFrom("campaign as c")
    .innerJoin("account as a", "a.id", "c.builder_id")
    .selectAll("c")
    .select("a.display_name as builder_name")
    .where("c.status", "=", "live")
    .where("c.listed", "=", true)
    .where("c.hidden_at", "is", null)
    .where("c.paused_at", "is", null)
    .where("c.deleted_at", "is", null)
    .where((eb) => eb.or([eb("c.auto_end", "=", false), eb("c.closes_at", "is", null), eb("c.closes_at", ">", now)]))
    .orderBy("c.published_at", "desc")
    .limit(MOST)
    .execute();
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const [allSteps, tags, places, budgets] = await Promise.all([
    db.selectFrom("step_def").selectAll().where("campaign_id", "in", ids).orderBy("position").execute(),
    tagsOf(db, ids),
    placesOf(db, ids, now),
    campaignBudgets(db, ids),
  ]);
  return rows.flatMap((c): Listed[] => {
    const steps = allSteps.filter((s) => s.campaign_id === c.id);
    const free = freePlaces(c, places, now, { steps, available: budgets.get(c.id)!.available });
    const price = firstPrice(steps);
    if (free <= 0 || price === null || budgets.get(c.id)!.available < price) return [];
    const perTester = runCost(c, steps);
    return [
      {
        builderId: c.builder_id,
        newsAt: c.listed_at && c.listed_at > c.published_at! ? c.listed_at : c.published_at!,
        id: c.id,
        slug: c.slug,
        title: c.title,
        builderName: c.standing_key ? PRACTICE_BUILDER : c.builder_name,
        appHost: hostOf(c.app_url),
        tags: tags.get(c.id)?.tags ?? [],
        groups: tags.get(c.id)?.groups ?? [],
        publishedAt: c.published_at!.toISOString(),
        closesAt: c.auto_end ? (c.closes_at?.toISOString() ?? null) : null,
        slotsLeft: free,
        testerCap: c.tester_cap,
        perTesterShannons: perTester.toString(),
        ckbUsdRate: Number(c.ckb_usd_rate),
        perTesterUsd: Math.round(shannonsToUsd(perTester, Number(c.ckb_usd_rate)) * 100) / 100,
        steps: steps.map((s) => ({ title: s.title, kind: s.kind })),
        proofs: [...new Set(steps.flatMap((s) => proofTypesOf(s)))],
        device: deviceOf(steps),
        demo: c.demo,
        sampleMerchant: isSampleMerchant(c.app_node_pubkey),
        practice: c.standing_key !== null,
        joined: false,
        minApproved: c.min_approved,
        fits: c.min_approved === 0,
      },
    ];
  });
}

function hostOf(url: string): string {
  try {
    return new URL(url).host.replace(/^www\./, "");
  } catch {
    return url;
  }
}

const lists = new WeakMap<Ctx, { at: number; list: Promise<Listed[]> | null }>();

/** The shared list, read again after a few seconds or as soon as a campaign changes. */
function currentList(ctx: Ctx, now: Date): Promise<Listed[]> {
  let kept = lists.get(ctx);
  if (!kept) {
    const fresh = { at: 0, list: null } as { at: number; list: Promise<Listed[]> | null };
    lists.set(ctx, fresh);
    ctx.bus.subscribe((e) => {
      if (e.type === "campaign.updated" || e.type === "campaign.closed") fresh.list = null;
    });
    kept = fresh;
  }
  if (kept.list && Math.abs(now.getTime() - kept.at) < FRESH_MS) return kept.list;
  const list = openCampaigns(ctx.db, now);
  kept.at = now.getTime();
  kept.list = list;
  const mine = kept;
  list.catch(() => {
    if (mine.list === list) mine.list = null;
  });
  return list;
}

/** The list as one tester sees it: what they have joined, what their record allows, and no builder who takes no steps from them. */
export async function seenBy(db: Db, list: Listed[], testerId: string | null): Promise<Listed[]> {
  if (!testerId || !list.length) return list;
  const [joined, closed, approved] = await Promise.all([
    db.selectFrom("enrollment").select("campaign_id").where("tester_id", "=", testerId).where("status", "=", "active").execute(),
    blockedBy(db, testerId),
    list.some((c) => c.minApproved) ? approvedSteps(db, testerId) : 0,
  ]);
  const mine = new Set(joined.map((r) => r.campaign_id));
  return list.filter((c) => !closed.has(c.builderId)).map((c) => ({ ...c, joined: mine.has(c.id), fits: mine.has(c.id) || approved >= c.minApproved }));
}

/** Tags as they are used now: an operator may have merged the one that was asked for. */
export const withTagsNow = async <Q extends Pick<MarketQuery, "tag">>(db: Db, q: Q): Promise<Q> => (q.tag ? { ...q, tag: (await tagsNow(db, tagsAsked(q))).join() } : q);

export async function market(ctx: Ctx, q: MarketQuery, viewer: Account | null, now: Date): Promise<MarketDto> {
  const seen = await seenBy(ctx.db, await currentList(ctx, now), viewer?.role === "tester" ? viewer.id : null);
  return marketPage(seen.map(({ builderId: _builder, newsAt: _news, ...c }) => c), await withTagsNow(ctx.db, q));
}

// ---------- A word when a new one opens ----------

export async function marketWatch(db: Db, accountId: string): Promise<MarketWatchDto> {
  const row = await db.selectFrom("market_watch").selectAll().where("account_id", "=", accountId).executeTakeFirst();
  return { watch: row ? { filters: MarketFilters.parse(row.filters), since: row.created_at.toISOString() } : null };
}

/** Other filters start it anew, so nobody hears about campaigns that were there when they asked. */
export async function setMarketWatch(db: Db, accountId: string, filters: MarketFilters, now: Date): Promise<MarketWatchDto> {
  const row = { filters: JSON.stringify(filters), created_at: now };
  await db.insertInto("market_watch").values({ account_id: accountId, ...row }).onConflict((oc) => oc.column("account_id").doUpdateSet(row)).execute();
  return marketWatch(db, accountId);
}

export async function dropMarketWatch(db: Db, accountId: string): Promise<MarketWatchDto> {
  await db.deleteFrom("market_watch").where("account_id", "=", accountId).execute();
  return { watch: null };
}
