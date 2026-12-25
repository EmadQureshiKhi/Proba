/**
 * The public list of campaigns that take testers right now. A campaign is on it only when its builder listed it and it has
 * a free place and money for a step; everything else stays reachable by its link. The server and the sample-data demo pick,
 * sort and count with the same functions.
 */
import { z } from "zod";
import { DEVICES, PROOF_TYPES, type ProofConfig, type ProofType, type StepDevice } from "./custom.js";
import { STEP_RULES, type StepKind } from "./steps.js";
import { TAG_GROUPS, TAG_GROUP_IDS, toTag, type TagDto, type TagGroup } from "./tags.js";

/** Who testers read as the builder of a practice campaign. */
export const PRACTICE_BUILDER = "Proba";

/** GET /api/market, one campaign. */
export interface MarketCampaignDto {
  id: string;
  slug: string;
  title: string;
  builderName: string;
  /** The site under test, without the path. */
  appHost: string;
  tags: TagDto[];
  /** Categories its tags belong to. */
  groups: TagGroup[];
  publishedAt: string;
  /** When it ends by itself; null when its builder ends it. */
  closesAt: string | null;
  slotsLeft: number;
  testerCap: number;
  /** What one tester earns with every step done. */
  perTesterShannons: string;
  ckbUsdRate: number;
  perTesterUsd: number;
  steps: Array<{ title: string; kind: StepKind }>;
  /** What testers hand in, over all steps. */
  proofs: ProofType[];
  /** What it can be done on, all steps together; "both" when one step needs a phone and another a computer. */
  device: StepDevice | "both";
  demo: boolean;
  /** The app is Proba's own sample shop. */
  sampleMerchant: boolean;
  /** One of Proba's own practice campaigns, which are always open on testnet. */
  practice: boolean;
  /** The viewer has a place in it. */
  joined: boolean;
  /** Approved steps a new tester must have; 0 when everybody can join. */
  minApproved: number;
  /** The viewer has them. */
  fits: boolean;
}

export const MARKET_SORTS = ["newest", "pay", "places", "ending"] as const;
export type MarketSort = (typeof MARKET_SORTS)[number];
export const MARKET_PAGE = 24;

const flag = <T extends string>(values: readonly [T, ...T[]]) => z.enum(values).optional().catch(undefined);
/** Every filter is optional, and one that means nothing is ignored, so an old link still opens the list. */
export const MarketQuery = z.object({
  q: z.string().trim().max(60).optional().catch(undefined),
  group: flag(TAG_GROUP_IDS as [TagGroup, ...TagGroup[]]),
  /** One or more tags, comma-separated: campaigns with any of them. */
  tag: z.string().max(200).optional().catch(undefined),
  proof: flag(PROOF_TYPES),
  /** What the tester has: campaigns that can be done on it from start to end. */
  device: flag(DEVICES),
  /** Pays at least this many dollars per tester. */
  min: z.coerce.number().min(0).max(10_000).optional().catch(undefined),
  /** me: only campaigns the viewer has the record for. */
  for: flag(["me"]),
  sort: z.enum(MARKET_SORTS).catch("newest").default("newest"),
  offset: z.coerce.number().int().min(0).max(10_000).catch(0).default(0),
});
export type MarketQuery = z.infer<typeof MarketQuery>;

/** What a tester wants to hear about: the filters of the list, without its order or page. */
export const MarketFilters = MarketQuery.pick({ q: true, group: true, tag: true, proof: true, device: true, min: true, for: true });
export type MarketFilters = z.infer<typeof MarketFilters>;

/** GET, PUT and DELETE /api/me/market-watch: a word when a campaign opens that matches. */
export interface MarketWatchDto {
  watch: { filters: MarketFilters; since: string } | null;
}

export interface MarketDto {
  campaigns: MarketCampaignDto[];
  /** How many match in all. */
  total: number;
  /** Where the next page starts; null on the last one. */
  next: number | null;
  /** Every open campaign, whatever the filters. */
  open: number;
  /** Categories and tags with an open campaign, most used first, and how many. */
  groups: Array<{ id: TagGroup; label: string; count: number }>;
  tags: Array<TagDto & { count: number }>;
}

