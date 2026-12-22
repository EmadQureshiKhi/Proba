import type { OpsEvidenceDto } from "@proba/shared";
import { useState, type FormEvent } from "react";
import { ops } from "../api/endpoints";
import { ApiCallError } from "../api/client";
import { errorMessage } from "../api/errors";
import { useTitle } from "../app/guards";
import { STEP_ICON } from "../lib/campaignDraft";
import { fmtDateTime } from "../lib/format";
import { Hash } from "../ui/Copy";
import { Dialog } from "../ui/Dialog";
import { RecordingDeleted } from "../ui/EvidenceView";
import { Field } from "../ui/Field";
import { Icon } from "../ui/Icon";
import { Badge, SubmissionStatus } from "../ui/Status";
import { useToast } from "../ui/Toast";
import { PageHead } from "../ui/PageHead";

/** The forms a tester may paste: 64 hex characters, any case, an optional 0x, stray spaces. */
function normaliseHash(input: string): string | null {
  const h = input.trim().toLowerCase().replace(/^0x/, "");
  return /^[0-9a-f]{64}$/.test(h) ? h : null;
}

type Search = { status: "idle" } | { status: "loading" } | { status: "none"; message: string } | { status: "found"; recordings: OpsEvidenceDto[] };

/** Operators delete a recording on a tester's request: find it by evidence hash, check it, confirm, delete. */
export function OpsRecordings() {
  useTitle("Delete a file");
  const [input, setInput] = useState("");
  const [inputError, setInputError] = useState<string | undefined>();
  const [search, setSearch] = useState<Search>({ status: "idle" });

  async function find(e: FormEvent) {
    e.preventDefault();
    const hash = normaliseHash(input);
    if (!hash) {
      setInputError("An evidence hash is 64 characters, 0 to 9 and a to f.");
      return;
    }
    setInputError(undefined);
    setSearch({ status: "loading" });
    try {
      const res = await ops.findEvidence(hash);
      setSearch({ status: "found", recordings: res.recordings });
    } catch (err) {
      // The server says why nothing was found (no such hash, or a step without a recording).
      if (err instanceof ApiCallError && err.code === "not_found") setSearch({ status: "none", message: err.message });
      else {
        setSearch({ status: "idle" });
        setInputError(errorMessage(err));
      }
    }
  }

  const replace = (next: OpsEvidenceDto) =>
    setSearch((prev) => (prev.status === "found" ? { status: "found", recordings: prev.recordings.map((r) => (r.uploadId === next.uploadId ? next : r)) } : prev));

  return (
    <div className="page page-medium tp-page">
      <PageHead title="Delete a file">
        When a tester asks Proba to delete their recording or pictures, paste the evidence hash they send you. Testers find it on their Submissions page and on their payment receipt. The files are deleted; their hashes stay on the public report and the ledger.
      </PageHead>

      <div className="stack stack-5">
        <form className="card card-pad stack stack-4 find-form" onSubmit={(e) => void find(e)} noValidate>
          <Field label="Evidence hash" error={inputError} hint="64 hexadecimal characters. A leading 0x and spaces are fine.">
            <input
              className="input mono"
              value={input}
              onChange={(e) => {
                setInput(e.target.value);
                setInputError(undefined);
              }}
              placeholder="e.g. 3f9a0c...b71e"
              autoComplete="off"
              spellCheck={false}
            />
          </Field>
          <div>
            <button type="submit" className="btn btn-primary" disabled={search.status === "loading"}>
              {search.status === "loading" ? <span className="spinner" aria-hidden="true" /> : <Icon name="search" size={16} />}
              Find files
            </button>
          </div>
        </form>

        <div aria-live="polite">
          {search.status === "none" ? (
            <div className="banner banner-info">
              <Icon name="info" size={18} />
              <div className="banner-body">{search.message}</div>
            </div>
          ) : search.status === "found" ? (
            <div className="stack stack-4">
              {search.recordings.length > 1 ? (
                <p className="small ink-2">
                  {search.recordings.length} files belong to this hash: a step can ask for more than one, and a file submitted again is rejected as a duplicate. Check the tester and step before you delete.
                </p>
              ) : null}
              {search.recordings.map((r) => (
                <RecordingCard key={r.uploadId} r={r} onDeleted={replace} />
              ))}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function RecordingCard({ r, onDeleted }: { r: OpsEvidenceDto; onDeleted: (r: OpsEvidenceDto) => void }) {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const toast = useToast();
  const noun = r.picture ? "picture" : "recording";
  const reviewNote = r.submissionStatus === "appealed" ? "under appeal" : "in review";

  async function remove() {
    setBusy(true);
    setError(null);
    try {
      const res = await ops.deleteEvidence(r.uploadId);
      onDeleted(res.recording);
      setConfirm(false);
      toast(res.deleted ? "Deleted. The hash stays on the report." : `This ${noun} was already deleted.`, "checkCircle");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <article className="card" aria-label={`${r.picture ? "Picture" : "Recording"} for ${r.stepTitle}`}>
      <div className="card-head">
        <div className="row row-nowrap" style={{ minWidth: 0 }}>
          <span className="task-icon sm" aria-hidden="true">
            <Icon name={STEP_ICON[r.stepKind]} size={16} />
          </span>
          <div style={{ minWidth: 0 }}>
            <h2 className="h-card truncate">{r.stepTitle}</h2>
            <div className="xsmall muted truncate">{r.campaignTitle}</div>
          </div>
        </div>
        {r.deletedAt ? <Badge tone="neutral">Deleted</Badge> : <Badge tone="review">Stored</Badge>}
      </div>
      <div className="card-body stack stack-4">
        <dl className="tp-rows">
          <div>
            <dt>Tester</dt>
            <dd>{r.tester}</dd>
          </div>
          <div>
            <dt>{r.submittedAt ? "Submitted" : "Uploaded"}</dt>
            <dd>{r.submittedAt ? fmtDateTime(r.submittedAt) : `${fmtDateTime(r.uploadedAt)}, never submitted`}</dd>
          </div>
          <div>
            <dt>Review</dt>
            <dd>{r.submissionStatus ? <SubmissionStatus status={r.submissionStatus} /> : <span className="muted">Not submitted</span>}</dd>
          </div>
          <div>
            <dt>Evidence hash</dt>
            <dd>
              <Hash value={r.sha256} label="evidence hash" keep={10} />
            </dd>
          </div>
        </dl>
        {r.deletedAt ? (
          <RecordingDeleted deleted={{ at: r.deletedAt, reason: r.deletedReason }} what={`This ${noun}`} />
        ) : (
          <>
            {r.underReview ? (
              <div className="banner banner-warn">
                <Icon name="alert" size={18} />
                <div className="banner-body">
                  This step is still {reviewNote}. Deleting this {noun} leaves its reviewer without it; the review deadline still applies.
                </div>
              </div>
            ) : null}
            <div>
              <button type="button" className="btn btn-danger" onClick={() => setConfirm(true)}>
                <Icon name="trash" size={16} />
                Delete {noun}
              </button>
            </div>
          </>
        )}
      </div>

      <Dialog
        open={confirm}
        onClose={() => setConfirm(false)}
        title={`Delete this ${noun}?`}
        actions={
          <>
            <button type="button" className="btn" onClick={() => setConfirm(false)} disabled={busy}>
              Cancel
            </button>
            <button type="button" className="btn btn-danger-solid" onClick={() => void remove()} disabled={busy}>
              {busy ? <span className="spinner" aria-hidden="true" /> : null}
              Delete {noun}
            </button>
          </>
        }
      >
        <p className="ink-2">
          <strong className="ink">{r.stepTitle}</strong> in {r.campaignTitle}, by {r.tester}
          {r.submittedAt ? `, submitted ${fmtDateTime(r.submittedAt)}` : ""}.
        </p>
        <ul className="explain-list ink-2">
          <li>The file is removed for good. This cannot be undone.</li>
          <li>The evidence hash stays on the public report and the ledger, with an entry that it was deleted on request.</li>
          {r.underReview ? <li>The step is still {reviewNote}: its reviewer will see that the {noun} was deleted.</li> : null}
        </ul>
        {error ? <div className="form-error">{error}</div> : null}
      </Dialog>
    </article>
  );
}
