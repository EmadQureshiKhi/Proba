import { MAX_MARKS, PROOF_NAMES, STEP_RULES, parseLink, type MarkDto, type ProofFileDto, type SubmissionDto, type SubmittedProofDto } from "@proba/shared";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { errorMessage } from "../api/errors";
import { fmtDate, fmtDateTime, fmtTimer } from "../lib/format";
import { Hash } from "./Copy";
import { Icon } from "./Icon";
import { MockTag } from "./Status";

/** Recordings browsers cannot play are copied after they arrive: look again until each copy is there. */
export function useReloadWhilePreparing(subs: SubmissionDto[] | undefined, reload: () => Promise<void>) {
  const waiting = subs?.some((s) => s.evidencePreparing || s.proofs?.some((p) => p.files?.some((f) => f.preparing))) ?? false;
  useEffect(() => {
    if (!waiting) return;
    const t = setInterval(() => void reload(), 4000);
    return () => clearInterval(t);
  }, [waiting, reload]);
}

type Deleted = NonNullable<SubmissionDto["evidenceDeleted"]>;

/** One line on why and when a recording was deleted, the same on every screen. */
export function recordingDeletedTitle(d: Deleted, what = "This recording"): string {
  if (d.reason === "request") return `${what} ${were(what)} deleted on request`;
  if (d.reason === "retention") return `${what} ${were(what)} deleted 30 days after the campaign closed`;
  return `${what} ${were(what)} deleted`;
}
const were = (what: string) => (what.startsWith("These") ? "were" : "was");

/** Shown where the video would play once its file is gone. The hash, and so the proof, stays. */
export function RecordingDeleted({ deleted, compact = false, what }: { deleted: Deleted; compact?: boolean; what?: string }) {
  return (
    <div className={`recording-deleted${compact ? " compact" : ""}`} role="note">
      <Icon name="trash" size={compact ? 16 : 18} />
      <div>
        <div className="strong">{recordingDeletedTitle(deleted, what)}</div>
        <div className="xsmall ink-2">Deleted {fmtDate(deleted.at)}. Its evidence hash stays on the public report and the ledger.</div>
      </div>
    </div>
  );
}

/**
 * What a reviewer checks for one submission: the recording with its session code and duration, the bug form,
 * or the automatic proof for payment and daily-open steps. Shared by the builder's queue and operator appeals.
 */
export function EvidenceView({ s, marks }: { s: SubmissionDto; marks?: Marks }) {
  const note = typeof s.form.note === "string" ? s.form.note : null;
  return (
    <>
      {s.doneRule ? (
        <div className="done-rule">
          <span className="section-title">Counts as done when</span>
          <p>{s.doneRule}</p>
        </div>
      ) : null}
      {s.proofs ? <ProofsView s={s} proofs={s.proofs} marks={marks} /> : <BuiltInEvidence s={s} marks={marks} />}
      {note ? (
        <div className="stack stack-1">
          <span className="section-title">Note from the tester</span>
          <p className="small pre-wrap">{note}</p>
        </div>
      ) : null}
    </>
  );
}