/** What a step asks testers to hand in. A daily open is checked on the device, so it asks for nothing. */
export function proofTypesOf(step: { kind: StepKind; proofs?: readonly Pick<ProofConfig, "type">[] | null }): ProofType[] {
  if (step.proofs?.length) return [...new Set(step.proofs.map((p) => p.type))];
  if (step.kind === "make_payment") return ["payment"];
  return STEP_RULES[step.kind].recording ? ["recording"] : [];
}

/** The device all steps can be done on together. */
export function deviceOf(steps: ReadonlyArray<{ device?: StepDevice }>): StepDevice | "both" {
  const only = new Set(steps.map((s) => s.device ?? "any").filter((d) => d !== "any"));
  return only.size > 1 ? "both" : ([...only][0] ?? "any");
}

const words = (s: string) => s.normalize("NFKC").toLowerCase();
/** The tags a query asks for, each written in any way: "CKB", "nervos" or "#ckb". */
export const tagsAsked = (q: Pick<MarketQuery, "tag">): string[] => [...new Set((q.tag ?? "").split(",").map((t) => toTag(t).slug).filter(Boolean))];

export function inMarket(c: MarketCampaignDto, q: MarketQuery): boolean {
  if (q.group && !c.groups.includes(q.group)) return false;
  const tags = tagsAsked(q);
  if (tags.length && !c.tags.some((t) => tags.includes(t.slug))) return false;
  if (q.proof && !c.proofs.includes(q.proof)) return false;
  if (q.device && q.device !== "any" && c.device !== "any" && c.device !== q.device) return false;
  if (q.min && c.perTesterUsd < q.min) return false;
  if (q.for === "me" && !c.fits) return false;
  if (!q.q) return true;
  const text = words([c.title, c.builderName, c.appHost, ...c.tags.map((t) => t.label), ...c.steps.map((s) => s.title)].join("\n"));
  return words(q.q).split(/\s+/).every((w) => text.includes(w));
}

const newest = (a: MarketCampaignDto, b: MarketCampaignDto) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt) || a.id.localeCompare(b.id);
const ends = (c: MarketCampaignDto) => (c.closesAt ? Date.parse(c.closesAt) : Number.POSITIVE_INFINITY);
/** Builders' campaigns come before Proba's own. */
const practiceLast = (a: MarketCampaignDto, b: MarketCampaignDto) => Number(a.practice) - Number(b.practice);
const SORTS: Record<MarketSort, (a: MarketCampaignDto, b: MarketCampaignDto) => number> = {
  newest: (a, b) => practiceLast(a, b) || newest(a, b),
  pay: (a, b) => b.perTesterUsd - a.perTesterUsd || newest(a, b),
  places: (a, b) => b.slotsLeft - a.slotsLeft || newest(a, b),
  ending: (a, b) => (ends(a) === ends(b) ? newest(a, b) : ends(a) - ends(b)),
};

/** One page of the list, with what to filter by. */
export function marketPage(all: readonly MarketCampaignDto[], q: MarketQuery): MarketDto {
  const found = all.filter((c) => inMarket(c, q)).sort(SORTS[q.sort]);
  const count = <K>(keys: (c: MarketCampaignDto) => K[]) => {
    const n = new Map<K, number>();
    for (const c of all) for (const k of keys(c)) n.set(k, (n.get(k) ?? 0) + 1);
    return n;
  };
  const labels = new Map(all.flatMap((c) => c.tags.map((t) => [t.slug, t.label] as const)));
  const groups = count((c) => c.groups);
  const end = q.offset + MARKET_PAGE;
  return {
    campaigns: found.slice(q.offset, end),
    total: found.length,
    next: end < found.length ? end : null,
    open: all.length,
    groups: TAG_GROUP_IDS.filter((g) => groups.has(g)).map((id) => ({ id, label: TAG_GROUPS[id], count: groups.get(id)! })),
    tags: [...count((c) => c.tags.map((t) => t.slug))]
      .map(([slug, n]) => ({ slug, label: labels.get(slug)!, count: n }))
      .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
      .slice(0, 30),
  };
}

