import { STEP_RULES, type SubmissionDto } from "@proba/shared";
import { fmtDate, fmtTimer } from "../lib/format";
import { Icon } from "./Icon";
import { MockTag } from "./Status";

type Deleted = NonNullable<SubmissionDto["evidenceDeleted"]>;

/** One line on why and when a recording was deleted, the same on every screen. */
export function recordingDeletedTitle(d: Deleted): string {
  if (d.reason === "request") return "This recording was deleted on request";
  if (d.reason === "retention") return "This recording was deleted 30 days after the campaign closed";
  return "This recording was deleted";
}

/** Shown where the video would play once its file is gone. The hash, and so the proof, stays. */
export function RecordingDeleted({ deleted, compact = false }: { deleted: Deleted; compact?: boolean }) {
  return (
    <div className={`recording-deleted${compact ? " compact" : ""}`} role="note">
      <Icon name="trash" size={compact ? 16 : 18} />
      <div>
        <div className="strong">{recordingDeletedTitle(deleted)}</div>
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
          <div className="video-frame">
            {s.evidenceUrl ? (
              <video src={s.evidenceUrl} controls preload="auto" playsInline aria-label={`Recording from ${s.testerName}`} />
            ) : (
              <span className="small">The recording is not available.</span>
            )}
          </div>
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
