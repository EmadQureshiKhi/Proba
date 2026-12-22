/** Operators: tags builders wrote themselves. Merge two spellings of one thing, file a tag under a category, or drop it. */
import { SUGGESTED_TAGS, TAG_GROUPS, TAG_GROUP_IDS, tagSlug, toTag, type OperatorTagBody, type OpsTagDto, type TagGroup } from "@proba/shared";
import { useId, useState } from "react";
import { ops } from "../api/endpoints";
import { errorMessage } from "../api/errors";
import { useResource } from "../api/useResource";
import { useTitle } from "../app/guards";
import { plural } from "../lib/format";
import { Dialog } from "../ui/Dialog";
import { Field } from "../ui/Field";
import { Icon } from "../ui/Icon";
import { PageHead } from "../ui/PageHead";
import { Badge } from "../ui/Status";
import { EmptyState, ErrorState, PageLoading } from "../ui/States";
import { useToast } from "../ui/Toast";

export function OpsTags() {
  useTitle("Tags");
  const res = useResource("ops-tags", () => ops.tags());
  const { state } = res;
  const [text, setText] = useState("");
  const [merging, setMerging] = useState<OpsTagDto | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const toast = useToast();

  async function decide(t: OpsTagDto, body: OperatorTagBody, said: string): Promise<string | null> {
    setBusy(t.slug);
    try {
      res.set(await ops.decideTag(t.slug, body));
      toast(said, "checkCircle");
      setMerging(null);
      return null;
    } catch (err) {
      const message = errorMessage(err);
      if (body.action !== "merge") toast(message, "alert");
      return message;
    } finally {
      setBusy(null);
    }
  }

  const q = tagSlug(text);
  const all = state.data?.tags ?? [];
  const list = all.filter((t) => !q || t.slug.includes(q));
  return (
    <div className="page page-medium tp-page">
      <PageHead title="Tags">Tags builders wrote themselves, the newest first. Proba's own {SUGGESTED_TAGS.length} suggestions are not here.</PageHead>
      {state.status === "loading" ? (
        <PageLoading />
      ) : state.status === "error" ? (
        <div className="card">
          <ErrorState error={state.error} onRetry={() => void res.reload()} />
        </div>
      ) : all.length === 0 ? (
        <div className="card">
          <EmptyState icon="tag" title="No tags of their own yet">
            When a builder writes a tag that is not among the suggestions, it appears here.
          </EmptyState>
        </div>
      ) : (
        <div className="stack stack-4">
          <div className="market-search">
            <Icon name="search" size={16} />
            <input className="input" type="search" aria-label="Search tags" placeholder="Search tags" value={text} onChange={(e) => setText(e.target.value)} />
          </div>
          {list.length ? (
            <ul className="card tp-list">
              {list.map((t) => (
                <li key={t.slug} className="ops-tag">
                  <div className="ops-tag-name">
                    <span className="strong">{t.label}</span>
                    <span className="small ink-2">
                      {t.mergedInto ? `Counts as ${t.mergedInto.label}` : t.removedAt ? "Out of use" : plural(t.campaigns, "campaign")}
                    </span>
                  </div>
                  {t.mergedInto || t.removedAt ? (
                    <div className="row row-2 ops-tag-actions">
                      <Badge tone={t.removedAt ? "danger" : "neutral"}>{t.removedAt ? "Removed" : "Merged"}</Badge>
                      <button type="button" className="btn btn-sm" disabled={busy === t.slug} onClick={() => void decide(t, { action: "restore" }, `Builders can use ${t.label} again.`)}>
                        {t.removedAt ? "Bring it back" : "Make it a tag of its own"}
                      </button>
                    </div>
                  ) : (
                    <div className="row row-2 ops-tag-actions">
                      <select
                        className="select"
                        aria-label={`Category of ${t.label}`}
                        value={t.group ?? ""}
                        disabled={busy === t.slug}
                        onChange={(e) => {
                          const group = (e.target.value || null) as TagGroup | null;
                          void decide(t, { action: "group", group }, group ? `${t.label} is under ${TAG_GROUPS[group]}.` : `${t.label} is under no category.`);
                        }}
                      >
                        <option value="">No category</option>
                        {TAG_GROUP_IDS.map((g) => (
                          <option key={g} value={g}>
                            {TAG_GROUPS[g]}
                          </option>
                        ))}
                      </select>
                      <button type="button" className="btn btn-sm" disabled={busy === t.slug} onClick={() => setMerging(t)}>
                        Merge
                      </button>
                      <button type="button" className="btn btn-sm btn-danger" disabled={busy === t.slug} onClick={() => void decide(t, { action: "remove" }, `${t.label} is out of use.`)}>
                        Remove
                      </button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <p className="small ink-2">No tag matches "{text}".</p>
          )}
        </div>
      )}
      {merging ? <MergeDialog key={merging.slug} tag={merging} others={all} onClose={() => setMerging(null)} onMerge={(into) => decide(merging, { action: "merge", into }, `${merging.label} counts as ${toTag(into).label} now.`)} /> : null}
    </div>
  );
}

function MergeDialog({ tag, others, onClose, onMerge }: { tag: OpsTagDto; others: OpsTagDto[]; onClose: () => void; onMerge: (into: string) => Promise<string | null> }) {
  const [into, setInto] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const listId = useId();
  const names = [...new Set([...SUGGESTED_TAGS.map((t) => t.label), ...others.filter((t) => t.slug !== tag.slug && !t.mergedInto && !t.removedAt).map((t) => t.label)])].sort((a, b) => a.localeCompare(b));
  async function send() {
    if (!into.trim()) return setError("Pick the tag it should count as.");
    setBusy(true);
    setError(await onMerge(into));
    setBusy(false);
  }
  return (
    <Dialog
      open
      onClose={() => !busy && onClose()}
      title={`Merge "${tag.label}" into another tag`}
      actions={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="button" className="btn btn-primary" onClick={() => void send()} disabled={busy}>
            {busy ? <span className="spinner" aria-hidden="true" /> : null}
            Merge
          </button>
        </>
      }
    >
      <p className="ink-2">
        {plural(tag.campaigns, "campaign")} and every later one that writes "{tag.label}" get the other tag instead.
      </p>
      <Field label="Counts as" error={error ?? undefined}>
        <input
          className="input"
          list={listId}
          value={into}
          maxLength={60}
          autoComplete="off"
          onChange={(e) => {
            setInto(e.target.value);
            setError(null);
          }}
        />
      </Field>
      <datalist id={listId}>
        {names.map((n) => (
          <option key={n} value={n} />
        ))}
      </datalist>
    </Dialog>
  );
}
