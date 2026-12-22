/** "The app isn't working": a tester tells the builder, and sees the answer. */
import { PROBLEM_KINDS, PROBLEM_LABELS, type OwnProblemDto, type ProblemKind, type PublicCampaignDto } from "@proba/shared";
import { useState } from "react";
import { tester } from "../../api/endpoints";
import { errorMessage } from "../../api/errors";
import { fmtRelative } from "../../lib/format";
import { Dialog } from "../../ui/Dialog";
import { Field } from "../../ui/Field";
import { Icon } from "../../ui/Icon";
import { Banner } from "../../ui/States";
import { useToast } from "../../ui/Toast";

const DAY_MS = 86_400_000;

/** Why nothing starts right now, in the builder's words. */
export function PausedNote({ c }: { c: Pick<PublicCampaignDto, "pause" | "builderName"> }) {
  if (!c.pause) return null;
  return (
    <Banner tone="info" icon="pause" title={`${c.builderName} paused this campaign`}>
      {c.pause.note ? `"${c.pause.note}" ` : ""}Steps you started keep their time, and you can hand them in. New ones wait until it goes on.
    </Banner>
  );
}

/** Why the campaign ended early, in Proba's words. */
export function StoppedNote({ c }: { c: Pick<PublicCampaignDto, "stopped"> }) {
  if (!c.stopped) return null;
  return (
    <Banner tone="danger" icon="shield" title="Proba stopped this campaign">
      "{c.stopped.note}" No new steps start. What you handed in is still decided and paid.
    </Banner>
  );
}

/** The builder's answer, for a day after it came. */
export function ProblemAnswer({ problem, builderName }: { problem: OwnProblemDto | null; builderName: string }) {
  if (!problem?.resolvedAt || Date.now() - Date.parse(problem.resolvedAt) > DAY_MS) return null;
  return (
    <Banner tone="success" title={`${builderName} says the app works again`}>
      {problem.answer ? `"${problem.answer}"` : "Try the step once more."}
    </Banner>
  );
}

export function ReportProblem({ claimId, problem, builderName, onReported }: { claimId: string; problem: OwnProblemDto | null; builderName: string; onReported: () => Promise<void> }) {
  const open = problem && !problem.resolvedAt ? problem : null;
  const [asking, setAsking] = useState(false);
  const [kind, setKind] = useState<ProblemKind>("cannot_open");
  const [note, setNote] = useState("");
  const [noteError, setNoteError] = useState<string | undefined>();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const toast = useToast();

  function start() {
    setKind(open?.kind ?? "cannot_open");
    setNote(open?.note ?? "");
    setNoteError(undefined);
    setError(null);
    setAsking(true);
  }
  async function send() {
    if (note.trim().length < 5) {
      setNoteError("Say in a few words what happens.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await tester.reportProblem(claimId, { kind, note: note.trim() });
      await onReported();
      setAsking(false);
      toast(`${builderName} has been told.`, "checkCircle");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="problem-line">
      {open ? (
        <p className="small ink-2">
          <Icon name="flag" size={15} />
          <span>
            You told {builderName} {fmtRelative(open.createdAt)}: "{open.note}"{" "}
            <button type="button" className="link-btn" onClick={start}>
              Change it
            </button>
          </span>
        </p>
      ) : (
        <button type="button" className="link-btn small" onClick={start}>
          <Icon name="flag" size={15} />
          The app isn't working?
        </button>
      )}
      <Dialog
        open={asking}
        onClose={() => !busy && setAsking(false)}
        title="The app isn't working"
        actions={
          <>
            <button type="button" className="btn" onClick={() => setAsking(false)} disabled={busy}>
              Cancel
            </button>
            <button type="button" className="btn btn-primary" onClick={() => void send()} disabled={busy}>
              {busy ? <span className="spinner" aria-hidden="true" /> : null}
              Tell the builder
            </button>
          </>
        }
      >
        <fieldset className="fieldset">
          <legend className="field-label">What happens?</legend>
          <div className="stack stack-2">
            {PROBLEM_KINDS.map((k) => (
              <label key={k} className="choice choice-tight">
                <input type="radio" name="problem-kind" checked={kind === k} onChange={() => setKind(k)} />
                <span className="choice-title">{PROBLEM_LABELS[k]}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <Field label="In your words" hint="What you did, and what you saw. Never write a password or a seed phrase." error={noteError}>
          <textarea
            className="textarea"
            rows={3}
            maxLength={500}
            value={note}
            onChange={(e) => {
              setNote(e.target.value);
              setNoteError(undefined);
            }}
          />
        </Field>
        <p className="small ink-2">{builderName} is told at once and can pause the campaign, which stops the clock for you. Until then your time goes on.</p>
        {error ? (
          <div className="form-error" role="alert">
            {error}
          </div>
        ) : null}
      </Dialog>
    </div>
  );
}
