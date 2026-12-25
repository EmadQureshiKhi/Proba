/**
 * What a builder sees and decides about the testers of a campaign: who they are, how their earlier steps went, hints that
 * two accounts are one person, and a list of testers they take no new steps from.
 *
 * Blocking never touches money: what was handed in is still decided (and approved when nobody looks), running steps can be
 * finished, and steps done once a day go on to their last day.
 */
import type { CampaignTesterDto, TesterFlagsDto, TrackRecordDto } from "@proba/shared";
import type { Ctx } from "../context.js";
import { sql, type Db, type Tx } from "../db/index.js";
import type { Campaign } from "../db/types.js";
import { conflict, notFound } from "../http/errors.js";
import { sharedBrowser } from "./devices.js";
import { isIdle, placesOf } from "./places.js";
import { testerLabels } from "./pseudonym.js";

/** Builders who take no new steps from this tester: they blocked them, or somebody used in the same browser. */
export async function blockedBy(db: Db | Tx, testerId: string): Promise<Set<string>> {
  const rows = await db
    .selectFrom("tester_block as b")
    .innerJoin("account as a", (j) => j.on("a.id", "=", testerId))
    .select("b.builder_id")
    .distinct()
    .where((eb) => eb.or([eb("b.tester_id", "=", testerId), sharedBrowser("b.tester_id", "a.id")]))
    .execute();
  return new Set(rows.map((r) => r.builder_id));
}

export const isBlocked = async (db: Db | Tx, builderId: string, testerId: string): Promise<boolean> => (await blockedBy(db, testerId)).has(builderId);

export async function blockTester(ctx: Ctx, c: Campaign, testerId: string, note: string | null, now: Date): Promise<void> {
  if (testerId === c.builder_id) throw conflict("own_account", "This is your own account.");
  const joined = await ctx.db.selectFrom("enrollment").select("id").where("campaign_id", "=", c.id).where("tester_id", "=", testerId).executeTakeFirst();
  if (!joined) throw notFound("Tester not found");
  await ctx.db
    .insertInto("tester_block")
    .values({ builder_id: c.builder_id, tester_id: testerId, note, created_at: now })
    .onConflict((oc) => oc.columns(["builder_id", "tester_id"]).doUpdateSet({ note }))
    .execute();
  await tell(ctx, c.builder_id, testerId);
}

export async function unblockTester(ctx: Ctx, c: Campaign, testerId: string): Promise<void> {
  await ctx.db.deleteFrom("tester_block").where("builder_id", "=", c.builder_id).where("tester_id", "=", testerId).execute();
  await tell(ctx, c.builder_id, testerId);
}

/** Open pages of both sides follow, in every campaign of this builder the tester is in. */
async function tell(ctx: Ctx, builderId: string, testerId: string): Promise<void> {
  const rows = await ctx.db
    .selectFrom("enrollment as e")
    .innerJoin("campaign as c", "c.id", "e.campaign_id")
    .select("c.id")
    .where("c.builder_id", "=", builderId)
    .where("e.tester_id", "=", testerId)
    .where("c.status", "in", ["live", "closing"])
    .execute();
  for (const { id } of rows) ctx.bus.publish({ type: "campaign.updated", campaignId: id });
}

/**
 * Steps decided for these testers, leaving out campaigns of a builder they share a browser with. The same step of Proba's
 * practice campaigns counts once, however often one was joined. Testers, builders and the check on joining all read this.
 */
export async function trackRecords(db: Db | Tx, testerIds: string[]): Promise<Map<string, TrackRecordDto>> {
  if (!testerIds.length) return new Map();
  const [accounts, counts] = await Promise.all([
    db.selectFrom("account").select(["id", "created_at"]).where("id", "in", testerIds).execute(),
    db
      .selectFrom("submission as s")
      .innerJoin("campaign as c", "c.id", "s.campaign_id")
      .innerJoin("step_def as d", "d.id", "s.step_def_id")
      .select("s.tester_id")
      .select([
        sql<string>`count(DISTINCT CASE WHEN c.standing_key IS NULL THEN s.id::text ELSE c.standing_key || ' ' || d.position END) FILTER (WHERE s.status = 'approved')`.as("approved"),
        sql<string>`count(*) FILTER (WHERE s.status = 'rejected')`.as("rejected"),
        sql<string>`count(DISTINCT coalesce(c.standing_key, s.campaign_id::text)) FILTER (WHERE s.status = 'approved')`.as("campaigns"),
      ])
      .where("s.tester_id", "in", testerIds)
      .where((eb) => eb.not(sharedBrowser("c.builder_id", "s.tester_id")))
      .groupBy("s.tester_id")
      .execute(),
  ]);
  const by = new Map(counts.map((r) => [r.tester_id, r]));
  return new Map(
    accounts.map((a) => {
      const r = by.get(a.id);
      return [a.id, { approved: Number(r?.approved ?? 0), rejected: Number(r?.rejected ?? 0), campaigns: Number(r?.campaigns ?? 0), since: a.created_at.toISOString() }];
    }),
  );
}

export const approvedSteps = async (db: Db | Tx, testerId: string): Promise<number> => (await trackRecords(db, [testerId])).get(testerId)?.approved ?? 0;

