import { REJECT_REASONS, type BuilderCampaignDto, type RejectReason, type ReportRowDto } from "@proba/shared";
import { useState } from "react";
import { Link, useParams } from "react-router";
import { campaigns as api } from "../../api/endpoints";
import { useStreamEvents } from "../../api/stream";
import { useResource } from "../../api/useResource";
import { useTitle } from "../../app/guards";
import { fmtDateTime, fmtLatency, plural, secondsBetween, toBig } from "../../lib/format";
import { Hash } from "../../ui/Copy";
import { Icon } from "../../ui/Icon";
import { Money } from "../../ui/Money";
import { PageHead } from "../../ui/PageHead";
import { EmptyState, ErrorState, PageLoading, Skeleton } from "../../ui/States";
import { useToast } from "../../ui/Toast";
import { CampaignMeta, Kpi, downloadReport } from "./parts";

type Filter = "all" | "paid" | "review" | "rejected";

/** What one report row stands for: paid needs a paid time, approved without one is still being paid. */
function rowState(r: ReportRowDto): "paid" | "paying" | "review" | "rejected" {
  if (r.paidAt) return "paid";
  if (r.status === "approved") return "paying";
  if (r.status === "rejected") return "rejected";
  return "review";
}

const FILTERS: Array<[Filter, string]> = [
  ["all", "All"],
  ["paid", "Paid"],
  ["review", "In review"],
  ["rejected", "Rejected"],
];

/** The latest thing that happened to a row, for ordering newest first. */
const lastAt = (r: ReportRowDto) => Date.parse(r.paidAt ?? r.decidedAt ?? r.submittedAt);

export function Payouts() {
  const { id = "" } = useParams();
  const camp = useResource(`campaign:${id}`, () => api.get(id));
  const report = useResource(`report:${id}`, () => api.report(id));
  useStreamEvents(["submission.created", "submission.decided", "payout.paid", "payout.updated", "campaign.updated", "campaign.closed"], (e) => {
    if (e.campaignId !== id) return;
    void camp.reload();
    void report.reload();
  });
  useTitle(camp.state.data ? `Payouts: ${camp.state.data.title}` : "Payouts ledger");
  if (camp.state.status === "loading") {
    return (
      <div className="page builder">
        <PageLoading />
      </div>
    );
  }
  if (camp.state.status === "error") {
    return (
      <div className="page page-narrow">
        <ErrorState error={camp.state.error} onRetry={() => void camp.reload()} />
      </div>
    );
  }
  return <LedgerView c={camp.state.data} rows={report.state.data?.rows ?? null} medianSeconds={report.state.data?.metrics.medianApprovalToPaySeconds ?? null} error={report.state.status === "error" ? report.state.error : null} onRetry={() => void report.reload()} />;
}

