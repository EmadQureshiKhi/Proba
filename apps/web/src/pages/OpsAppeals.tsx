import { REJECT_REASONS, type OpsAppealDto, type RejectReason } from "@proba/shared";
import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { ops } from "../api/endpoints";
import { errorCode, errorMessage } from "../api/errors";
import { useResource } from "../api/useResource";
import { useTitle } from "../app/guards";
import { STEP_ICON } from "../lib/campaignDraft";
import { fmtDateTime, fmtRelative } from "../lib/format";
import { EvidenceView } from "../ui/EvidenceView";
import { Field } from "../ui/Field";
import { Hash } from "../ui/Copy";
import { Icon } from "../ui/Icon";
import { SubmissionStatus } from "../ui/Status";
import { PageHead } from "../ui/PageHead";
import { EmptyState, ErrorState, PageLoading } from "../ui/States";
import { useToast } from "../ui/Toast";

const OUTCOME: Record<OpsAppealDto["status"], { label: string; tone: "review" | "danger" | "paid" }> = {
  open: { label: "Open", tone: "review" },
  upheld: { label: "Rejection upheld", tone: "danger" },
  overturned: { label: "Overturned, paid", tone: "paid" },
  expired_for_tester: { label: "Not decided in time, paid", tone: "paid" },
};

function OutcomeBadge({ status }: { status: OpsAppealDto["status"] }) {
  return <span className={`badge badge-${OUTCOME[status].tone}`}>{OUTCOME[status].label}</span>;
}

