import { REJECT_REASONS, type PublicCampaignDto, type RejectReason, type SubmissionDto } from "@proba/shared";
import { useState } from "react";
import { Link } from "react-router";
import { me as meApi, submissions as subApi } from "../../api/endpoints";
import { errorMessage } from "../../api/errors";
import { useStreamEvents } from "../../api/stream";
import { useResource } from "../../api/useResource";
import { useTitle } from "../../app/guards";
import { STEP_ICON } from "../../lib/campaignDraft";
import { demoHours, fmtDateTime, fmtRelative, fmtWhen, hoursLabel, occurrenceLabel } from "../../lib/format";
import { Hash } from "../../ui/Copy";
import { Dialog } from "../../ui/Dialog";
import { RecordingDeleted } from "../../ui/EvidenceView";
import { handedInFiles } from "../../lib/step-facts";
import { Field } from "../../ui/Field";
import { Icon } from "../../ui/Icon";
import { Money } from "../../ui/Money";
import { MockTag, payoutWaitText } from "../../ui/Status";
import { PageHead } from "../../ui/PageHead";
import { EmptyState, ErrorState, SkeletonCard } from "../../ui/States";
import { useToast } from "../../ui/Toast";

interface Data {
  subs: SubmissionDto[];
  campaigns: Map<string, PublicCampaignDto>;
}

const APPEAL_OUTCOME: Record<string, string> = {
  upheld: "Appeal decided: the rejection stands.",
  overturned: "Appeal won: approved and paid.",
  expired_for_tester: "Appeal not decided in time, so it was approved and paid.",
};

