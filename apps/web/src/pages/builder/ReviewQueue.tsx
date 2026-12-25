import { REJECT_REASONS, type BuilderCampaignDto, type CampaignTesterDto, type MarkDto, type RejectReason, type SubmissionDto } from "@proba/shared";
import { useEffect, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { campaigns as api, submissions as subApi } from "../../api/endpoints";
import { errorMessage } from "../../api/errors";
import { useStreamEvents } from "../../api/stream";
import { useResource } from "../../api/useResource";
import { useTitle } from "../../app/guards";
import { useAuth } from "../../auth/AuthProvider";
import { STEP_ICON } from "../../lib/campaignDraft";
import { stepSummary } from "../../lib/step-facts";
import { demoHours, fmtDateTime, fmtDuration, fmtRelative, hoursLabel, occurrenceLabel } from "../../lib/format";
import { Hash } from "../../ui/Copy";
import { Field } from "../../ui/Field";
import { Icon } from "../../ui/Icon";
import { Money } from "../../ui/Money";
import { PageHead } from "../../ui/PageHead";
import { MockTag, PayoutStatus, SubmissionStatus, payoutWaitText } from "../../ui/Status";
import { EmptyState, ErrorState, PageLoading } from "../../ui/States";
import { useToast } from "../../ui/Toast";
import { EvidenceView, useReloadWhilePreparing, type Marks } from "../../ui/EvidenceView";
import { CampaignMeta } from "./parts";
import { BlockDialog, BlockedNote, TesterFlags, recordText, useUnblock } from "./testerParts";

const OPEN = (s: SubmissionDto) => s.status === "pending_review" || s.status === "appealed";
/** Rejection reasons that mean the evidence or the bug was already submitted; flagged in the list. */
const DUPLICATE: ReadonlySet<string> = new Set(["duplicate_evidence", "duplicate_bug"]);

export function ReviewQueue() {
  const { id = "" } = useParams();
  const camp = useResource(`campaign:${id}`, () => api.get(id));
  const queue = useResource(`queue:${id}`, () => api.reviewQueue(id).then((r) => r.submissions));
  // The record and the hints help with a decision, so the queue does not wait for them.
  const testers = useResource(`testers:${id}`, () => api.testers(id).then((r) => r.testers));
  const marks = useResource(`marks:${id}`, () => api.marks(id).then((r) => r.marks));
  useStreamEvents(["submission.created", "submission.decided", "payout.paid", "payout.updated", "payout.waiting"], (e) => {
    if (e.campaignId !== id) return;
    void queue.reload();
    void camp.reload();
    void testers.reload();
  });
  useReloadWhilePreparing(queue.state.data, queue.reload);
  useTitle(camp.state.data ? `Review: ${camp.state.data.title}` : "Review queue");
  if (camp.state.status === "loading" || queue.state.status === "loading") {
    return (
      <div className="page">
        <PageLoading />
      </div>
    );
  }
  if (camp.state.status === "error" || queue.state.status === "error") {
    return (
      <div className="page page-narrow">
        <ErrorState
          error={camp.state.error ?? queue.state.error}
          onRetry={() => {
            void camp.reload();
            void queue.reload();
          }}
        />
      </div>
    );
  }
  return (
    <QueueView
      c={camp.state.data}
      subs={queue.state.data}
      testers={testers.state.data ?? []}
      marks={marks.state.data ?? []}
      onMarks={(change) => marks.set((prev) => change(prev ?? []))}
      onTester={() => void testers.reload()}
      onDecided={(s) => {
        queue.set((prev) => (prev ?? []).map((x) => (x.id === s.id ? s : x)));
        void camp.reload();
      }}
    />
  );
}

type ChangeMarks = (change: (prev: MarkDto[]) => MarkDto[]) => void;

function QueueView({ c, subs, testers, marks, onMarks, onTester, onDecided }: { c: BuilderCampaignDto; subs: SubmissionDto[]; testers: CampaignTesterDto[]; marks: MarkDto[]; onMarks: ChangeMarks; onTester: () => void; onDecided: (s: SubmissionDto) => void }) {
  const [params, setParams] = useSearchParams();
  const tab = params.get("tab") === "decided" ? "decided" : "open";
  const open = subs.filter(OPEN);
  const decided = subs.filter((s) => !OPEN(s));
  const list = tab === "open" ? open : decided;
  const selectedId = params.get("s");
  const selected = subs.find((s) => s.id === selectedId) ?? null;
  const select = (id: string | null, t: string = tab) => {
    const next = new URLSearchParams(params);
    if (id) next.set("s", id);
    else next.delete("s");
    next.delete("f");
    next.delete("t");
    if (t === "decided") next.set("tab", "decided");
    else next.delete("tab");
    setParams(next, { replace: true });
  };
  // Opened from a marked moment: that recording starts there.
  const at = Number(params.get("t"));
  const start = params.get("f") && Number.isFinite(at) && at >= 0 ? { uploadId: params.get("f")!, atS: at } : null;
  const operator = useAuth().me?.account.role === "operator";
  // On wide screens keep something selected.
  useEffect(() => {
    if (!selected && list[0] && window.matchMedia("(min-width: 961px)").matches) select(list[0].id);
  }, [selected, list[0]?.id]);

  return (
    <div className={`page builder review-page${selected ? " has-selection" : ""}`}>
      <PageHead
        title="Review queue"
        actions={
          <>
            <Link to={operator ? "/ops/campaigns" : `/build/${c.id}`} className="btn btn-ghost">
              <Icon name="arrowLeft" size={16} />
              {operator ? "Campaigns" : "Overview"}
            </Link>
            {c.status === "live" && !operator ? (
              <Link to={`/build/${c.id}/edit`} className="btn">
                <Icon name="edit" size={16} />
                Edit wording
              </Link>
            ) : null}
          </>
        }
      >
        <p>Approve to pay in about a second. Rejections need a reason, and every reason is public.</p>
        <CampaignMeta c={c} />
      </PageHead>

      <div className="review-layout">
        <div className="review-list-col">
          <div className="tabs" role="tablist" aria-label="Submissions">
            <button type="button" role="tab" className="tab" aria-selected={tab === "open"} onClick={() => select(open[0]?.id ?? null, "open")}>
              To review <span className="count">{open.length}</span>
            </button>
            <button type="button" role="tab" className="tab" aria-selected={tab === "decided"} onClick={() => select(decided[0]?.id ?? null, "decided")}>
              Decided <span className="count">{decided.length}</span>
            </button>
          </div>
          {list.length === 0 ? (
            <EmptyState icon="checkCircle" title={tab === "open" ? "Nothing to review" : "Nothing decided yet"}>
              {tab === "open" ? "New submissions appear here as testers send them." : "Approved and rejected steps appear here."}
            </EmptyState>
          ) : (
            <ul className="review-list" role="list">
              {list.map((s) => (
                <li key={s.id}>
                  <button type="button" className={`review-item${s.id === selectedId ? " selected" : ""}`} onClick={() => select(s.id)} aria-current={s.id === selectedId || undefined}>
                    <span className="step-icon" aria-hidden="true">
                      <Icon name={STEP_ICON[s.stepKind]} size={16} />
                    </span>
                    <span className="grow review-item-text">
                      <span className="strong">{s.testerName}</span>
                      <span className="small ink-2">
                        {s.stepTitle}
                        {s.occurrenceKey !== "once" ? ` · ${occurrenceLabel(s.occurrenceKey)}` : ""}
                        {s.lateByS ? " · late" : ""}
                      </span>
                      {s.status === "rejected" && s.reasonCode ? (
                        <span className={`xsmall review-item-reason${DUPLICATE.has(s.reasonCode) ? " is-duplicate" : ""}`}>
                          {DUPLICATE.has(s.reasonCode) ? <Icon name="flag" size={12} /> : null}
                          {REJECT_REASONS[s.reasonCode]}
                        </span>
                      ) : null}
                    </span>
                    <span className="review-item-meta">{OPEN(s) && s.reviewDueAt ? <DueCountdown due={s.reviewDueAt} clockSpeed={c.clockSpeed} compact /> : <SubmissionStatus status={s.status} />}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
        <div className="review-detail-col">
          {selected ? (
            <Detail key={selected.id} s={selected} c={c} marks={{
                list: marks.filter((m) => m.submissionId === selected.id),
                start,
                add: async (uploadId, atS, note) => {
                  const m = await subApi.mark(selected.id, { uploadId, atS, note });
                  onMarks((prev) => [...prev, m]);
                },
                remove: async (m) => {
                  await subApi.unmark(m.submissionId, m.id);
                  onMarks((prev) => prev.filter((x) => x.id !== m.id));
                },
              }} t={testers.find((t) => t.testerId === selected.testerId) ?? null} onTester={onTester} onBack={() => select(null)} onDecided={onDecided} />
          ) : (
            <div className="card review-empty">
              <EmptyState icon="eye" title="Pick a submission">
                Look at the evidence, check the code and decide.
              </EmptyState>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/** Their record over all campaigns, hints, and whether this builder takes new steps from them. */
function TesterFacts({ t, campaignId, onChange }: { t: CampaignTesterDto; campaignId: string; onChange: () => void }) {
  const [blocking, setBlocking] = useState(false);
  const unblock = useUnblock(campaignId, onChange);
  return (
    <>
      <span className="small">{recordText(t.record)}</span>
      <TesterFlags flags={t.flags} />
      {t.blocked ? <BlockedNote blocked={t.blocked} /> : null}
      <span>
        <button type="button" className="link-btn xsmall quiet-link" onClick={() => (t.blocked ? void unblock(t) : setBlocking(true))}>
          {t.blocked ? "Unblock" : "Block this tester"}
        </button>
      </span>
      {blocking ? <BlockDialog campaignId={campaignId} t={t} onClose={() => setBlocking(false)} onDone={onChange} /> : null}
    </>
  );
}

function useNow(ms = 1000): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

function DueCountdown({ due, clockSpeed, compact }: { due: string; clockSpeed: number; compact?: boolean }) {
  const now = useNow();
  const realS = Math.max(0, (Date.parse(due) - now) / 1000);
  const h = demoHours(realS, clockSpeed);
  const label = realS <= 0 ? "Auto-approving" : clockSpeed > 1 ? `${Math.ceil(h)} h left` : h >= 1 ? `${Math.ceil(h)} h left` : `${Math.ceil(realS / 60)} min left`;
  if (compact) return <span className={`due-pill${h < 12 ? " soon" : ""}`}>{label}</span>;
  return <span>{label}</span>;
}

function Detail({ s, c, t, marks, onTester, onBack, onDecided }: { s: SubmissionDto; c: BuilderCampaignDto; t: CampaignTesterDto | null; marks: Marks; onTester: () => void; onBack: () => void; onDecided: (s: SubmissionDto) => void }) {
  const { disputeRule, timeoutS } = s.rules;
  const step = c.steps.find((x) => x.id === s.stepId);
  const toast = useToast();
  const [reason, setReason] = useState<RejectReason | "">("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reasonError, setReasonError] = useState(false);
  const isOpen = OPEN(s);
  const now = useNow();

  async function approve() {
    setBusy("approve");
    setError(null);
    try {
      const updated = await subApi.approve(s.id);
      onDecided(updated);
      toast(`Approved. Paying ${s.testerName} now.`, "coins");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }
  async function reject() {
    if (!reason) {
      setReasonError(true);
      document.getElementById("reject-reason")?.focus();
      return;
    }
    setBusy("reject");
    setError(null);
    try {
      const updated = await subApi.reject(s.id, reason, note.trim() || undefined);
      onDecided(updated);
      toast(`Rejected: ${REJECT_REASONS[reason]}. Nothing was paid.`, "x");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  const realLeft = s.reviewDueAt ? Math.max(0, (Date.parse(s.reviewDueAt) - now) / 1000) : null;

  return (
    <article className="card review-detail" aria-labelledby="detail-h">
      <div className="card-head">
        <div className="row row-nowrap" style={{ minWidth: 0 }}>
          <button type="button" className="btn btn-ghost btn-sm icon-btn back-btn" onClick={onBack} aria-label="Back to the list">
            <Icon name="arrowLeft" size={18} />
          </button>
          <div style={{ minWidth: 0 }}>
            <h2 id="detail-h" className="detail-title">
              {s.testerName} · {s.stepTitle}
            </h2>
            <div className="xsmall muted">
              Submitted {fmtDateTime(s.createdAt)}
              {s.occurrenceKey !== "once" ? ` · ${occurrenceLabel(s.occurrenceKey)}` : ""}
            </div>
            {s.lateByS ? (
              <div className="xsmall late-note">
                <Icon name="clock" size={13} />
                Handed in {fmtDuration(Math.max(1, Math.round(s.lateByS / 60)) * 60)} after the time ran out. It pays the same if you approve it.
              </div>
            ) : null}
          </div>
        </div>
        <SubmissionStatus status={s.status} />
      </div>
      <div className="card-body stack stack-5">
        <EvidenceView s={s} marks={marks} />

        <dl className="dl">
          <dt>Pays</dt>
          <dd>{step ? <Money shannons={step.payoutShannons} rate={c.ckbUsdRate} inline /> : "-"}</dd>
          {t ? (
            <>
              <dt>Tester</dt>
              <dd className="stack stack-1">
                <TesterFacts t={t} campaignId={c.id} onChange={onTester} />
              </dd>
            </>
          ) : null}
          <dt>Evidence hash</dt>
          <dd>
            <Hash value={s.evidenceSha256} label="evidence hash" />
          </dd>
          {step ? (
            <>
              <dt>Rule</dt>
              <dd className="small ink-2">{stepSummary(step)}</dd>
            </>
          ) : null}
          {s.appeal ? (
            <>
              <dt>Appeal</dt>
              <dd className="small">
                <span className="strong">Open, decided by {s.appeal.route === "reproduction" ? "a second tester's reproduction" : "Proba's operator"}</span> by {fmtDateTime(s.appeal.dueAt)}.
                <br />
                <span className="ink-2">"{s.appeal.note}"</span>
              </dd>
            </>
          ) : null}
          {!isOpen ? (
            <>
              <dt>Decision</dt>
              <dd className="small">
                {s.decidedBy === "timeout" ? (
                  <span className="row">
                    <strong>Auto-approved after {hoursLabel(timeoutS ?? 172_800)}</strong>
                    {c.demo ? <MockTag kind="demoClock" clockSpeed={c.clockSpeed} /> : null}
                  </span>
                ) : s.status === "rejected" ? (
                  <>
                    <strong>Rejected: {s.reasonCode ? REJECT_REASONS[s.reasonCode as RejectReason] : "no reason"}</strong> {s.decidedBy === "automatic" ? "(automatic)" : ""}
                    {s.decisionNote ? <span className="ink-2"> "{s.decisionNote}"</span> : null}
                  </>
                ) : (
                  <strong>Approved {s.decidedBy === "automatic" ? "automatically" : "by you"}</strong>
                )}{" "}
                <span className="muted">{fmtRelative(s.decidedAt)}</span>
              </dd>
              {s.payout ? (
                <>
                  <dt>Payout</dt>
                  <dd className="stack stack-1">
                    <span className="row payout-state">
                      <PayoutStatus status={s.payout.status} />
                      {s.payout.paymentHash && s.payout.status === "paid" ? <Hash value={s.payout.paymentHash} label="payment hash" /> : null}
                    </span>
                    {s.payout.status !== "paid" ? <span className="xsmall muted">{payoutWaitText(s.payout)}</span> : null}
                  </dd>
                </>
              ) : null}
            </>
          ) : null}
        </dl>
      </div>

      {isOpen ? (
        <div className="card-foot stack stack-4">
          {realLeft !== null && timeoutS ? (
            <div className="auto-approve">
              <Icon name="clock" size={16} />
              <span className="grow small">
                {realLeft > 0 ? (
                  <>
                    Auto-approves in <strong className="num">{Math.ceil(demoHours(realLeft, c.clockSpeed))} h</strong> if you do not decide ({hoursLabel(timeoutS)} rule).
                  </>
                ) : (
                  <strong>Auto-approving now.</strong>
                )}
              </span>
              {c.demo ? <MockTag kind="demoClock" clockSpeed={c.clockSpeed} /> : null}
            </div>
          ) : null}
          {s.status === "pending_review" ? (
            <div className="reject-row">
              <Field label="Reject with a reason" error={reasonError ? "Pick the reason testers and the public report will see." : undefined} id="reject-reason">
                <select
                  className="select"
                  value={reason}
                  onChange={(e) => {
                    setReason(e.target.value as RejectReason);
                    setReasonError(false);
                  }}
                >
                  <option value="">Choose a reason</option>
                  {(Object.keys(REJECT_REASONS) as RejectReason[]).map((k) => (
                    <option key={k} value={k}>
                      {REJECT_REASONS[k]}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Note to the tester" optional>
                <input className="input" value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} placeholder="What was missing" />
              </Field>
            </div>
          ) : null}
          {error ? <div className="form-error">{error}</div> : null}
          <div className="decide-row">
            {s.status === "pending_review" ? (
              <button type="button" className="btn btn-danger" onClick={() => void reject()} disabled={busy !== null}>
                {busy === "reject" ? <span className="spinner" aria-hidden="true" /> : <Icon name="x" size={16} />}
                Reject
              </button>
            ) : null}
            <button type="button" className="btn btn-primary" onClick={() => void approve()} disabled={busy !== null}>
              {busy === "approve" ? <span className="spinner" aria-hidden="true" /> : <Icon name="check" size={18} />}
              {s.status === "appealed" ? "Accept the appeal and pay" : "Approve and pay"}
            </button>
          </div>
          {(disputeRule === "one_appeal_reproduction" || disputeRule === "one_appeal_operator") && s.status === "pending_review" ? (
            <p className="xsmall muted">
              {disputeRule === "one_appeal_reproduction"
                ? "If you reject, the tester can appeal once; a second tester's reproduction decides."
                : "If you reject, the tester can appeal once to Proba's operator."}
            </p>
          ) : null}
        </div>
      ) : null}
    </article>
  );
}