function LedgerView({ c, rows, medianSeconds, error, onRetry }: { c: BuilderCampaignDto; rows: ReportRowDto[] | null; medianSeconds: number | null; error: Error | null; onRetry: () => void }) {
  const [filter, setFilter] = useState<Filter>("all");
  const toast = useToast();
  const sorted = [...(rows ?? [])].sort((a, b) => lastAt(b) - lastAt(a));
  const count = (f: Filter) => (f === "all" ? sorted.length : sorted.filter((r) => (f === "paid" ? rowState(r) === "paid" : rowState(r) === f)).length);
  const shown = filter === "all" ? sorted : sorted.filter((r) => (filter === "paid" ? rowState(r) === "paid" : rowState(r) === filter));
  const paidRows = sorted.filter((r) => r.paidAt);
  const paidTotal = paidRows.reduce((a, r) => a + toBig(r.amountShannons), 0n);
  const median = medianSeconds;

  async function save(format: "csv" | "json") {
    if (!(await downloadReport(c, format))) toast(`The ${format.toUpperCase()} file did not download. Try again.`, "alert");
  }

  return (
    <div className="page builder">
      <PageHead
        title="Payouts ledger"
        actions={
          <>
            <button type="button" className="btn" onClick={() => void save("csv")}>
              <Icon name="download" size={16} />
              CSV
            </button>
            <button type="button" className="btn" onClick={() => void save("json")}>
              <Icon name="download" size={16} />
              JSON
            </button>
          </>
        }
      >
        <p>Every step testers submitted, what it paid and the payment hash that proves it.</p>
        <CampaignMeta c={c} />
      </PageHead>

      <div className="stack stack-5">
        <section className="kpis kpis-4" aria-label="Totals">
          <Kpi label="Paid out" value={<Money shannons={paidTotal} rate={c.ckbUsdRate} />} sub={paidRows.length ? `For ${plural(paidRows.length, "step")}` : undefined} />
          <Kpi label="Approval to paid" value={median !== null ? fmtLatency(median) : "-"} sub="Median" />
          <Kpi label="In review" value={rows ? count("review") : "-"} tone={rows && count("review") > 0 ? "attention" : undefined} />
          <Kpi label="Rejected" value={rows ? count("rejected") : "-"} sub="Reasons are public" />
        </section>

        <section className="card" aria-labelledby="ledger-h">
          <div className="panel-head panel-head-wrap">
            <h2 id="ledger-h" className="panel-label">
              Ledger
            </h2>
            {rows && sorted.length === 0 ? null : (
              <div className="seg" role="group" aria-label="Show">
                {FILTERS.map(([f, label]) => (
                  <button key={f} type="button" className="seg-btn" aria-pressed={filter === f} onClick={() => setFilter(f)} disabled={!rows}>
                    {label}
                    {rows ? <span className="seg-count">{count(f)}</span> : null}
                  </button>
                ))}
              </div>
            )}
          </div>
          {error ? (
            <ErrorState error={error} onRetry={onRetry} title="The ledger did not load" />
          ) : rows === null ? (
            <div className="panel-body stack stack-3" role="status" aria-live="polite">
              <span className="visually-hidden">Loading the ledger</span>
              {[0, 1, 2, 3].map((i) => (
                <Skeleton key={i} h={40} />
              ))}
            </div>
          ) : sorted.length === 0 ? (
            <EmptyState icon="receipt" title="No submissions yet">
              {c.status === "live" ? "Steps appear here as testers submit them. Approved steps are paid in about a second." : "Steps appear here once the campaign is live and testers submit them."}
            </EmptyState>
          ) : shown.length === 0 ? (
            <EmptyState icon="receipt" title={filter === "paid" ? "No paid steps yet" : filter === "review" ? "Nothing in review" : "Nothing rejected"}>
              {filter === "review" ? "Every submitted step is decided." : null}
            </EmptyState>
          ) : (
            <table className="rows-table payout-table">
              <thead>
                <tr>
                  <th scope="col">Step</th>
                  <th scope="col">Tester</th>
                  <th scope="col">Status</th>
                  <th scope="col" className="right">
                    Amount
                  </th>
                  <th scope="col">Payment hash</th>
                  <th scope="col">Paid</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((r) => (
                  <LedgerRow key={r.submissionId} r={r} rate={c.ckbUsdRate} />
                ))}
              </tbody>
            </table>
          )}
          {rows && sorted.length > 0 ? (
            <div className="panel-foot row row-between">
              <span className="xsmall muted">{plural(shown.length, "row")}, newest first. Testers appear by the name the public report uses.</span>
              <Link to={`/r/${c.slug}`} className="panel-link">
                Public report
                <Icon name="arrowRight" size={14} />
              </Link>
            </div>
          ) : null}
        </section>
      </div>
    </div>
  );
}

function RowStatus({ r }: { r: ReportRowDto }) {
  const s = rowState(r);
  const reason = r.reason ? (REJECT_REASONS[r.reason as RejectReason] ?? r.reason) : null;
  if (s === "paid") return <span className="badge badge-paid">Paid</span>;
  if (s === "paying") return <span className="badge badge-sending">Approved, paying</span>;
  if (s === "rejected")
    return (
      <span className="stack stack-1 stack-start">
        <span className="badge badge-rejected">Rejected</span>
        {reason ? <span className="xsmall ink-2">{reason}</span> : null}
      </span>
    );
  return <span className="badge badge-review">{r.status === "appealed" ? "Appealed" : "In review"}</span>;
}

function LedgerRow({ r, rate }: { r: ReportRowDto; rate: number }) {
  const latency = secondsBetween(r.decidedAt, r.paidAt);
  return (
    <tr>
      <td data-label="Step">
        <div className="strong">{r.stepTitle}</div>
        <div className="xsmall muted">Submitted {fmtDateTime(r.submittedAt)}</div>
      </td>
      <td data-label="Tester">
        <span className="mono small nowrap">{r.tester}</span>
      </td>
      <td data-label="Status">
        <RowStatus r={r} />
      </td>
      <td data-label="Amount" className={`right${r.amountShannons && rowState(r) !== "rejected" ? "" : " is-empty"}`}>
        {r.amountShannons && rowState(r) !== "rejected" ? <Money shannons={r.amountShannons} rate={rate} /> : <span className="muted">-</span>}
      </td>
      <td data-label="Payment hash" className={r.paymentHash ? undefined : "is-empty"}>
        {r.paymentHash ? <Hash value={r.paymentHash} label="payment hash" keep={6} /> : <span className="muted">-</span>}
      </td>
      <td data-label="Paid" className={r.paidAt ? undefined : "is-empty"}>
        {r.paidAt ? (
          <>
            <div className="small nowrap">{fmtDateTime(r.paidAt)}</div>
            {latency !== null ? <div className="xsmall muted">{fmtLatency(latency)} after approval</div> : null}
          </>
        ) : (
          <span className="muted">-</span>
        )}
      </td>
    </tr>
  );
}
