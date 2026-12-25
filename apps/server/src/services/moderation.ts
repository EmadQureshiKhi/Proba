/**
 * Reports that something is wrong with a campaign, and what operators do about it: take it off the public list, close it,
 * put it back, or decide nothing is wrong. Closing never takes money from a tester: work handed in is still decided and
 * paid, and steps in progress keep the usual time to finish.
 */
import { createHash } from "node:crypto";
import type { OperatorCampaignBody, OpsCampaignDto, OpsCampaignsDto, ReportCampaignBody } from "@proba/shared";
import type { Ctx } from "../context.js";
import { sql, type Db, type Tx } from "../db/index.js";
import type { Account, Campaign } from "../db/types.js";
import { conflict } from "../http/errors.js";
import { startClosingInTx } from "./campaigns.js";
import { sharedBrowser } from "./devices.js";
import { appendLedger } from "./ledger.js";
import { tagsOf } from "./tags.js";

/** How long a visitor's address (as a hash) stays with their report, to keep it to one each. */
const VISITOR_KEY_S = 30 * 86_400;

/** One open report per account or visitor; sending another changes it. */
export async function reportCampaign(ctx: Ctx, c: Campaign, reporter: Account | null, ip: string | null, body: ReportCampaignBody, now: Date): Promise<void> {
  if (c.status !== "live" && c.status !== "closing") throw conflict("not_live", "This campaign has ended.");
  if (reporter?.id === c.builder_id) throw conflict("own_campaign", "This is your own campaign.");
  const key = reporter?.id ?? `visitor:${createHash("sha256").update(`proba:report:${ip ?? "unknown"}`).digest("hex")}`;
  const values = { reason: body.reason, note: body.note || null, created_at: now };
  await ctx.db
    .insertInto("campaign_report")
    .values({ campaign_id: c.id, reporter_id: reporter?.id ?? null, reporter_key: key, ...values })
    .onConflict((oc) => oc.columns(["campaign_id", "reporter_key"]).where("resolved_at", "is", null).doUpdateSet(values))
    .execute();
}

export async function forgetVisitors(db: Db, now: Date): Promise<void> {
  await db
    .updateTable("campaign_report")
    .set({ reporter_key: sql<string>`id::text` })
    .where("reporter_key", "like", "visitor:%")
    .where("created_at", "<", new Date(now.getTime() - VISITOR_KEY_S * 1000))
    .execute();
}

const settle = (tx: Tx, campaignId: string, resolution: "hidden" | "stopped" | "dismissed", now: Date) =>
  tx.updateTable("campaign_report").set({ resolved_at: now, resolution }).where("campaign_id", "=", campaignId).where("resolved_at", "is", null).execute();

export async function operatorDecides(ctx: Ctx, campaignId: string, { action, note }: OperatorCampaignBody, now: Date): Promise<void> {
  await ctx.db.transaction().execute(async (tx) => {
    const c = await tx.selectFrom("campaign").selectAll().where("id", "=", campaignId).forUpdate().executeTakeFirstOrThrow();
    if (action === "dismiss") return settle(tx, c.id, "dismissed", now);
    if (action === "show") {
      if (!c.hidden_at) return;
      await tx.updateTable("campaign").set({ hidden_at: null, hidden_note: null, updated_at: now }).where("id", "=", c.id).execute();
      await appendLedger(tx, { campaignId: c.id, type: "campaign.shown", refId: c.id });
      return;
    }
    if (c.status !== "live") throw conflict("not_live", "This campaign is not live, so there is nothing to take down.");
    if (action === "hide") {
      await tx.updateTable("campaign").set({ hidden_at: now, hidden_note: note!, updated_at: now }).where("id", "=", c.id).execute();
      await appendLedger(tx, { campaignId: c.id, type: "campaign.hidden", refId: c.id, data: { note } });
      return settle(tx, c.id, "hidden", now);
    }
    await startClosingInTx(tx, c, now, "operator");
    await tx.updateTable("campaign").set({ stopped_at: now, stopped_note: note! }).where("id", "=", c.id).execute();
    await appendLedger(tx, { campaignId: c.id, type: "campaign.stopped", refId: c.id, data: { note } });
    return settle(tx, c.id, "stopped", now);
  });
  ctx.bus.publish({ type: "campaign.updated", campaignId });
}

/** The last change of wording or tags since an operator hid the campaign `c`. */
const changedSince = sql<Date | null>`(SELECT max(l.created_at) FROM ledger_event l WHERE l.campaign_id = c.id AND l.type IN ('campaign.reworded', 'campaign.listing') AND l.created_at > c.hidden_at)`;

/** Campaigns waiting for an operator: reported, or hidden and changed since. `newest`: when the last of them came in. */
export async function waitingForOperator(db: Db): Promise<{ campaigns: number; newest: Date | null }> {
  const r = await db
    .selectFrom("campaign as c")
    .leftJoin("campaign_report as r", (j) => j.onRef("r.campaign_id", "=", "c.id").on("r.resolved_at", "is", null))
    .select((eb) => [eb.fn.count<string>("c.id").distinct().as("n"), sql<Date | null>`max(greatest(r.created_at, ${changedSince}))`.as("newest")])
    .where((eb) => eb.or([eb("r.id", "is not", null), eb.and([eb("c.hidden_at", "is not", null), eb("c.status", "=", "live"), eb(changedSince, "is not", null)])]))
    .executeTakeFirstOrThrow();
  return { campaigns: Number(r.n), newest: r.newest };
}

