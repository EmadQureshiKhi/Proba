/** Running a live campaign: pausing it, what testers say about the app, and telling them it works again. */
import { PAUSE_MAX_S, PROBLEM_LABELS, RESUME_MIN_S, type AppProblemDto, type BuilderCampaignDto } from "@proba/shared";
import { useState } from "react";
import { campaigns as api } from "../../api/endpoints";
import { errorMessage } from "../../api/errors";
import { useStreamEvents } from "../../api/stream";
import { useResource } from "../../api/useResource";
import { fmtRelative, fmtWhen } from "../../lib/format";
import { Dialog } from "../../ui/Dialog";
import { Field } from "../../ui/Field";
import { Icon } from "../../ui/Icon";
import { Banner } from "../../ui/States";
import { useToast } from "../../ui/Toast";

const MAX_DAYS = PAUSE_MAX_S / 86_400;

/** Pause, or change what testers read while it is paused. */
export function PauseDialog({ c, open, onClose, onChange }: { c: BuilderCampaignDto; open: boolean; onClose: () => void; onChange: (c: BuilderCampaignDto) => void }) {
  return open ? <PauseForm c={c} onClose={onClose} onChange={onChange} /> : null;
}

function PauseForm({ c, onClose, onChange }: { c: BuilderCampaignDto; onClose: () => void; onChange: (c: BuilderCampaignDto) => void }) {
  const [note, setNote] = useState(c.pause?.note ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const toast = useToast();
  const paused = Boolean(c.pause);

  async function save() {
    setBusy(true);
    setError(null);
    try {
      onChange(await api.pause(c.id, note.trim()));
      toast(paused ? "Testers read your new note now." : "Paused. Testers see it at once.", "pause");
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
      title={paused ? "What testers read" : "Pause this campaign?"}
      actions={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="button" className="btn btn-primary" onClick={() => void save()} disabled={busy}>
            {busy ? <span className="spinner" aria-hidden="true" /> : null}
            {paused ? "Save the note" : "Pause campaign"}
          </button>
        </>
      }
    >
      {paused ? null : (
        <ul className="explain-list ink-2">
          <li>Nobody can join or start a step. Testers in the middle of one keep the time they have left, at least {RESUME_MIN_S / 60} minutes.</li>
          <li>Work can still be handed in, and steps in review are still approved by themselves when their time is up.</li>
          <li>Your budget stays locked. After {MAX_DAYS} days on pause the campaign ends by itself and returns what is left.</li>
        </ul>
      )}
      <Field label="A note for testers" optional hint="What is wrong, and when you expect it to go on.">
        <textarea className="textarea" rows={3} maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} />
      </Field>
      {error ? (
        <div className="form-error" role="alert">
          {error}
        </div>
      ) : null}
    </Dialog>
  );
}

export function PausedBanner({ c, onChange, onEditNote }: { c: BuilderCampaignDto; onChange: (c: BuilderCampaignDto) => void; onEditNote: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const toast = useToast();
  if (!c.pause) return null;

  async function resume() {
    setBusy(true);
    setError(null);
    try {
      onChange(await api.resume(c.id));
      toast("Running again. Testers can join and start steps.", "play");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Banner
      tone="info"
      icon="pause"
      title={`Paused ${fmtRelative(c.pause.since)}`}
      actions={
        <>
          <button type="button" className="btn btn-sm btn-ghost" onClick={onEditNote} disabled={busy}>
            {c.pause.note ? "Change the note" : "Add a note"}
          </button>
          <button type="button" className="btn btn-sm btn-primary" onClick={() => void resume()} disabled={busy}>
            {busy ? <span className="spinner" aria-hidden="true" /> : <Icon name="play" size={14} />}
            Continue campaign
          </button>
        </>
      }
    >
      {c.pause.note ? <>Testers read: "{c.pause.note}" </> : null}
      Nobody can join or start a step, and running steps keep their time. If you do not continue, it ends by itself {fmtWhen(c.pause.endsAt)}.
      {error ? <div className="form-error">{error}</div> : null}
    </Banner>
  );
}

/** Reports nobody has answered yet, newest first. */
export function ProblemsCard({ c, onPause, onResolved }: { c: BuilderCampaignDto; onPause: () => void; onResolved: () => void }) {
  const wanted = (c.openProblems ?? 0) > 0;
  const res = useResource(wanted ? `problems:${c.id}` : null, () => api.problems(c.id).then((r) => r.problems));
  const [answering, setAnswering] = useState(false);
  useStreamEvents(["campaign.problem"], (e) => {
    if (e.campaignId === c.id && wanted) void res.reload();
  });
  if (!wanted) return null;
  const open = (res.state.data ?? []).filter((p) => !p.resolvedAt);
  const n = c.openProblems ?? open.length;
  return (
    <section className="card problems-card" aria-labelledby="prob-h">
      <div className="panel-head">
        <h2 id="prob-h" className="problem-title">
          <Icon name="flag" size={16} />
          {n === 1 ? "A tester says your app isn't working" : `${n} reports that your app isn't working`}
        </h2>
      </div>
      {res.state.status === "error" ? (
        <div className="panel-body small ink-2">
          What they wrote did not load.{" "}
          <button type="button" className="link-btn" onClick={() => void res.reload()}>
            Try again
          </button>
        </div>
      ) : open.length === 0 ? (
        <div className="panel-body">
          <div className="skeleton" style={{ height: 64 }} />
        </div>
      ) : (
        <ul className="problem-list">
          {open.slice(0, 5).map((p) => (
            <Problem key={p.id} p={p} />
          ))}
        </ul>
      )}
      <div className="panel-foot problem-foot">
        <span className="small ink-2 grow">
          {open.length > 5 ? `The newest 5 of ${open.length}. ` : ""}
          {c.pause ? "The campaign is paused, so nobody loses time." : c.status === "live" ? "Pause while you look, so nobody loses their time." : "Testers read your answer on their step."}
        </span>
        <span className="row row-nowrap">
          {c.status === "live" && !c.pause ? (
            <button type="button" className="btn btn-sm" onClick={onPause}>
              <Icon name="pause" size={15} />
              Pause campaign
            </button>
          ) : null}
          <button type="button" className="btn btn-sm btn-primary" onClick={() => setAnswering(true)}>
            It works again
          </button>
        </span>
      </div>
      {answering ? <AnswerDialog c={c} n={n} onClose={() => setAnswering(false)} onResolved={onResolved} /> : null}
    </section>
  );
}

function Problem({ p }: { p: AppProblemDto }) {
  return (
    <li>
      <span className="strong">{PROBLEM_LABELS[p.kind]}</span>
      <p className="small pre-wrap">"{p.note}"</p>
      <span className="xsmall muted">
        <span className="mono">{p.tester}</span> · {p.stepTitle} · {fmtRelative(p.createdAt)}
      </span>
    </li>
  );
}

function AnswerDialog({ c, n, onClose, onResolved }: { c: BuilderCampaignDto; n: number; onClose: () => void; onResolved: () => void }) {
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const toast = useToast();
  async function send() {
    setBusy(true);
    setError(null);
    try {
      await api.resolveProblems(c.id, note.trim());
      toast("Sent. They read it on their step.", "checkCircle");
      onClose();
      onResolved();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }
  return (
    <Dialog
      open
      onClose={() => !busy && onClose()}
      title="Tell testers it works again"
      actions={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="button" className="btn btn-primary" onClick={() => void send()} disabled={busy}>
            {busy ? <span className="spinner" aria-hidden="true" /> : null}
            Tell {n === 1 ? "the tester" : "them"}
          </button>
        </>
      }
    >
      <p className="small ink-2">Everybody who reported it reads this on their step.{c.pause ? " The campaign stays paused until you continue it." : ""}</p>
      <Field label="Your answer" optional hint="What you fixed, or what they should do differently.">
        <textarea className="textarea" rows={3} maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} />
      </Field>
      {error ? (
        <div className="form-error" role="alert">
          {error}
        </div>
      ) : null}
    </Dialog>
  );
}
