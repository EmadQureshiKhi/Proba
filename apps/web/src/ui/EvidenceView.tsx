import { PROOF_NAMES, STEP_RULES, parseLink, type ProofFileDto, type SubmissionDto, type SubmittedProofDto } from "@proba/shared";
import { useEffect } from "react";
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
export function EvidenceView({ s }: { s: SubmissionDto }) {
  const note = typeof s.form.note === "string" ? s.form.note : null;
  return (
    <>
      {s.doneRule ? (
        <div className="done-rule">
          <span className="section-title">Counts as done when</span>
          <p>{s.doneRule}</p>
        </div>
      ) : null}
      {s.proofs ? <ProofsView s={s} proofs={s.proofs} /> : <BuiltInEvidence s={s} />}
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
function ProofsView({ s, proofs }: { s: SubmissionDto; proofs: SubmittedProofDto[] }) {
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
          {p.type === "screenshot" ? <ProofPictures files={p.files ?? []} who={s.testerName} /> : p.files?.map((f) => <ProofVideo key={f.uploadId} file={f} who={s.testerName} />)}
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

function ProofVideo({ file, who }: { file: ProofFileDto; who: string }) {
  if (file.deleted) return <RecordingDeleted deleted={file.deleted} />;
  return <Player url={file.url} preparing={file.preparing} who={who} />;
}

/** A recording, once every browser can play it, and the file exactly as handed in, whose hash is the evidence. */
export function Player({ url, preparing = false, who }: { url: string | null; preparing?: boolean; who: string }) {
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
          <video src={`${url}#t=0.1`} controls preload="metadata" playsInline aria-label={`Recording from ${who}`} />
        )}
      </div>
      {url?.startsWith("/api/") ? (
        <a className="link-btn xsmall self-start" href={`${url}?original=1`} download>
          Download the original file
        </a>
      ) : null}
    </div>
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

function BuiltInEvidence({ s }: { s: SubmissionDto }) {
  const rule = STEP_RULES[s.stepKind];
  const durationRule = rule.recording;
  const form = s.form as Record<string, string | undefined>;
  return (
    <>
    {rule.evidence === "recording" || rule.evidence === "bug_report" || rule.evidence === "reproduction" ? (
      <div className="stack stack-3">
        {s.evidenceDeleted ? (
          <RecordingDeleted deleted={s.evidenceDeleted} />
        ) : (
          <Player url={s.evidenceUrl} preparing={s.evidencePreparing} who={s.testerName} />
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
            ["Reproduced", form.reproduced],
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