/** Operator appeals: watch the evidence, read both sides, then uphold the rejection or overturn it and pay. */
export function OpsAppeals() {
  useTitle("Appeals");
  const [params, setParams] = useSearchParams();
  const tab = params.get("tab") === "decided" ? "decided" : "open";
  const res = useResource("ops-appeals", () => ops.appeals("all"), { pollMs: 15_000 });
  const { state } = res;
  const all = state.status === "ready" ? state.data.appeals : [];
  const open = all.filter((a) => a.status === "open");
  const decided = all.filter((a) => a.status !== "open").sort((a, b) => (b.resolvedAt ?? "").localeCompare(a.resolvedAt ?? ""));
  const list = tab === "open" ? open : decided;
  const selectedId = params.get("a");
  const selected = list.find((a) => a.id === selectedId) ?? null;
  const select = (id: string | null, t: string = tab) => {
    const next = new URLSearchParams(params);
    if (id) next.set("a", id);
    else next.delete("a");
    if (t === "decided") next.set("tab", "decided");
    else next.delete("tab");
    setParams(next, { replace: true });
  };
  // When the list and the detail sit side by side (wide screens, past the sidebar), keep something selected.
  useEffect(() => {
    if (!selected && list[0] && window.matchMedia("(min-width: 1140px)").matches) select(list[0].id);
  }, [selected, list[0]?.id]);

  return (
    <div className={`page tp-page appeals-page${selected ? " has-selection" : ""}`}>
      <PageHead title="Appeals">
        Testers appeal a rejected think-aloud once. Watch the recording, read the builder's reason and the tester's case, then decide. An appeal nobody decides in time is paid to the tester.
      </PageHead>
      {state.status === "loading" ? (
        <PageLoading />
      ) : state.status === "error" ? (
        <div className="card">
          <ErrorState error={state.error} onRetry={() => void res.reload()} />
        </div>
      ) : (
        <div className="appeals-layout">
          <div className="appeals-list-col">
            <div className="tabs" role="tablist" aria-label="Appeals">
              <button type="button" role="tab" className="tab" aria-selected={tab === "open"} onClick={() => select(null, "open")}>
                Open <span className="count">{open.length}</span>
              </button>
              <button type="button" role="tab" className="tab" aria-selected={tab === "decided"} onClick={() => select(null, "decided")}>
                Decided <span className="count">{decided.length}</span>
              </button>
            </div>
            {list.length === 0 ? (
              <EmptyState icon="checkCircle" title={tab === "open" ? "No open appeals" : "No decided appeals yet"}>
                {tab === "open" ? "Appeals appear here when a tester disputes a rejection." : "Upheld and overturned appeals appear here."}
              </EmptyState>
            ) : (
              <ul className="appeals-list" role="list">
                {list.map((a) => (
                  <li key={a.id}>
                    <button type="button" className={`review-item appeal-item${a.id === selectedId ? " selected" : ""}`} onClick={() => select(a.id)} aria-current={a.id === selectedId || undefined}>
                      <span className="task-icon sm" aria-hidden="true">
                        <Icon name={STEP_ICON[a.submission.stepKind]} size={16} />
                      </span>
                      <span className="grow appeal-item-text">
                        <span className="strong">{a.submission.testerName}</span>
                        <span className="small ink-2 truncate">
                          {a.submission.stepTitle} · {a.campaignTitle}
                        </span>
                      </span>
                      <span className="appeal-item-meta">{a.status === "open" ? <DuePill due={a.dueAt} /> : <OutcomeBadge status={a.status} />}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className="appeals-detail-col">
            {selected ? (
              <AppealDetail
                key={selected.id}
                a={selected}
                onBack={() => select(null)}
                onDecided={() => {
                  select(null);
                  void res.reload();
                }}
              />
            ) : (
              <div className="card appeals-empty">
                <EmptyState icon="eye" title="Pick an appeal">
                  Watch the recording and read both sides before you decide.
                </EmptyState>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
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

/** Appeal due times are real timestamps (already scaled for demo-clock campaigns). */
function dueLabel(due: string, now: number): string {
  const s = (Date.parse(due) - now) / 1000;
  if (s <= 0) return "Paying the tester";
  if (s < 3600) return `${Math.max(1, Math.ceil(s / 60))} min left`;
  return `${Math.ceil(s / 3600)} h left`;
}

function DuePill({ due }: { due: string }) {
  const now = useNow();
  const soon = Date.parse(due) - now < 6 * 3600_000;
  return <span className={`appeal-due${soon ? " soon" : ""}`}>{dueLabel(due, now)}</span>;
}

function AppealDetail({ a, onBack, onDecided }: { a: OpsAppealDto; onBack: () => void; onDecided: () => void }) {
  const s = a.submission;
  const toast = useToast();
  const now = useNow();
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<"uphold" | "overturn" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const isOpen = a.status === "open";
  const reason = s.reasonCode ? REJECT_REASONS[s.reasonCode as RejectReason] : null;

  async function decide(decision: "uphold" | "overturn") {
    setBusy(decision);
    setError(null);
    try {
      await ops.decideAppeal(a.id, decision, note.trim() || undefined);
      toast(decision === "overturn" ? `Overturned. Paying ${s.testerName} now.` : "Rejection upheld. The tester sees your note.", decision === "overturn" ? "coins" : "checkCircle");
      onDecided();
    } catch (err) {
      // Someone else (or the timeout) decided first: show it and refresh the list.
      if (errorCode(err) === "already_decided") {
        toast("This appeal was already decided.", "info");
        onDecided();
        return;
      }
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  return (
    <article className="card appeal-detail" aria-labelledby="appeal-h">
      <div className="card-head">
        <div className="row row-nowrap" style={{ minWidth: 0 }}>
          <button type="button" className="btn btn-ghost btn-sm icon-btn appeal-back" onClick={onBack} aria-label="Back to the list">
            <Icon name="arrowLeft" size={18} />
          </button>
          <div style={{ minWidth: 0 }}>
            <h2 id="appeal-h" className="appeal-title">
              {s.testerName} · {s.stepTitle}
            </h2>
            <div className="xsmall muted truncate">
              <Link to={`/r/${a.campaignId}`}>{a.campaignTitle}</Link> · Submitted {fmtDateTime(s.createdAt)}
            </div>
          </div>
        </div>
        {isOpen ? <SubmissionStatus status={s.status} /> : <OutcomeBadge status={a.status} />}
      </div>
      <div className="card-body stack stack-5">
        <EvidenceView s={s} />
        <dl className="dl">
          <dt>Rejected for</dt>
          <dd>
            <strong>{reason ?? "Overturned"}</strong>
            {s.decisionNote ? <div className="small ink-2">Builder's note: "{s.decisionNote}"</div> : null}
          </dd>
          <dt>Tester's case</dt>
          <dd className="small">
            "{a.note}"
            <div className="xsmall muted">Appealed {fmtRelative(a.createdAt)}</div>
          </dd>
          <dt>Evidence hash</dt>
          <dd>
            <Hash value={s.evidenceSha256} label="evidence hash" />
          </dd>
          {isOpen ? (
            <>
              <dt>Decide by</dt>
              <dd className="small">
                {fmtDateTime(a.dueAt)} <span className="muted">({dueLabel(a.dueAt, now)})</span>
              </dd>
            </>
          ) : (
            <>
              <dt>Decided</dt>
              <dd className="small">
                {OUTCOME[a.status].label} {a.resolvedAt ? <span className="muted">{fmtRelative(a.resolvedAt)}</span> : null}
                {a.decisionNote ? <div className="ink-2">Your note: "{a.decisionNote}"</div> : null}
              </dd>
            </>
          )}
        </dl>
      </div>
      {isOpen ? (
        <div className="card-foot stack stack-4">
          <Field label="Note to the tester" optional hint="They see it on their submission. Say what decided it.">
            <textarea className="textarea" rows={2} value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} />
          </Field>
          {error ? <div className="form-error">{error}</div> : null}
          <div className="appeal-decide">
            <button type="button" className="btn btn-danger" onClick={() => void decide("uphold")} disabled={busy !== null}>
              {busy === "uphold" ? <span className="spinner" aria-hidden="true" /> : <Icon name="x" size={16} />}
              Uphold the rejection
            </button>
            <button type="button" className="btn btn-primary" onClick={() => void decide("overturn")} disabled={busy !== null}>
              {busy === "overturn" ? <span className="spinner" aria-hidden="true" /> : <Icon name="check" size={18} />}
              Overturn and pay
            </button>
          </div>
        </div>
      ) : null}
    </article>
  );
}