/** Everything an operator may want to look at. A campaign is in the first list it belongs to. */
export async function opsCampaigns(db: Db): Promise<OpsCampaignsDto> {
  const [reports, own] = await Promise.all([
    db
      .selectFrom("campaign_report as r")
      .select(["r.id", "r.campaign_id", "r.reporter_id", "r.reason", "r.note", "r.created_at"])
      .select(sql<boolean>`EXISTS (SELECT 1 FROM enrollment e WHERE e.campaign_id = r.campaign_id AND e.tester_id = r.reporter_id)`.as("takes_part"))
      .where("r.resolved_at", "is", null)
      .orderBy("r.created_at", "desc")
      .limit(500)
      .execute(),
    db
      .selectFrom("submission as s")
      .innerJoin("campaign as c", "c.id", "s.campaign_id")
      .select("s.campaign_id")
      .select((eb) => [eb.fn.count<string>("s.tester_id").distinct().as("testers"), eb.fn.countAll<string>().as("steps")])
      .where("s.status", "=", "approved")
      .where("c.status", "in", ["live", "closing"])
      .where(sharedBrowser("c.builder_id", "s.tester_id"))
      .groupBy("s.campaign_id")
      .execute(),
  ]);
  const reported = [...new Set(reports.map((r) => r.campaign_id))];
  const rows = await db
    .selectFrom("campaign as c")
    .innerJoin("account as a", "a.id", "c.builder_id")
    .select(["c.id", "c.slug", "c.title", "c.app_url", "c.status", "c.published_at", "c.listed", "c.hidden_at", "c.hidden_note", "c.stopped_at", "c.stopped_note", "c.standing_key", "a.display_name"])
    .select([
      sql<string>`(SELECT count(*) FROM enrollment e WHERE e.campaign_id = c.id AND e.status = 'active')`.as("testers"),
      sql<string>`(SELECT count(*) FROM submission s WHERE s.campaign_id = c.id AND s.status = 'approved')`.as("approved"),
      changedSince.as("changed_at"),
    ])
    .where("c.deleted_at", "is", null)
    .where((eb) =>
      eb.or([
        eb.and([eb("c.status", "in", ["live", "closing"]), eb.or([eb("c.listed", "=", true), eb("c.hidden_at", "is not", null)])]),
        eb.and([eb("c.standing_key", "is not", null), eb("c.published_at", ">", new Date(Date.now() - 60 * 86_400_000))]),
        ...(reported.length ? [eb("c.id", "in", reported)] : []),
        ...(own.length ? [eb("c.id", "in", own.map((o) => o.campaign_id))] : []),
      ]),
    )
    .orderBy("c.published_at", "desc")
    .limit(500)
    .execute();
  const tags = await tagsOf(db, rows.map((r) => r.id));
  const dtos = rows.map((r): OpsCampaignDto => {
    const o = own.find((x) => x.campaign_id === r.id);
    return {
      id: r.id,
      slug: r.slug,
      title: r.title,
      builderName: r.display_name,
      appUrl: r.app_url,
      status: r.status,
      publishedAt: r.published_at?.toISOString() ?? null,
      listed: r.listed,
      hidden: r.hidden_at ? { at: r.hidden_at.toISOString(), note: r.hidden_note ?? "" } : null,
      changedAt: r.changed_at?.toISOString() ?? null,
      stopped: r.stopped_at ? { at: r.stopped_at.toISOString(), note: r.stopped_note ?? "" } : null,
      tags: tags.get(r.id)?.tags ?? [],
      testers: Number(r.testers),
      approved: Number(r.approved),
      ownBrowser: { testers: Number(o?.testers ?? 0), steps: Number(o?.steps ?? 0) },
      reports: reports
        .filter((x) => x.campaign_id === r.id)
        .map((x) => ({ id: x.id, reason: x.reason, note: x.note, at: x.created_at.toISOString(), from: x.takes_part ? "tester" : x.reporter_id ? "account" : "visitor" })),
    };
  });
  const practice = new Set(rows.filter((r) => r.standing_key).map((r) => r.id));
  const out: OpsCampaignsDto = { reported: [], hidden: [], worthALook: [], listed: [], practice: [] };
  for (const c of dtos) (c.reports.length ? out.reported : practice.has(c.id) ? out.practice : c.hidden ? out.hidden : c.ownBrowser.steps ? out.worthALook : out.listed).push(c);
  // Hidden ones their builder changed since come first, and of the reports the one waiting longest.
  out.hidden.sort((a, b) => Number(Boolean(b.changedAt)) - Number(Boolean(a.changedAt)));
  out.reported.sort((a, b) => Date.parse(a.reports.at(-1)!.at) - Date.parse(b.reports.at(-1)!.at));
  return out;
}
