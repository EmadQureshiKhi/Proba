/** The public list, reports, and what operators decide about campaigns and tags, played by the mock with the shared rules. */
import {
  MAX_TAGS,
  deviceOf,
  marketPage,
  tagsAsked,
  proofTypesOf,
  shannonsToUsd,
  suggestedTag,
  tagProblem,
  tagSlug,
  toTag,
  toTags,
  type CampaignReportReason,
  type MarketCampaignDto,
  type MarketDto,
  type MarketQuery,
  type OpsCampaignDto,
  type OpsCampaignsDto,
  type OpsTagDto,
  type OperatorTagBody,
  type TagDto,
  type TagGroup,
} from "@proba/shared";
import { SAMPLE_MERCHANT_PUBKEY, budgetOf, getDb, type MCampaign } from "./db";
import { isBlocked, slotsLeft, trackRecord } from "./places";
import { liveUuid } from "./util";

export interface MTag {
  slug: string;
  label: string;
  group: TagGroup | null;
  mergedInto: string | null;
  removedAt: string | null;
  createdAt: string;
}
export interface MReport {
  id: string;
  campaignId: string;
  key: string;
  reason: CampaignReportReason;
  note: string | null;
  at: string;
  from: "tester" | "account" | "visitor";
}

type Refuse = (status: 400 | 404 | 409, code: string, message: string) => Error;

/** A builder's tags as the campaign keeps them, with the operator's decisions applied. */
export function pickTags(raw: readonly string[], refuse: Refuse): string[] {
  for (const r of raw) {
    const problem = tagProblem(r);
    if (problem) throw refuse(400, "bad_tag", problem);
  }
  const asked = toTags(raw);
  if (asked.length > MAX_TAGS) throw refuse(400, "too_many_tags", `A campaign has at most ${MAX_TAGS} tags.`);
  const out: string[] = [];
  for (const t of asked) {
    const row = keep(t);
    const used = row.mergedInto ? known(row.mergedInto) : row;
    if (used.removedAt) throw refuse(400, "bad_tag", `"${row.label}" is not used on Proba. Pick another tag.`);
    if (!out.includes(used.slug)) out.push(used.slug);
  }
  return out;
}
const rows = () => (getDb().tags ??= []);
const known = (slug: string): MTag => {
  const own = rows().find((t) => t.slug === slug);
  if (own) return own;
  const s = suggestedTag(slug);
  return { slug, label: s?.label ?? slug, group: s?.group ?? null, mergedInto: null, removedAt: null, createdAt: "" };
};
/** A tag a builder wrote gets a row, so a decision about it holds for the next campaign too. */
function keep(t: TagDto): MTag {
  if (!suggestedTag(t.slug) && !rows().some((x) => x.slug === t.slug)) rows().push({ ...t, group: null, mergedInto: null, removedAt: null, createdAt: new Date().toISOString() });
  return known(t.slug);
}
export const tagsOf = (c: MCampaign): TagDto[] => (c.tags ?? []).map((slug) => ({ slug, label: known(slug).label }));

const open = (c: MCampaign): boolean => {
  if (c.status !== "live" || !c.listed || c.hidden || c.pause || (c.closesAt && Date.parse(c.closesAt) <= Date.now())) return false;
  const prices = c.steps.filter((s) => s.kind !== "reproduction").map((s) => BigInt(s.payoutShannons));
  return slotsLeft(c) > 0 && prices.length > 0 && BigInt(budgetOf(c).availableShannons) >= prices.reduce((a, b) => (b < a ? b : a));
};

export function market(q: MarketQuery): MarketDto {
  const d = getDb();
  const me = d.accounts.find((a) => a.id === d.sessionId && a.role === "tester");
  const list = d.campaigns
    .filter((c) => open(c) && !(me && isBlocked(c.builderId, me.id)))
    .map((c): MarketCampaignDto => {
      const perTester = c.steps.reduce((a, s) => a + BigInt(s.payoutShannons) * BigInt(s.maxPerTester), 0n);
      return {
        id: c.id,
        slug: c.slug,
        title: c.title,
        builderName: c.builderName,
        appHost: new URL(c.appUrl).host.replace(/^www\./, ""),
        tags: tagsOf(c),
        groups: [...new Set((c.tags ?? []).flatMap((t) => known(t).group ?? []))],
        publishedAt: c.publishedAt!,
        closesAt: c.closesAt ?? null,
        slotsLeft: slotsLeft(c),
        testerCap: c.testerCap,
        perTesterShannons: perTester.toString(),
        ckbUsdRate: c.ckbUsdRate,
        perTesterUsd: Math.round(shannonsToUsd(perTester, c.ckbUsdRate) * 100) / 100,
        steps: c.steps.map((s) => ({ title: s.title, kind: s.kind })),
        proofs: [...new Set(c.steps.flatMap((s) => proofTypesOf(s)))],
        device: deviceOf(c.steps),
        demo: c.demo,
        sampleMerchant: c.appNodePubkey === SAMPLE_MERCHANT_PUBKEY,
        practice: Boolean(c.practice),
        joined: Boolean(me && c.enrolled.includes(me.id)),
        minApproved: c.minApproved ?? 0,
        fits: !c.minApproved || Boolean(me && (c.enrolled.includes(me.id) || trackRecord(me.id).approved >= c.minApproved)),
      };
    });
  return marketPage(list, q.tag ? { ...q, tag: tagsAsked(q).map((s) => known(s).mergedInto ?? s).join() } : q);
}