// ---------- Reports and operators ----------

export const CAMPAIGN_REPORT_REASONS = {
  asks_secret: "It asks for a password, a key or an identity document",
  rewards: "It pays for a rating, a review, a follow or a public install",
  harmful: "The app looks harmful, or pretends to be another one",
  unfair: "Its steps cannot be done, or good work is rejected",
  spam: "Spam, or not a real test",
  other: "Something else",
} as const;
export type CampaignReportReason = keyof typeof CAMPAIGN_REPORT_REASONS;

export const ReportCampaignBody = z
  .object({ reason: z.enum(Object.keys(CAMPAIGN_REPORT_REASONS) as [CampaignReportReason, ...CampaignReportReason[]]), note: z.string().trim().max(500).optional() })
  .refine((b) => b.reason !== "other" || Boolean(b.note), { path: ["note"], message: "Say what is wrong." });
export type ReportCampaignBody = z.infer<typeof ReportCampaignBody>;

/** hide: off the list, still open by its link. stop: closes it. show: back on the list. dismiss: nothing wrong. */
export const OPERATOR_ACTIONS = ["hide", "show", "stop", "dismiss"] as const;
export type OperatorAction = (typeof OPERATOR_ACTIONS)[number];
export const OperatorCampaignBody = z
  .object({ action: z.enum(OPERATOR_ACTIONS), note: z.string().trim().max(300).optional() })
  .refine((b) => (b.action !== "hide" && b.action !== "stop") || (b.note?.length ?? 0) >= 5, { path: ["note"], message: "Say why, in a few words: the builder reads it." });
export type OperatorCampaignBody = z.infer<typeof OperatorCampaignBody>;

export interface CampaignReportDto {
  id: string;
  reason: CampaignReportReason;
  note: string | null;
  at: string;
  /** Who reported it, as far as it helps to judge: a tester of this campaign, somebody signed in, or a visitor. */
  from: "tester" | "account" | "visitor";
}

/** GET /api/ops/campaigns */
export interface OpsCampaignDto {
  id: string;
  slug: string;
  title: string;
  builderName: string;
  appUrl: string;
  status: "draft" | "funding" | "live" | "closing" | "closed";
  publishedAt: string | null;
  listed: boolean;
  hidden: { at: string; note: string } | null;
  /** Hidden, and its builder changed the wording or the tags since: worth another look. */
  changedAt: string | null;
  stopped: { at: string; note: string } | null;
  tags: TagDto[];
  testers: number;
  approved: number;
  /** Testers with approved steps who used the builder's own browser, and how many steps. */
  ownBrowser: { testers: number; steps: number };
  /** Not looked at yet, newest first. */
  reports: CampaignReportDto[];
}
export interface OpsCampaignsDto {
  /** Proba's own practice campaigns, also ones closed lately: an operator reads what testers answered. */
  practice: OpsCampaignDto[];
  reported: OpsCampaignDto[];
  /** Approved steps by testers in the builder's own browser. */
  worthALook: OpsCampaignDto[];
  hidden: OpsCampaignDto[];
  listed: OpsCampaignDto[];
}

/** GET /api/ops/tags: tags builders wrote themselves, and what was decided about them. */
export interface OpsTagDto extends TagDto {
  campaigns: number;
  group: TagGroup | null;
  /** Every use of it counts as this tag. */
  mergedInto: TagDto | null;
  removedAt: string | null;
}
export const OperatorTagBody = z.discriminatedUnion("action", [
  z.object({ action: z.literal("merge"), into: z.string().trim().min(1).max(60) }),
  z.object({ action: z.literal("remove") }),
  z.object({ action: z.literal("restore") }),
  z.object({ action: z.literal("group"), group: z.enum(TAG_GROUP_IDS as [TagGroup, ...TagGroup[]]).nullable() }),
]);
export type OperatorTagBody = z.infer<typeof OperatorTagBody>;