/** What two addresses of one connection have in common: all of an IPv4 address, the first half of an IPv6 one. */
export function networkKey(ip: string | null): string | null {
  if (!ip) return null;
  const v4 = ip.match(/(\d{1,3}(?:\.\d{1,3}){3})$/)?.[1];
  if (v4) return v4;
  const [head = "", tail] = ip.toLowerCase().split("%")[0]!.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = tail === undefined ? left : [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  return groups.length === 8 ? groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":") : null;
}

async function flagsOf(db: Db, c: Campaign, rows: Array<{ tester_id: string; ip: string | null }>): Promise<Map<string, TesterFlagsDto>> {
  const ids = rows.map((r) => r.tester_id);
  const browsers = ids.length ? await db.selectFrom("account_device").select(["account_id", "device_hash"]).where("account_id", "in", [...ids, c.builder_id]).execute() : [];
  const usedBy = new Map<string, Set<string>>();
  for (const b of browsers) usedBy.set(b.device_hash, (usedBy.get(b.device_hash) ?? new Set()).add(b.account_id));
  const net = new Map(rows.map((r) => [r.tester_id, networkKey(r.ip)]));
  return new Map(
    ids.map((id) => {
      const shared = new Set([...usedBy.values()].filter((s) => s.has(id)).flatMap((s) => [...s]));
      const mine = net.get(id);
      return [id, { sameBrowser: ids.filter((x) => x !== id && shared.has(x)).length, sameNetwork: mine ? ids.filter((x) => x !== id && net.get(x) === mine).length : 0, ownBrowser: shared.has(c.builder_id) }];
    }),
  );
}

export async function campaignTesters(db: Db, c: Campaign, now: Date): Promise<CampaignTesterDto[]> {
  const rows = await db
    .selectFrom("enrollment as e")
    .innerJoin("account as a", "a.id", "e.tester_id")
    .leftJoin("tester_block as b", (j) => j.onRef("b.tester_id", "=", "e.tester_id").on("b.builder_id", "=", c.builder_id))
    .select(["e.id", "e.tester_id", "e.status", "e.ip", "e.active_since", "a.display_name", "a.country_declared", "b.created_at as blocked_at", "b.note as blocked_note"])
    .select([
      sql<string>`(SELECT count(*) FROM submission s WHERE s.campaign_id = e.campaign_id AND s.tester_id = e.tester_id)`.as("submitted"),
      sql<string>`(SELECT count(*) FROM submission s WHERE s.campaign_id = e.campaign_id AND s.tester_id = e.tester_id AND s.status IN ('pending_review', 'appealed'))`.as("in_review"),
      sql<string>`(SELECT count(*) FROM submission s WHERE s.campaign_id = e.campaign_id AND s.tester_id = e.tester_id AND s.status = 'approved')`.as("approved"),
      sql<string>`(SELECT count(*) FROM submission s WHERE s.campaign_id = e.campaign_id AND s.tester_id = e.tester_id AND s.status = 'rejected')`.as("rejected"),
      sql<string>`(SELECT count(*) FROM payout p WHERE p.campaign_id = e.campaign_id AND p.payee_account_id = e.tester_id AND p.kind <> 'refund' AND p.status = 'paid')`.as("paid"),
      sql<bigint>`(SELECT coalesce(sum(p.amount_shannons), 0)::int8 FROM payout p WHERE p.campaign_id = e.campaign_id AND p.payee_account_id = e.tester_id AND p.kind <> 'refund' AND p.status = 'paid')`.as("paid_shannons"),
      sql<Date>`greatest(e.active_since,
        (SELECT max(greatest(s.created_at, s.decided_at)) FROM submission s WHERE s.campaign_id = e.campaign_id AND s.tester_id = e.tester_id),
        (SELECT max(k.started_at) FROM claim k WHERE k.enrollment_id = e.id),
        (SELECT max(p.paid_at) FROM payout p WHERE p.campaign_id = e.campaign_id AND p.payee_account_id = e.tester_id AND p.kind <> 'refund'))`.as("last_at"),
    ])
    .where("e.campaign_id", "=", c.id)
    .orderBy("last_at", "desc")
    .execute();
  const ids = rows.map((r) => r.tester_id);
  const [records, flags, places] = await Promise.all([trackRecords(db, ids), flagsOf(db, c, rows), placesOf(db, [c.id], now)]);
  const labels = testerLabels(c.id, ids);
  const idle = new Set(places.filter((p) => isIdle(p, now)).map((p) => p.testerId));
  return rows.map((r) => ({
    testerId: r.tester_id,
    tester: labels.get(r.tester_id)!,
    displayName: r.display_name,
    country: r.country_declared,
    joinedAt: r.active_since.toISOString(),
    lastAt: r.last_at.toISOString(),
    place: r.status !== "active" ? "released" : idle.has(r.tester_id) ? "idle" : "held",
    submitted: Number(r.submitted),
    inReview: Number(r.in_review),
    approved: Number(r.approved),
    rejected: Number(r.rejected),
    paid: Number(r.paid),
    paidShannons: r.paid_shannons.toString(),
    flags: flags.get(r.tester_id)!,
    record: records.get(r.tester_id)!,
    blocked: r.blocked_at ? { at: r.blocked_at.toISOString(), note: r.blocked_note } : null,
  }));
}
