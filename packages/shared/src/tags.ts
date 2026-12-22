/**
 * Tags of a campaign: a few words testers look for, such as CKB or Google Play. Suggested ones have a fixed spelling and
 * belong to a category; a builder can write their own. "nervos", "Ckb" and "CKB" are one tag, so nobody searches twice.
 */
import { checkEventPolicy, checkStepPolicy, plainText } from "./policy.js";

export const MAX_TAGS = 5;
export const MAX_TAG_LENGTH = 24;

export const TAG_GROUPS = {
  blockchain: "Blockchain",
  mobile: "Mobile apps",
  web: "Web apps",
  games: "Games",
  payments: "Payments and shops",
  tools: "Tools and AI",
  community: "Social and learning",
} as const;
export type TagGroup = keyof typeof TAG_GROUPS;
export const TAG_GROUP_IDS = Object.keys(TAG_GROUPS) as TagGroup[];

export interface TagDto {
  slug: string;
  label: string;
}

interface SuggestedTag extends TagDto {
  group: TagGroup;
  /** Other ways to write it, as slugs. */
  also?: string[];
}

export const SUGGESTED_TAGS: SuggestedTag[] = [
  { slug: "ckb", label: "CKB", group: "blockchain", also: ["nervos", "nervos-ckb", "nervos-network", "common-knowledge-base"] },
  { slug: "fiber", label: "Fiber", group: "blockchain", also: ["fiber-network", "nervos-fiber", "ckb-fiber"] },
  { slug: "rgbpp", label: "RGB++", group: "blockchain", also: ["rgb", "rgb-pp"] },
  { slug: "bitcoin", label: "Bitcoin", group: "blockchain", also: ["btc"] },
  { slug: "lightning", label: "Lightning", group: "blockchain", also: ["lightning-network", "bitcoin-lightning"] },
  { slug: "ethereum", label: "Ethereum", group: "blockchain", also: ["eth", "evm"] },
  { slug: "wallet", label: "Wallet", group: "blockchain", also: ["wallets", "crypto-wallet"] },
  { slug: "defi", label: "DeFi", group: "blockchain", also: ["decentralized-finance", "dex"] },
  { slug: "nft", label: "NFT", group: "blockchain", also: ["nfts"] },
  { slug: "google-play", label: "Google Play", group: "mobile", also: ["play-store", "playstore", "google-play-store", "play-console"] },
  { slug: "android", label: "Android", group: "mobile", also: ["android-app", "apk"] },
  { slug: "ios", label: "iOS", group: "mobile", also: ["iphone", "ipad", "ios-app", "apple"] },
  { slug: "testflight", label: "TestFlight", group: "mobile", also: ["test-flight"] },
  { slug: "web-app", label: "Web app", group: "web", also: ["web", "webapp", "web-apps", "website", "site"] },
  { slug: "browser-extension", label: "Browser extension", group: "web", also: ["extension", "chrome-extension", "browser-extensions"] },
  { slug: "game", label: "Game", group: "games", also: ["games", "gaming", "web-game", "mobile-game"] },
  { slug: "payments", label: "Payments", group: "payments", also: ["payment", "pay", "micropayments"] },
  { slug: "shop", label: "Shop", group: "payments", also: ["shops", "store", "shopping", "e-commerce", "ecommerce"] },
  { slug: "finance", label: "Finance", group: "payments", also: ["fintech", "banking"] },
  { slug: "ai", label: "AI", group: "tools", also: ["artificial-intelligence", "llm", "ai-agent", "ai-agents", "agents"] },
  { slug: "dev-tools", label: "Developer tools", group: "tools", also: ["developer-tools", "devtools", "developer-tool", "sdk", "api"] },
  { slug: "productivity", label: "Productivity", group: "tools" },
  { slug: "telegram", label: "Telegram", group: "tools", also: ["telegram-bot", "telegram-app", "telegram-mini-app"] },
  { slug: "social", label: "Social", group: "community", also: ["social-media", "social-network", "chat"] },
  { slug: "education", label: "Education", group: "community", also: ["learning", "e-learning", "edtech"] },
  { slug: "video-audio", label: "Video and audio", group: "community", also: ["video-and-audio", "video", "audio", "music", "streaming"] },
];

const BY_SLUG = new Map<string, SuggestedTag>(SUGGESTED_TAGS.flatMap((t) => [t.slug, ...(t.also ?? [])].map((s) => [s, t] as const)));

/** The suggested tag a slug stands for, under any of its names. */
export const suggestedTag = (slug: string): SuggestedTag | undefined => BY_SLUG.get(slug);

export const cleanLabel = (raw: string): string => plainText(raw).trim().replace(/^#+/, "").replace(/\s+/g, " ").trim();

/** Letters (with the signs that belong to them) and digits of any script, lower case, joined by hyphens. */
export const tagSlug = (raw: string): string =>
  cleanLabel(raw)
    .toLowerCase()
    .replace(/\+\+/g, "pp")
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "");

/** One tag for every spelling of it. */
export function toTag(raw: string): TagDto {
  const slug = tagSlug(raw);
  const known = suggestedTag(slug);
  return known ? { slug: known.slug, label: known.label } : { slug, label: cleanLabel(raw) };
}

/** Why a tag cannot be used, or null. */
export function tagProblem(raw: string): string | null {
  const { slug, label } = toTag(raw);
  if (slug.length < 2) return "A tag has at least 2 letters or digits.";
  if (label.length > MAX_TAG_LENGTH || slug.length > MAX_TAG_LENGTH) return `A tag has at most ${MAX_TAG_LENGTH} characters.`;
  if (!/\p{L}/u.test(slug)) return "A tag needs a letter, not only numbers.";
  if (suggestedTag(slug)) return null;
  if (checkStepPolicy({ tag: label }).length || checkEventPolicy("tag", slug).length) return `"${label}" is not a tag Proba allows: no step may reward a rating, a review, a follow or a public install.`;
  return null;
}

/** Several tags, each once, in the order given. */
export function toTags(raw: readonly string[]): TagDto[] {
  const out = new Map<string, TagDto>();
  for (const r of raw) {
    const t = toTag(r);
    if (t.slug && !out.has(t.slug)) out.set(t.slug, t);
  }
  return [...out.values()];
}
