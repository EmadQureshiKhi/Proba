/** Who can find a campaign: on the public list with a few tags, or only with its link. */
import { MAX_TAGS, MIN_APPROVED, MAX_TAG_LENGTH, SUGGESTED_TAGS, tagProblem, tagSlug, toTag, toTags, type BuilderCampaignDto } from "@proba/shared";
import { useEffect, useId, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { Link } from "react-router";
import { campaigns as api } from "../../api/endpoints";
import { errorMessage } from "../../api/errors";
import { plural, toBig } from "../../lib/format";
import { afterPress } from "../../lib/press";
import { Dialog } from "../../ui/Dialog";
import { Field, FieldError } from "../../ui/Field";
import { Icon } from "../../ui/Icon";
import { Badge } from "../../ui/Status";
import { Banner } from "../../ui/States";
import { TagChip } from "../../ui/Tags";
import { useToast } from "../../ui/Toast";

export interface ListingValue {
  listed: boolean;
  /** As the builder wrote them; suggested ones in their own spelling. */
  tags: string[];
  /** Approved steps a new tester must have. */
  minApproved: number;
}

const slugsOf = (tags: string[]) => tags.map((t) => toTag(t).slug);

/** Suggested tags to offer: what matches the typed text, or a first few that fit most campaigns. */
export function tagIdeas(typed: string, chosen: string[]): string[] {
  const has = new Set(slugsOf(chosen));
  const free = SUGGESTED_TAGS.filter((t) => !has.has(t.slug));
  const q = tagSlug(typed);
  if (!q) return free.filter((t) => FIRST.includes(t.slug)).map((t) => t.label);
  const starts = (s: string) => s.startsWith(q) || s.includes(`-${q}`);
  return free.filter((t) => [t.slug, ...(t.also ?? [])].some(starts)).map((t) => t.label).slice(0, 6);
}
const FIRST = ["ckb", "fiber", "google-play", "ios", "web-app", "game", "payments", "wallet", "ai"];

/** The tags to save, with one that was typed but not added yet, or why that one cannot be used. */
export function withTyped(tags: string[], typed: string): { tags: string[]; problem: string | null } {
  if (!typed.trim()) return { tags, problem: null };
  const problem = tagProblem(typed);
  return problem ? { tags, problem } : { tags: toTags([...tags, typed]).map((t) => t.label), problem: null };
}

/** What is wrong with the typed tag, found while saving. A new object each time, so that the same words are shown again. */
interface TagTrouble {
  message: string;
}

/** `typed` holds what is in the tag field and not added yet, for whoever saves the form. */
export function ListingFields({ value, typed, trouble, onChange }: { value: ListingValue; typed: RefObject<string>; trouble?: TagTrouble | null; onChange: (patch: Partial<ListingValue>) => void }) {
  const name = useId();
  return (
    <div className="stack stack-4">
      <fieldset className="fieldset">
        <legend className="visually-hidden">Who can find it</legend>
        <div className="choice-grid">
          <label className="choice">
            <input type="radio" name={name} checked={value.listed} onChange={() => onChange({ listed: true })} />
            <span>
              <span className="choice-title">Listed</span>
              <span className="choice-desc">Any tester can find it under Find campaigns, while it has a place free.</span>
            </span>
          </label>
          <label className="choice">
            <input type="radio" name={name} checked={!value.listed} onChange={() => onChange({ listed: false })} />
            <span>
              <span className="choice-title">Link only</span>
              <span className="choice-desc">Only people you send the link to. It appears on no list.</span>
            </span>
          </label>
        </div>
      </fieldset>
      <TagInput tags={value.tags} typed={typed} trouble={trouble} onChange={(tags) => onChange({ tags })} />
      <Field label="Who can join" hint={value.minApproved ? "New testers cannot take a place, so it can take longer to fill." : "Ask for a record when you need testers who have done this before."}>
        <select className="select" value={value.minApproved} onChange={(e) => onChange({ minApproved: Number(e.target.value) })}>
          {MIN_APPROVED.map((n) => (
            <option key={n} value={n}>
              {n === 0 ? "Everybody" : `Testers with at least ${plural(n, "approved step")} on Proba`}
            </option>
          ))}
        </select>
      </Field>
    </div>
  );
}

function TagInput({ tags, typed, trouble, onChange }: { tags: string[]; typed: RefObject<string>; trouble?: TagTrouble | null; onChange: (tags: string[]) => void }) {
  const id = useId();
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    typed.current = text;
  }, [typed, text]);
  useEffect(() => {
    if (trouble) setError(trouble.message);
  }, [trouble]);
  // Adding a tag moves what is below, so leaving the field by pressing a button waits until that press is done.
  const latest = useRef(add);
  latest.current = add;
  const full = tags.length >= MAX_TAGS;
  const ideas = full ? [] : tagIdeas(text, tags);

  function add(raw: string): boolean {
    if (!raw.trim()) return true;
    const problem = tagProblem(raw);
    if (problem) {
      setError(problem);
      return false;
    }
    const t = toTag(raw);
    if (slugsOf(tags).includes(t.slug)) {
      setError(`${t.label} is there already.`);
      return false;
    }
    onChange([...tags, t.label]);
    setText("");
    setError(null);
    return true;
  }
  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Enter" || e.key === ",") {
      // Never sends the form the field is in.
      e.preventDefault();
      add(text);
    } else if (e.key === "Backspace" && !text && tags.length) onChange(tags.slice(0, -1));
  }

  return (
    <div className="field">
      <label className="field-label" htmlFor={id}>
        Tags<span className="optional"> (optional)</span>
      </label>
      <div className="field-hint" id={`${id}-hint`}>
        What testers search for, up to {MAX_TAGS}. Pick from the suggestions or write your own.
      </div>
      <div className="tag-input">
        {tags.map((t) => (
          <button key={t} type="button" className="tag-chip is-on" aria-label={`Remove the tag ${t}`} onClick={() => onChange(tags.filter((x) => x !== t))}>
            {t}
            <Icon name="x" size={13} />
          </button>
        ))}
        <input
          id={id}
          className="input"
          value={text}
          disabled={full}
          maxLength={MAX_TAG_LENGTH}
          placeholder={full ? `${MAX_TAGS} tags, that is all of them` : "Type a tag, then Enter"}
          autoComplete="off"
          enterKeyHint="done"
          aria-describedby={`${id}-hint${error ? ` ${id}-err` : ""}`}
          aria-invalid={error ? true : undefined}
          onChange={(e) => {
            const v = e.target.value;
            setError(null);
            // Phones send no key for a comma.
            if (v.endsWith(",")) add(v.slice(0, -1));
            else setText(v);
          }}
          onKeyDown={onKeyDown}
          onBlur={(e) => {
            // A click on a suggestion takes that one, not the letters typed to find it.
            if (!(e.relatedTarget as HTMLElement | null)?.closest("[data-tag-idea]")) afterPress(() => latest.current(typed.current));
          }}
        />
      </div>
      {error ? <FieldError id={`${id}-err`}>{error}</FieldError> : null}
      {ideas.length ? (
        <div className="tag-ideas" role="group" aria-label="Suggested tags">
          {ideas.map((label) => (
            <button key={label} type="button" data-tag-idea className="tag-chip tag-chip-sm" onMouseDown={(e) => e.preventDefault()} onClick={() => add(label)}>
              <Icon name="plus" size={12} />
              {label}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** Why a listed campaign is not on the list at this moment, or null when it is. */
export function offListReason(c: BuilderCampaignDto): string | null {
  if (c.pause) return "It is paused, so it comes back to the list when it goes on.";
  if (c.counts.testers - (c.counts.idle ?? 0) >= c.testerCap) return "Every place is taken. It comes back when one is free.";
  const prices = c.steps.filter((s) => s.kind !== "reproduction").map((s) => toBig(s.payoutShannons));
  if (prices.length && toBig(c.budget.availableShannons) < prices.reduce((a, b) => (b < a ? b : a))) return "Every locked dollar is reserved or paid. Add a tranche and it comes back.";
  return null;
}

/** The live campaign's place on the list, and the dialog that changes it. */
export function ListingCard({ c, onChange }: { c: BuilderCampaignDto; onChange: (c: BuilderCampaignDto) => void }) {
  const [open, setOpen] = useState(false);
  const off = c.listed && !c.hidden ? offListReason(c) : null;
  return (
    <section className="card card-pad listing-card" aria-labelledby="listing-h">
      <div className="grow stack stack-2">
        <div className="row row-3">
          <h2 id="listing-h" className="h-card">
            {c.listed && !c.hidden ? "Testers can find it" : "Only people with the link can find it"}
          </h2>
          {c.hidden ? <Badge tone="danger">Taken off the list</Badge> : c.listed ? off ? <Badge tone="review">Not shown right now</Badge> : <Badge tone="settled">On the list</Badge> : <Badge>Link only</Badge>}
        </div>
        <p className="small ink-2">
          {c.hidden ? (
            "Your link still works. Read what Proba wrote above."
          ) : c.listed ? (
            off ?? (
              <>
                It is on <Link to="/campaigns">Find campaigns</Link> while it has a place free and money for a step.
              </>
            )
          ) : (
            "List it, and any tester can join while there is a place free."
          )}
        </p>
        {c.minApproved ? <p className="small ink-2">Only testers with at least {plural(c.minApproved, "approved step")} on Proba can join.</p> : null}
        {c.tags?.length ? (
          <div className="market-tags">
            {c.tags.map((t) => (
              <TagChip key={t.slug} tag={t} />
            ))}
          </div>
        ) : null}
      </div>
      <button type="button" className="btn btn-sm" onClick={() => setOpen(true)}>
        <Icon name="edit" size={15} />
        Change
      </button>
      <ListingDialog c={c} open={open} onClose={() => setOpen(false)} onChange={onChange} />
    </section>
  );
}

function ListingDialog({ c, open, onClose, onChange }: { c: BuilderCampaignDto; open: boolean; onClose: () => void; onChange: (c: BuilderCampaignDto) => void }) {
  const from = (): ListingValue => ({ listed: Boolean(c.listed), tags: c.tags?.map((t) => t.label) ?? [], minApproved: c.minApproved ?? 0 });
  const [value, setValue] = useState<ListingValue>(from);
  const typed = useRef("");
  const [was, setWas] = useState(open);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [trouble, setTrouble] = useState<TagTrouble | null>(null);
  const toast = useToast();
  // Opened again: start from what the campaign has now.
  if (was !== open) {
    setWas(open);
    if (open) {
      setValue(from());
      setError(null);
      setTrouble(null);
    }
  }
  async function save() {
    const { tags, problem } = withTyped(value.tags, typed.current);
    setError(null);
    // Said once, at the field.
    if (problem) return setTrouble({ message: problem });
    setBusy(true);
    try {
      onChange(await api.update(c.id, { listed: value.listed, tags, minApproved: value.minApproved }));
      onClose();
      toast(value.listed ? "Saved. Testers can find it." : "Saved. Only the link leads to it now.", "checkCircle");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      open={open}
      onClose={() => !busy && onClose()}
      title="Who can find and join it?"
      actions={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="button" className="btn btn-primary" onClick={() => void save()} disabled={busy}>
            {busy ? <span className="spinner" aria-hidden="true" /> : null}
            Save
          </button>
        </>
      }
    >
      <ListingFields key={String(open)} value={value} typed={typed} trouble={trouble} onChange={(patch) => setValue((v) => ({ ...v, ...patch }))} />
      <p className="small ink-2">Testers who joined already keep their place either way.</p>
      {error ? (
        <div className="form-error" role="alert">
          {error}
        </div>
      ) : null}
    </Dialog>
  );
}

/** What an operator decided about the campaign, in their words. */
export function OperatorNotes({ c }: { c: BuilderCampaignDto }) {
  if (c.stopped)
    return (
      <Banner tone="danger" icon="shield" title="Proba stopped this campaign">
        "{c.stopped.note}" Work testers handed in is still decided and paid, then the unused budget returns to you.
      </Banner>
    );
  if (c.hidden)
    return (
      <Banner tone="warn" icon="shield" title="Proba took this campaign off the public list">
        "{c.hidden.note}" Testers who have the link can still join. Change what is wrong, and Proba looks at it again.
      </Banner>
    );
  return null;
}
