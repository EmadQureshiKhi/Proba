import type { TagDto } from "@proba/shared";
import { Link } from "react-router";

/** A tag: a link to the campaigns that have it, or a filter on the list itself. */
export function TagChip({ tag, onPick }: { tag: TagDto; onPick?: (slug: string) => void }) {
  if (onPick)
    return (
      <button type="button" className="tag-chip tag-chip-sm" onClick={() => onPick(tag.slug)}>
        {tag.label}
      </button>
    );
  return (
    <Link to={`/campaigns?tag=${encodeURIComponent(tag.slug)}`} className="tag-chip tag-chip-sm">
      {tag.label}
    </Link>
  );
}
