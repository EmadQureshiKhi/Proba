/** "Report this campaign": anybody who opens the page can tell Proba that something is wrong with it. */
import { CAMPAIGN_REPORT_REASONS, type CampaignReportReason } from "@proba/shared";
import { useState } from "react";
import { tester } from "../../api/endpoints";
import { errorMessage } from "../../api/errors";
import { Dialog } from "../../ui/Dialog";
import { Field, FieldError } from "../../ui/Field";
import { Icon } from "../../ui/Icon";
import { useToast } from "../../ui/Toast";

const REASONS = Object.entries(CAMPAIGN_REPORT_REASONS) as Array<[CampaignReportReason, string]>;

export function ReportCampaign({ slug }: { slug: string }) {
  const [asking, setAsking] = useState(false);
  const [sent, setSent] = useState(false);
  const [reason, setReason] = useState<CampaignReportReason | null>(null);
  const [note, setNote] = useState("");
  const [missing, setMissing] = useState<"reason" | "note" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const toast = useToast();

  async function send() {
    if (!reason) return setMissing("reason");
    if (reason === "other" && !note.trim()) return setMissing("note");
    setBusy(true);
    setError(null);
    try {
      await tester.reportCampaign(slug, { reason, note: note.trim() || undefined });
      setAsking(false);
      setSent(true);
      toast("Thank you. Proba looks at it.", "checkCircle");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <button
        type="button"
        className="link-btn small report-link"
        onClick={() => {
          setMissing(null);
          setError(null);
          setAsking(true);
        }}
      >
        <Icon name="flag" size={15} />
        {sent ? "You reported this campaign. Change it" : "Report this campaign"}
      </button>
      <Dialog
        open={asking}
        onClose={() => !busy && setAsking(false)}
        title="What is wrong with this campaign?"
        actions={
          <>
            <button type="button" className="btn" onClick={() => setAsking(false)} disabled={busy}>
              Cancel
            </button>
            <button type="button" className="btn btn-primary" onClick={() => void send()} disabled={busy}>
              {busy ? <span className="spinner" aria-hidden="true" /> : null}
              Send to Proba
            </button>
          </>
        }
      >
        <fieldset className="fieldset">
          <legend className="visually-hidden">Reason</legend>
          <div className="stack stack-2">
            {REASONS.map(([id, label]) => (
              <label key={id} className="choice choice-tight">
                <input
                  type="radio"
                  name="report-reason"
                  checked={reason === id}
                  onChange={() => {
                    setReason(id);
                    setMissing(null);
                  }}
                />
                <span className="choice-title">{label}</span>
              </label>
            ))}
          </div>
          {missing === "reason" ? <FieldError>Pick what comes closest.</FieldError> : null}
        </fieldset>
        <Field label="In your words" optional={reason !== "other"} hint="What you saw, and in which step." error={missing === "note" ? "Say what is wrong." : undefined}>
          <textarea
            className="textarea"
            rows={3}
            maxLength={500}
            value={note}
            onChange={(e) => {
              setNote(e.target.value);
              setMissing(null);
            }}
          />
        </Field>
        <p className="small ink-2">Only Proba's operators read this, not the builder. If a step was rejected and you disagree, appeal it under Submissions.</p>
        {error ? (
          <div className="form-error" role="alert">
            {error}
          </div>
        ) : null}
      </Dialog>
    </>
  );
}
