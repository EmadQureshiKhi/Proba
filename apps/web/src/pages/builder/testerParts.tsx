/** What a builder sees about one tester next to their work, and taking no new steps from them. */
import type { CampaignTesterDto, TesterFlagsDto, TrackRecordDto } from "@proba/shared";
import { useState } from "react";
import { campaigns as api } from "../../api/endpoints";
import { errorMessage } from "../../api/errors";
import { fmtRelative, plural } from "../../lib/format";
import { Dialog } from "../../ui/Dialog";
import { Field } from "../../ui/Field";
import { Icon } from "../../ui/Icon";
import { useToast } from "../../ui/Toast";

/** How their earlier steps went, over all campaigns. */
export function recordText(r: TrackRecordDto): string {
  if (r.approved + r.rejected === 0) return "No decided steps yet";
  return [`${r.approved} approved`, `${r.rejected} rejected`, r.campaigns > 1 ? `in ${r.campaigns} campaigns` : null].filter(Boolean).join(", ");
}

/** Facts worth a look, in neutral words: shared computers and networks are common. */
export function flagTexts(f: TesterFlagsDto): string[] {
  return [
    f.sameBrowser ? `Same browser as ${plural(f.sameBrowser, "other tester")} here` : null,
    f.sameNetwork ? `Same network as ${plural(f.sameNetwork, "other tester")} here` : null,
    f.ownBrowser ? "You have signed in from this tester's browser" : null,
  ].filter((x): x is string => x !== null);
}

export function TesterFlags({ flags }: { flags: TesterFlagsDto }) {
  const texts = flagTexts(flags);
  if (!texts.length) return null;
  return (
    <ul className="tester-flags" role="list">
      {texts.map((t) => (
        <li key={t} className="xsmall">
          <Icon name="flag" size={12} />
          {t}
        </li>
      ))}
    </ul>
  );
}

export function BlockedNote({ blocked }: { blocked: NonNullable<CampaignTesterDto["blocked"]> }) {
  return (
    <div className="xsmall ink-2 tester-blocked">
      <span className="strong">Blocked {fmtRelative(blocked.at)}.</span> {blocked.note ? `"${blocked.note}"` : "No new steps from them."}
    </div>
  );
}

/** Asks before blocking, says what it does and does not do, and keeps a note only the builder reads. */
export function BlockDialog({ campaignId, t, onClose, onDone }: { campaignId: string; t: Pick<CampaignTesterDto, "testerId" | "displayName" | "blocked">; onClose: () => void; onDone: () => void }) {
  const [note, setNote] = useState(t.blocked?.note ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const toast = useToast();
  async function block() {
    setBusy(true);
    setError(null);
    try {
      await api.blockTester(campaignId, t.testerId, note.trim());
      toast(`${t.displayName} cannot start new steps with you.`, "check");
      onDone();
      onClose();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }
  return (
    <Dialog
      open
      onClose={() => !busy && onClose()}
      title={t.blocked ? "Your note" : `Block ${t.displayName}?`}
      actions={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="button" className={`btn ${t.blocked ? "btn-primary" : "btn-danger"}`} onClick={() => void block()} disabled={busy}>
            {busy ? <span className="spinner" aria-hidden="true" /> : null}
            {t.blocked ? "Save the note" : "Block tester"}
          </button>
        </>
      }
    >
      {t.blocked ? null : (
        <ul className="explain-list ink-2">
          <li>They cannot join your campaigns or start new steps in them.</li>
          <li>What they handed in still waits for your decision, and pays when you approve it or when the review time runs out.</li>
          <li>A step in progress can be finished, and daily steps they began go on to their last day.</li>
        </ul>
      )}
      <Field label="Note for yourself" optional hint="Only you see it.">
        <textarea className="textarea" rows={2} maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} />
      </Field>
      {error ? (
        <div className="form-error" role="alert">
          {error}
        </div>
      ) : null}
    </Dialog>
  );
}

/** Lifting a block needs no question: it can be put back at any time. */
export function useUnblock(campaignId: string, onDone: () => void): (t: Pick<CampaignTesterDto, "testerId" | "displayName">) => Promise<void> {
  const toast = useToast();
  return async (t) => {
    try {
      await api.unblockTester(campaignId, t.testerId);
      toast(`${t.displayName} can start steps with you again.`, "check");
      onDone();
    } catch (err) {
      toast(errorMessage(err), "alert");
    }
  };
}