/** Every proof of a custom step in the builder's order, with what Proba checked and what is left to a person. */
function ProofsView({ s, proofs, marks }: { s: SubmissionDto; proofs: SubmittedProofDto[]; marks?: Marks }) {
  return (
    <div className="stack stack-4">
      <div className="evidence-chips">
        <span className="chip">
          <span className="chip-label">One-time code</span>
          <span className="session-code">{s.sessionCode}</span>
        </span>
      </div>
      {proofs.map((p, i) => (
        <section key={p.id} className="proof-view stack stack-3" aria-label={p.label}>
          <div className="stack stack-1">
            <span className="xsmall muted">
              {proofs.length > 1 ? `Proof ${i + 1} of ${proofs.length} · ` : ""}
              {PROOF_NAMES[p.type]}
            </span>
            <h3 className="proof-view-title">{p.label}</h3>
          </div>
          {p.type === "screenshot" ? <ProofPictures files={p.files ?? []} who={s.testerName} /> : p.files?.map((f) => <ProofVideo key={f.uploadId} file={f} who={s.testerName} marks={marks} />)}
          {p.type === "text" ? <blockquote className="proof-answer pre-wrap">{p.text}</blockquote> : null}
          {p.type === "link" && p.text ? <ProofLink url={p.text} /> : null}
          {p.payment ? (
            <dl className="dl">
              <dt>Payment hash</dt>
              <dd>
                <Hash value={p.payment.paymentHash} label="payment hash" />
              </dd>
              <dt>Invoice text</dt>
              <dd className="pre-wrap">{p.payment.description || <span className="muted">None</span>}</dd>
            </dl>
          ) : null}
          {p.confirm ? (
            <dl className="dl">
              <dt>Event</dt>
              <dd className="mono">{p.confirm.event}</dd>
              <dt>Signed by the app</dt>
              <dd>{fmtDateTime(p.confirm.at)}</dd>
              {p.confirm.note ? (
                <>
                  <dt>From the app</dt>
                  <dd className="pre-wrap">{p.confirm.note}</dd>
                </>
              ) : null}
            </dl>
          ) : null}
          {p.checks.length ? (
            <ul className="proof-checks small">
              {p.checks.map((c) => (
                <li key={c.note} className={c.ok ? "ok" : "look"}>
                  <Icon name={c.ok ? "check" : "alert"} size={15} />
                  <span>{c.note}</span>
                </li>
              ))}
            </ul>
          ) : null}
        </section>
      ))}
      {proofs.some((p) => p.files?.some((f) => f.url)) ? <p className="xsmall muted">Check that the one-time code is visible: it shows the evidence is this tester's and new.</p> : null}
    </div>
  );
}

function ProofVideo({ file, who, marks }: { file: ProofFileDto; who: string; marks?: Marks }) {
  if (file.deleted) return <DeletedWithMarks deleted={file.deleted} uploadId={file.uploadId} marks={marks} />;
  return <Player url={file.url} preparing={file.preparing} who={who} uploadId={file.uploadId} marks={marks} />;
}

/** Moments a builder marks while watching. Without it a recording only plays, as for operators. */
export interface Marks {
  list: MarkDto[];
  /** Where the page was asked to start. */
  start: { uploadId: string; atS: number } | null;
  add: (uploadId: string, atS: number, note: string) => Promise<void>;
  remove: (m: MarkDto) => Promise<void>;
}

/** The builder's own words outlive the recording. */
function DeletedWithMarks({ deleted, uploadId, marks }: { deleted: Deleted; uploadId: string | null; marks?: Marks }) {
  const mine = marks?.list.filter((m) => m.uploadId === uploadId) ?? [];
  return (
    <div className="stack stack-3">
      <RecordingDeleted deleted={deleted} />
      {mine.length ? <MarkList list={mine} remove={marks!.remove} /> : null}
    </div>
  );
}

/** A recording, once every browser can play it, and the file exactly as handed in, whose hash is the evidence. */
export function Player({ url, preparing = false, who, uploadId = null, marks }: { url: string | null; preparing?: boolean; who: string; uploadId?: string | null; marks?: Marks }) {
  const video = useRef<HTMLVideoElement>(null);
  const [now, setNow] = useState(0);
  const from = marks?.start && marks.start.uploadId === uploadId ? marks.start.atS : null;
  // The page was opened for this moment.
  useEffect(() => {
    if (from !== null) video.current?.scrollIntoView({ block: "center" });
  }, [from]);
  return (
    <div className="stack stack-2">
      <div className="video-frame">
        {!url ? (
          <span className="small">The recording is not available.</span>
        ) : preparing ? (
          <span className="small preview-none" role="status">
            <span className="spinner" aria-hidden="true" />
            Making a copy that plays in every browser. A long recording takes a few minutes.
          </span>
        ) : (
          // The new address loads the copy once it is there; the time draws the first frame on phones.
          <video ref={video} src={`${url}#t=${from ?? 0.1}`} controls preload="metadata" playsInline aria-label={`Recording from ${who}`} onTimeUpdate={(e) => setNow(e.currentTarget.currentTime)} onSeeked={(e) => setNow(e.currentTarget.currentTime)} />
        )}
      </div>
      {marks && uploadId && url && !preparing ? (
        <MarkBar
          list={marks.list.filter((m) => m.uploadId === uploadId)}
          now={now}
          onWrite={() => video.current?.pause()}
          onSeek={(atS) => {
            const v = video.current;
            if (!v) return;
            v.currentTime = atS;
            v.scrollIntoView({ block: "nearest" });
          }}
          add={(atS, note) => marks.add(uploadId, atS, note)}
          remove={marks.remove}
        />
      ) : null}
      {url?.startsWith("/api/") ? (
        <a className="link-btn xsmall self-start" href={`${url}?original=1`} download>
          Download the original file
        </a>
      ) : null}
    </div>
  );
}

/** What happens where: written while watching, private to the builder, and collected under Findings. */
function MarkBar({ list, now, onWrite, onSeek, add, remove }: { list: MarkDto[]; now: number; onWrite: () => void; onSeek: (atS: number) => void; add: (atS: number, note: string) => Promise<void>; remove: (m: MarkDto) => Promise<void> }) {
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function save(e: FormEvent) {
    e.preventDefault();
    if (!note.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      await add(Math.round(now * 10) / 10, note.trim());
      setNote("");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }
  const full = list.length >= MAX_MARKS;
  return (
    <div className="mark-bar">
      {list.length ? <MarkList list={list} onSeek={onSeek} remove={remove} /> : null}
      <form className="mark-form" onSubmit={(e) => void save(e)}>
        <input className="input" aria-label="What happens at this moment" placeholder={full ? `${MAX_MARKS} moments marked` : "Something here? Write what happens"} maxLength={300} value={note} disabled={full} onFocus={onWrite} onChange={(e) => setNote(e.target.value)} />
        <button type="submit" className="btn" disabled={busy || full || !note.trim()}>
          {busy ? <span className="spinner" aria-hidden="true" /> : <Icon name="flag" size={15} />}
          Mark <span className="num">{fmtTimer(Math.floor(now))}</span>
        </button>
      </form>
      {error ? <p className="form-error">{error}</p> : null}
      {list.length ? null : <p className="xsmall muted">Only you see marked moments. They are collected under Findings.</p>}
    </div>
  );
}

function MarkList({ list, onSeek, remove }: { list: MarkDto[]; onSeek?: (atS: number) => void; remove: (m: MarkDto) => Promise<void> }) {
  const [error, setError] = useState<string | null>(null);
  return (
    <>
      <ul className="mark-list" aria-label="Marked moments">
        {[...list]
          .sort((a, b) => a.atS - b.atS)
          .map((m) => (
            <li key={m.id}>
              {onSeek ? (
                <button type="button" className="finding-time num" onClick={() => onSeek(m.atS)} aria-label={`Go to ${fmtTimer(Math.floor(m.atS))}`}>
                  {fmtTimer(Math.floor(m.atS))}
                </button>
              ) : (
                <span className="finding-time num">{fmtTimer(Math.floor(m.atS))}</span>
              )}
              <span className="grow pre-wrap">{m.note}</span>
              <button type="button" className="btn btn-ghost btn-sm icon-btn" aria-label={`Remove the mark at ${fmtTimer(Math.floor(m.atS))}`} onClick={() => void remove(m).then(() => setError(null), (err) => setError(errorMessage(err)))}>
                <Icon name="x" size={14} />
              </button>
            </li>
          ))}
      </ul>
      {error ? <p className="form-error">{error}</p> : null}
    </>
  );
}

function ProofPictures({ files, who }: { files: ProofFileDto[]; who: string }) {
  const gone = files.find((f) => f.deleted);
  if (gone) return <RecordingDeleted deleted={gone.deleted!} what={files.length > 1 ? "These pictures" : "This picture"} />;
  return (
    <ul className={`proof-pictures${files.length === 1 ? " one" : ""}`}>
      {files.map((f, i) => (
        <li key={f.uploadId}>
          {f.url ? (
            <a href={f.url} target="_blank" rel="noreferrer" aria-label={`Open picture ${i + 1} from ${who} in full size`}>
              <img src={f.url} alt={`Picture ${i + 1} from ${who}`} width={f.width ?? undefined} height={f.height ?? undefined} />
            </a>
          ) : (
            <span className="small">The picture is not available.</span>
          )}
        </li>
      ))}
    </ul>
  );
}

/** A tester typed this address, so it is shown in full before anyone follows it, and the site learns nothing about Proba. */
function ProofLink({ url }: { url: string }) {
  const u = parseLink(url);
  return (
    <div className="proof-link">
      <span className="mono small">{url}</span>
      {u ? (
        <a href={u.href} target="_blank" rel="noopener noreferrer nofollow" referrerPolicy="no-referrer" className="btn btn-sm">
          Open {u.hostname}
          <Icon name="external" size={15} />
        </a>
      ) : null}
    </div>
  );
}

function BuiltInEvidence({ s, marks }: { s: SubmissionDto; marks?: Marks }) {
  const rule = STEP_RULES[s.stepKind];
  const durationRule = rule.recording;
  const form = s.form as Record<string, string | undefined>;
  return (
    <>
    {rule.evidence === "recording" || rule.evidence === "bug_report" || rule.evidence === "reproduction" ? (
      <div className="stack stack-3">
        {s.evidenceDeleted ? (
          <DeletedWithMarks deleted={s.evidenceDeleted} uploadId={s.evidenceUploadId ?? null} marks={marks} />
        ) : (
          <Player url={s.evidenceUrl} preparing={s.evidencePreparing} who={s.testerName} uploadId={s.evidenceUploadId ?? null} marks={marks} />
        )}
        <div className="evidence-chips">
          <span className="chip">
            <span className="chip-label">Session code</span>
            <span className="session-code">{s.sessionCode}</span>
          </span>
          <span className={`chip${durationRule && s.durationS !== null && (s.durationS < durationRule.minS || s.durationS > durationRule.maxS) ? " chip-bad" : ""}`}>
            <span className="chip-label">Duration</span>
            <span className="num">{s.durationS !== null ? fmtTimer(s.durationS) : "-"}</span>
            {durationRule ? (
              <span className="xsmall muted">
                ({durationRule.minS} to {durationRule.maxS} s)
              </span>
            ) : null}
          </span>
        </div>
        {s.evidenceDeleted ? null : <p className="xsmall muted">Check that the recording opens on the session code and that the URL bar shows the app.</p>}
      </div>
    ) : s.stepKind === "make_payment" ? (
      <div className="panel-sunk small ink-2">
        <Icon name="zap" size={16} /> Verified automatically: the tester paid the app's invoice and the preimage matches its payment hash.
      </div>
    ) : (
      <div className="panel-sunk small ink-2 row">
        <MockTag kind="simulated" text="Play check in demo mode" /> The device attestation for this day verified automatically.
      </div>
    )}

    {s.stepKind === "bug_report" || s.stepKind === "reproduction" ? (
      <dl className="dl bug-dl">
        {(
          [
            ["Title", form.title],
            ["Steps", form.steps],
            ["Expected", form.expected],
            ["Actual", form.actual],
            ["Device and browser", form.device],
            ["Severity", form.severity],
            ["Reproduced", s.stepKind === "reproduction" ? (s.form.reproduced === true ? "Yes" : "No") : undefined],
            ["Notes", form.notes],
          ] as Array<[string, string | undefined]>
        )
          .filter(([, v]) => v)
          .map(([k, v]) => (
            <div key={k} style={{ display: "contents" }}>
              <dt>{k}</dt>
              <dd className="pre-wrap">{v}</dd>
            </div>
          ))}
      </dl>
    ) : null}
    </>
  );
}
