/**
 * The tags of a campaign. Builders pick suggested ones or write their own; operators merge two spellings into one tag, file
 * a tag under a category, or take it out of use. Every tag in use has a row, so a decision about it holds for the next
 * campaign too.
 */
import { MAX_TAGS, suggestedTag, tagProblem, tagSlug, toTag, toTags, type OperatorTagBody, type OpsTagDto, type TagDto, type TagGroup } from "@proba/shared";
import type { Ctx } from "../context.js";
import { sql, type Db, type Tx } from "../db/index.js";
import { badRequest, conflict, notFound } from "../http/errors.js";

export interface CampaignTags {
  tags: TagDto[];
  groups: TagGroup[];
}
const NONE: CampaignTags = { tags: [], groups: [] };

export async function tagsOf(db: Db | Tx, campaignIds: string[]): Promise<Map<string, CampaignTags>> {
  if (!campaignIds.length) return new Map();
  const rows = await db
    .selectFrom("campaign_tag as ct")
    .innerJoin("tag as t", "t.slug", "ct.slug")
    .select(["ct.campaign_id", "t.slug", "t.label", "t.category"])
    .where("ct.campaign_id", "in", campaignIds)
    .orderBy("ct.position")
    .execute();
  const out = new Map<string, CampaignTags>();
  for (const r of rows) {
    const c = out.get(r.campaign_id) ?? { tags: [], groups: [] };
    c.tags.push({ slug: r.slug, label: r.label });
    const group = suggestedTag(r.slug)?.group ?? r.category;
    if (group && !c.groups.includes(group)) c.groups.push(group);
    out.set(r.campaign_id, c);
  }
  return out;
}

export const campaignTags = async (db: Db | Tx, campaignId: string): Promise<CampaignTags> => (await tagsOf(db, [campaignId])).get(campaignId) ?? NONE;

/** Why these tags cannot be used, before anything is written. */
export function assertTags(raw: readonly string[]): TagDto[] {
  for (const r of raw) {
    const problem = tagProblem(r);
    if (problem) throw badRequest("bad_tag", problem, { tag: r });
  }
  const tags = toTags(raw);
  if (tags.length > MAX_TAGS) throw badRequest("too_many_tags", `A campaign has at most ${MAX_TAGS} tags.`);
  return tags;
}

/**
 * Builders choose tags side by side; an operator's decision about one waits for them and they for it. So a merge or a
 * removal sees every campaign that uses the tag, and nobody holds one tag while waiting for another.
 */
const choosing = (tx: Tx) => sql`SELECT pg_advisory_xact_lock_shared(hashtext('tags'))`.execute(tx);
const deciding = (tx: Tx) => sql`SELECT pg_advisory_xact_lock(hashtext('tags'))`.execute(tx);

const rowsOf = async (db: Db | Tx, slugs: string[]) =>
  slugs.length ? db.selectFrom("tag").select(["slug", "label", "merged_into", "removed_at"]).where("slug", "in", slugs).execute() : [];

/** The tags these stand for today: a link to a tag that was merged leads to the one it became. */
export async function tagsNow(db: Db, slugs: string[]): Promise<string[]> {
  const rows = await rowsOf(db, slugs);
  return [...new Set(slugs.map((s) => rows.find((r) => r.slug === s)?.merged_into ?? s))];
}

/** In one order, so two campaigns that share new tags cannot wait on each other. */
const inOrder = (tags: TagDto[]) => [...tags].sort((a, b) => (a.slug < b.slug ? -1 : 1));

/** Replace the campaign's tags. An operator's decision about a tag applies: merged ones become the tag they were merged into. */
export async function setTags(tx: Tx, campaignId: string, raw: readonly string[], by: string | null): Promise<TagDto[]> {
  const asked = assertTags(raw);
  const slugs: string[] = [];
  if (asked.length) {
    await choosing(tx);
    await tx.insertInto("tag").values(inOrder(asked).map((t) => ({ ...t, created_by: by }))).onConflict((oc) => oc.column("slug").doNothing()).execute();
    const rows = await rowsOf(tx, asked.map((t) => t.slug));
    const targets = await rowsOf(tx, rows.flatMap((r) => r.merged_into ?? []));
    for (const t of asked) {
      const row = rows.find((r) => r.slug === t.slug)!;
      const used = targets.find((r) => r.slug === row.merged_into) ?? row;
      if (used.removed_at) throw badRequest("bad_tag", `"${row.label}" is not used on Proba. Pick another tag.`, { tag: t.label });
      if (!slugs.includes(used.slug)) slugs.push(used.slug);
    }
  }
  await tx.deleteFrom("campaign_tag").where("campaign_id", "=", campaignId).execute();
  if (slugs.length) await tx.insertInto("campaign_tag").values(slugs.map((slug, i) => ({ campaign_id: campaignId, slug, position: i + 1 }))).execute();
  return (await campaignTags(tx, campaignId)).tags;
}