export function report(c: MCampaign, reason: CampaignReportReason, note: string | null): void {
  const d = getDb();
  const me = d.sessionId;
  const reports = (d.reports ??= []);
  const key = me ?? "visitor";
  const next: MReport = { id: liveUuid(), campaignId: c.id, key, reason, note, at: new Date().toISOString(), from: me ? (c.enrolled.includes(me) ? "tester" : "account") : "visitor" };
  const i = reports.findIndex((r) => r.campaignId === c.id && r.key === key);
  if (i < 0) reports.push(next);
  else reports[i] = next;
}
export function settleReports(campaignId: string): void {
  const d = getDb();
  d.reports = (d.reports ?? []).filter((r) => r.campaignId !== campaignId);
}
/** Reported campaigns, and hidden ones their builder changed since. */
export const openReports = (): number => {
  const d = getDb();
  return new Set([...(d.reports ?? []).map((r) => r.campaignId), ...d.campaigns.filter((c) => c.hidden && c.changedAt && c.status === "live").map((c) => c.id)]).size;
};

export function opsCampaigns(): OpsCampaignsDto {
  const d = getDb();
  const out: OpsCampaignsDto = { reported: [], hidden: [], worthALook: [], listed: [], practice: [] };
  for (const c of [...d.campaigns].sort((a, b) => Date.parse(b.publishedAt ?? b.createdAt) - Date.parse(a.publishedAt ?? a.createdAt))) {
    const running = c.status === "live" || c.status === "closing";
    const own = Object.entries(c.flags ?? {}).filter(([, f]) => f.ownBrowser).map(([id]) => id);
    const ownSteps = running ? d.submissions.filter((s) => s.campaignId === c.id && s.status === "approved" && own.includes(s.testerId)) : [];
    const dto: OpsCampaignDto = {
      id: c.id,
      slug: c.slug,
      title: c.title,
      builderName: c.builderName,
      appUrl: c.appUrl,
      status: c.status,
      publishedAt: c.publishedAt,
      listed: Boolean(c.listed),
      hidden: c.hidden ?? null,
      changedAt: c.changedAt ?? null,
      stopped: c.stopped ?? null,
      tags: tagsOf(c),
      testers: c.enrolled.length,
      approved: d.submissions.filter((s) => s.campaignId === c.id && s.status === "approved").length,
      ownBrowser: { testers: new Set(ownSteps.map((s) => s.testerId)).size, steps: ownSteps.length },
      reports: (d.reports ?? [])
        .filter((r) => r.campaignId === c.id)
        .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
        .map(({ key: _k, campaignId: _c, ...r }) => r),
    };
    if (dto.reports.length) out.reported.push(dto);
    else if (c.practice) out.practice.push(dto);
    else if (!running) continue;
    else if (dto.hidden) out.hidden.push(dto);
    else if (dto.ownBrowser.steps) out.worthALook.push(dto);
    else if (dto.listed) out.listed.push(dto);
  }
  out.hidden.sort((a, b) => Number(Boolean(b.changedAt)) - Number(Boolean(a.changedAt)));
  out.reported.sort((a, b) => Date.parse(a.reports.at(-1)!.at) - Date.parse(b.reports.at(-1)!.at));
  return out;
}

export function ownTags(): OpsTagDto[] {
  return [...rows()]
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .map((t) => ({
      slug: t.slug,
      label: t.label,
      group: t.group,
      removedAt: t.removedAt,
      mergedInto: t.mergedInto ? { slug: t.mergedInto, label: known(t.mergedInto).label } : null,
      campaigns: getDb().campaigns.filter((c) => c.tags?.includes(t.slug)).length,
    }));
}

export function decideTag(raw: string, body: OperatorTagBody, refuse: Refuse): void {
  const slug = tagSlug(raw);
  const row = rows().find((t) => t.slug === slug);
  if (!row) throw refuse(404, "not_found", "Tag not found");
  const inUse = getDb().campaigns.filter((c) => c.tags?.includes(slug));
  if (body.action === "group") row.group = body.group;
  else if (body.action === "restore") Object.assign(row, { mergedInto: null, removedAt: null });
  else if (body.action === "remove") {
    for (const c of inUse) c.tags = c.tags!.filter((t) => t !== slug);
    Object.assign(row, { removedAt: new Date().toISOString(), mergedInto: null });
  } else {
    const problem = tagProblem(body.into);
    if (problem) throw refuse(400, "bad_tag", problem);
    const asked = keep(toTag(body.into));
    const target = asked.mergedInto ? known(asked.mergedInto) : asked;
    if (target.removedAt) throw refuse(409, "tag_removed", `"${target.label}" was taken out of use. Restore it first, or pick another.`);
    const into = target.slug;
    if (into === slug) throw refuse(409, "same_tag", "These are the same tag already.");
    for (const c of inUse) c.tags = [...new Set(c.tags!.map((t) => (t === slug ? into : t)))];
    for (const t of rows()) if (t.slug === slug || t.mergedInto === slug) Object.assign(t, { mergedInto: into, removedAt: null });
  }
}