export function Submissions() {
  useTitle("Submissions");
  const res = useResource<Data>("subs", async () => {
    const [s, t] = await Promise.all([meApi.submissions(), meApi.tasks().catch(() => ({ campaigns: [] }))]);
    return { subs: s.submissions, campaigns: new Map(t.campaigns.map((e) => [e.campaign.id, e.campaign])) };
  });
  useStreamEvents(["submission.decided", "submission.created", "payout.paid", "payout.updated", "payout.waiting"], () => void res.reload());
  const { state } = res;
  return (
    <div className="page page-medium tp-page">
      <PageHead title="Submissions">Every step you sent, its decision and its payout. Rejections always come with a reason.</PageHead>
      {state.status === "loading" ? (
        <div className="stack stack-3" aria-busy="true">
          <SkeletonCard lines={2} height={120} />
          <SkeletonCard lines={2} height={120} />
          <SkeletonCard lines={2} height={120} />
        </div>
      ) : state.status === "error" ? (
        <div className="card">
          <ErrorState error={state.error} onRetry={() => void res.reload()} />
        </div>
      ) : state.data.subs.length === 0 ? (
        <div className="card">
          <EmptyState
            icon="inbox"
            title="Nothing submitted yet"
            action={
              <Link to="/tasks" className="btn">
                Go to your tasks
              </Link>
            }
          >
            Steps you submit appear here with their review status and payout.
          </EmptyState>
        </div>
      ) : (
        <ul className="sub-list">
          {state.data.subs.map((s) => (
            <li key={s.id}>
              <SubmissionRow
                s={s}
                c={state.data.campaigns.get(s.campaignId) ?? null}
                onChange={(next) => res.set((prev) => ({ campaigns: prev?.campaigns ?? new Map(), subs: (prev?.subs ?? []).map((x) => (x.id === next.id ? next : x)) }))}
              />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Review status in this page's colours: approved and paid are green. */
const STATUS: Record<SubmissionDto["status"], [string, string]> = {
  pending_review: ["In review", "review"],
  approved: ["Approved", "approved"],
  rejected: ["Rejected", "rejected"],
  appealed: ["Appealed", "appealed"],
};

function SubmissionRow({ s, c, onChange }: { s: SubmissionDto; c: PublicCampaignDto | null; onChange: (s: SubmissionDto) => void }) {
  const { disputeRule, timeoutS } = s.rules;
  const [appealing, setAppealing] = useState(false);
  const [note, setNote] = useState("");
  const [noteError, setNoteError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const toast = useToast();
  const operatorAppeal = disputeRule === "one_appeal_operator";
  const canAppeal = Boolean(s.canAppeal);
  const rate = c?.ckbUsdRate;
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const files = handedInFiles(s);
  const paid = s.payout?.status === "paid" ? s.payout : null;
  const video = files?.icon === "video";
  // A reviewer still needs the files while the step is in review or under an open appeal.
  const reviewerNeedsIt = s.status === "pending_review" || s.status === "appealed" || s.appeal?.status === "open";

  async function deleteRecording() {
    setDeleting(true);
    setDeleteError(null);
    try {
      const res = await meApi.deleteRecording(s.id);
      onChange(res.submission);
      setConfirmDelete(false);
      toast("Deleted. The evidence hash stays on the report.", "checkCircle");
    } catch (err) {
      setDeleteError(errorMessage(err));
    } finally {
      setDeleting(false);
    }
  }

  async function appeal() {
    if (note.trim().length < 3) {
      setNoteError("Tell the reviewer what they missed (3 characters or more).");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const updated = await subApi.appeal(s.id, note.trim());
      onChange(updated);
      setAppealing(false);
      toast("Appeal sent. You will see the decision here.", "checkCircle");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <article className="card sub-card">
      <div className="sub-head">
        <span className="task-icon" aria-hidden="true">
          <Icon name={STEP_ICON[s.stepKind]} size={18} />
        </span>
        <div className="sub-head-text">
          <h2 className="sub-title">
            {s.stepTitle}
            {s.occurrenceKey !== "once" ? <span className="muted"> · {occurrenceLabel(s.occurrenceKey)}</span> : null}
          </h2>
          <div className="xsmall muted truncate">
            {s.campaignTitle ? `${s.campaignTitle} · ` : ""}
            {fmtDateTime(s.createdAt)}
            {s.lateByS ? " · handed in late" : ""}
          </div>
        </div>
        <span className="sub-state">
          {paid ? (
            <Link to="/earnings" className="sub-paid" aria-label="Its receipt">
              <Money shannons={paid.amountShannons} rate={rate} inline />
            </Link>
          ) : null}
          <span className={`badge badge-${paid && s.status === "approved" ? "paid" : STATUS[s.status][1]}`}>{paid && s.status === "approved" ? "Paid" : STATUS[s.status][0]}</span>
        </span>
      </div>

      <div className="sub-body stack stack-3">
        {s.status === "pending_review" ? (
          <p className="small ink-2 row">
            <Icon name="clock" size={15} />
            <span>
              In review.{" "}
              {s.reviewDueAt
                ? c && c.clockSpeed > 1
                  ? `Approved automatically in ${Math.max(0, Math.ceil(demoHours((Date.parse(s.reviewDueAt) - Date.now()) / 1000, c.clockSpeed)))} h if not decided.`
                  : `Approved automatically ${fmtRelative(s.reviewDueAt)} if not decided.`
                : ""}
            </span>
            {c?.demo ? <MockTag kind="demoClock" clockSpeed={c.clockSpeed} /> : null}
          </p>
        ) : null}

        {s.status === "approved" && s.decidedBy === "timeout" ? (
          <p className="small row">
            <Icon name="clock" size={15} />
            <span>
              <strong>Auto-approved after {hoursLabel(timeoutS ?? 172_800)}</strong> <span className="ink-2">because the builder did not decide in time.</span>
            </span>
            {c?.demo ? <MockTag kind="demoClock" clockSpeed={c.clockSpeed} /> : null}
          </p>
        ) : null}

        {s.status === "rejected" || s.status === "appealed" ? (
          <div className="reason-box">
            <span className="xsmall muted">Reason</span>
            <span className="strong">{s.reasonCode ? REJECT_REASONS[s.reasonCode as RejectReason] : "Not given"}</span>
            {s.decisionNote ? <span className="small ink-2">Builder's note: "{s.decisionNote}"</span> : null}
            {s.decidedBy === "automatic" ? <span className="xsmall ink-2">Decided automatically</span> : null}
          </div>
        ) : null}

        {s.appeal ? (
          <div className="small ink-2 stack stack-1">
            {s.appeal.status === "open" ? (
              <p>
                <strong>Appeal open.</strong> Decided by {s.appeal.route === "reproduction" ? "a second tester reproducing the bug" : "Proba's operator"} by {fmtDateTime(s.appeal.dueAt)}. If nobody decides, it is paid to you.
              </p>
            ) : (
              <p>
                <strong>{APPEAL_OUTCOME[s.appeal.status] ?? "Appeal decided."}</strong>
              </p>
            )}
            {s.appeal.decisionNote ? <p>Operator's note: "{s.appeal.decisionNote}"</p> : null}
          </div>
        ) : null}

        {s.payout && !paid ? (
          <div className="row row-between payout-line">
            <span className="tp-state wait">
              <Icon name="clock" size={15} />
              <span>{payoutWaitText(s.payout)}</span>
            </span>
            <Money shannons={s.payout.amountShannons} rate={rate} inline />
          </div>
        ) : null}

        {canAppeal && !appealing ? (
          <div>
            <button type="button" className="btn btn-sm" onClick={() => setAppealing(true)}>
              Appeal this decision
            </button>
            <p className="xsmall muted" style={{ marginTop: 6 }}>
              {s.appealUntil ? `The money for this step is kept for you until ${fmtWhen(s.appealUntil)}. ` : "You can still appeal while the campaign has money for this step. "}
              One appeal per step. {disputeRule === "one_appeal_reproduction" ? "A second tester's reproduction decides it." : "Proba's operator decides it within 48 hours."}
            </p>
          </div>
        ) : null}
        {appealing ? (
          <div className="stack stack-3 appeal-form">
            <Field label="Why should this be approved?" error={noteError} hint={s.evidenceUrl && video ? "Point to the moment in your recording, or what the reviewer missed." : "Say what the reviewer missed."}>
              <textarea
                className="textarea"
                rows={3}
                value={note}
                maxLength={1000}
                onChange={(e) => {
                  setNote(e.target.value);
                  setNoteError(undefined);
                }}
              />
            </Field>
            {error ? <div className="form-error">{error}</div> : null}
            <div className="row">
              <button type="button" className="btn btn-primary btn-sm" onClick={() => void appeal()} disabled={busy}>
                {busy ? <span className="spinner" aria-hidden="true" /> : null}
                Send appeal
              </button>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setAppealing(false)}>
                Cancel
              </button>
            </div>
          </div>
        ) : null}

        {s.evidenceDeleted ? (
          <RecordingDeleted deleted={s.evidenceDeleted} compact what={files ? `${files.many ? "These" : "This"} ${files.noun}` : undefined} />
        ) : s.evidenceUrl && files ? (
          <div className="recording-line">
            <div className="recording-line-text">
              <span className="small strong row row-nowrap">
                <Icon name={files.icon} size={15} />
                Your {files.noun}
              </span>
              <span className="xsmall muted row row-nowrap">
                Evidence hash <Hash value={s.evidenceSha256} label="evidence hash" />
              </span>
            </div>
            {reviewerNeedsIt ? (
              <span className="xsmall muted recording-line-note">
                {s.status === "pending_review" ? `You can delete ${files.many ? "them" : "it"} once the step is decided.` : `You can delete ${files.many ? "them" : "it"} once your appeal is decided.`}
              </span>
            ) : (
              <button type="button" className="btn btn-sm btn-ghost sub-delete" onClick={() => setConfirmDelete(true)}>
                <Icon name="trash" size={15} />
                Delete {files.noun}
              </button>
            )}
          </div>
        ) : null}
      </div>

      <Dialog
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        title={files ? `Delete ${files.many ? "these" : "this"} ${files.noun}?` : "Delete?"}
        actions={
          <>
            <button type="button" className="btn" onClick={() => setConfirmDelete(false)} disabled={deleting}>
              Keep {files?.many ? "them" : "it"}
            </button>
            <button type="button" className="btn btn-danger-solid" onClick={() => void deleteRecording()} disabled={deleting}>
              {deleting ? <span className="spinner" aria-hidden="true" /> : null}
              Delete {files?.noun}
            </button>
          </>
        }
      >
        <ul className="explain-list ink-2">
          <li>{files?.many ? "The files are" : "The file is"} removed from Proba for good. Nobody, including you, can open {files?.many ? "them" : "it"} again.</li>
          <li>Its evidence hash stays on the campaign's public report and ledger{s.payout ? ", and your payout is not affected" : ""}.</li>
          {canAppeal && operatorAppeal ? <li>You can no longer appeal this rejection: the operator would have nothing to look at.</li> : null}
        </ul>
        {deleteError ? <div className="form-error">{deleteError}</div> : null}
      </Dialog>
    </article>
  );
}