// ---------- For operators ----------

/** Tags builders wrote themselves, the newest first. */
export async function ownTags(db: Db): Promise<OpsTagDto[]> {
  const rows = await db
    .selectFrom("tag as t")
    .leftJoin("tag as m", "m.slug", "t.merged_into")
    .select(["t.slug", "t.label", "t.category", "t.removed_at", "m.slug as into_slug", "m.label as into_label"])
    .select(sql<string>`(SELECT count(*) FROM campaign_tag ct JOIN campaign c ON c.id = ct.campaign_id WHERE ct.slug = t.slug AND c.deleted_at IS NULL)`.as("campaigns"))
    .orderBy("t.created_at", "desc")
    .limit(1000)
    .execute();
  return rows
    .filter((r) => !suggestedTag(r.slug))
    .map((r) => ({
      slug: r.slug,
      label: r.label,
      campaigns: Number(r.campaigns),
      group: r.category,
      mergedInto: r.into_slug ? { slug: r.into_slug, label: r.into_label! } : null,
      removedAt: r.removed_at?.toISOString() ?? null,
    }));
}

export async function decideTag(ctx: Ctx, raw: string, body: OperatorTagBody, operatorId: string, now: Date): Promise<void> {
  const slug = tagSlug(raw);
  if (suggestedTag(slug)) throw conflict("suggested_tag", "This is one of Proba's own tags. Only tags builders wrote can be changed.");
  const touched = await ctx.db.transaction().execute(async (tx) => {
    await deciding(tx);
    const tag = await tx.selectFrom("tag").selectAll().where("slug", "=", slug).executeTakeFirst();
    if (!tag) throw notFound("Tag not found");
    if (body.action === "group") {
      await tx.updateTable("tag").set({ category: body.group }).where("slug", "=", slug).execute();
      return campaignsWith(tx, slug);
    }
    if (body.action === "restore") {
      await tx.updateTable("tag").set({ merged_into: null, removed_at: null }).where("slug", "=", slug).execute();
      return [];
    }
    if (body.action === "remove") {
      const used = await campaignsWith(tx, slug);
      await tx.deleteFrom("campaign_tag").where("slug", "=", slug).execute();
      await tx.updateTable("tag").set({ removed_at: now, merged_into: null }).where("slug", "=", slug).execute();
      return used;
    }
    const into = await targetOf(tx, body.into, operatorId);
    if (into === slug) throw conflict("same_tag", "These are the same tag already.");
    const used = await campaignsWith(tx, slug);
    // A campaign that has both keeps one.
    await sql`INSERT INTO campaign_tag (campaign_id, slug, position) SELECT campaign_id, ${into}, position FROM campaign_tag WHERE slug = ${slug} ON CONFLICT DO NOTHING`.execute(tx);
    await tx.deleteFrom("campaign_tag").where("slug", "=", slug).execute();
    await tx.updateTable("tag").set({ merged_into: into, removed_at: null }).where((eb) => eb.or([eb("slug", "=", slug), eb("merged_into", "=", slug)])).execute();
    return used;
  });
  for (const campaignId of touched) ctx.bus.publish({ type: "campaign.updated", campaignId });
}

const campaignsWith = async (tx: Tx, slug: string): Promise<string[]> => (await tx.selectFrom("campaign_tag").select("campaign_id").where("slug", "=", slug).execute()).map((r) => r.campaign_id);

/** The tag to merge into, by any of its names. */
async function targetOf(tx: Tx, raw: string, by: string): Promise<string> {
  const problem = tagProblem(raw);
  if (problem) throw badRequest("bad_tag", problem, { tag: raw });
  const t = toTag(raw);
  await tx.insertInto("tag").values({ ...t, created_by: by }).onConflict((oc) => oc.column("slug").doNothing()).execute();
  const [asked] = await rowsOf(tx, [t.slug]);
  const row = asked!.merged_into ? (await rowsOf(tx, [asked!.merged_into]))[0]! : asked!;
  if (row.removed_at) throw conflict("tag_removed", `"${row.label}" was taken out of use. Restore it first, or pick another.`);
  return row.slug;
}
