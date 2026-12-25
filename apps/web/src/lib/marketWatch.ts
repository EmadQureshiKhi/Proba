/** "Tell me when a campaign opens": the filters in words, and whether two sets of filters ask for the same. */
import { TAG_GROUPS, type MarketFilters, type ProofType, type TagDto } from "@proba/shared";

const PROOFS: Record<ProofType, string> = { recording: "with a screen recording", screenshot: "with screenshots", text: "with a written answer", link: "with a link", payment: "with a payment", confirm: "checked by the app" };

/** What a tester hears about, to stand after "You hear about". */
export function watchWords(f: MarketFilters, tags: readonly TagDto[] = []): string {
  const slugs = (f.tag ?? "").split(",").filter(Boolean);
  const names = slugs.map((s) => tags.find((t) => t.slug === s)?.label ?? s);
  const parts = [
    f.q?.trim() ? `"${f.q.trim()}"` : null,
    f.group ? TAG_GROUPS[f.group] : null,
    names.length ? names.join(" or ") : null,
    f.proof ? PROOFS[f.proof] : null,
    f.device === "phone" ? "on a phone" : f.device === "desktop" ? "on a computer" : null,
    f.min ? `paying $${f.min} or more` : null,
    f.for === "me" ? "you can join" : null,
  ].filter(Boolean);
  return parts.length ? `new campaigns: ${parts.join(", ")}` : "every new campaign";
}

const KEYS = ["q", "group", "tag", "proof", "device", "min", "for"] as const;
const norm = (f: MarketFilters) =>
  KEYS.map((k) => {
    const v = f[k];
    return k === "tag" ? String(v ?? "").split(",").filter(Boolean).sort().join() : typeof v === "string" ? v.trim().toLowerCase() : (v ?? "");
  }).join("|");

export const sameWatch = (a: MarketFilters, b: MarketFilters): boolean => norm(a) === norm(b);
