import { REJECT_REASONS, TEMPLATES, type RejectReason, type ReportDto, type ReportRowDto } from "@proba/shared";
import { useState } from "react";
import { useParams } from "react-router";
import { campaigns as api, tester } from "../api/endpoints";
import { errorCode } from "../api/errors";
import { useResource } from "../api/useResource";
import { useTitle } from "../app/guards";
import { preimageMatches } from "../lib/evidence";
import { countryFlag, countryName, fmtDateTime, fmtLatency, fmtUsd, plural } from "../lib/format";
import { Hash } from "../ui/Copy";
import { Icon } from "../ui/Icon";
import { Money } from "../ui/Money";
import { Badge } from "../ui/Status";
import { ErrorState, PageLoading } from "../ui/States";
import { CampaignTags } from "./builder/parts";
import { UNIT_CAP } from "../lib/network";
import { PageHead } from "../ui/PageHead";

export function Report() {
  const { slug = "" } = useParams();
  const res = useResource(`report:${slug}`, async () => {
    const c = await tester.campaign(slug);
    return api.report(c.id);
  });
  const { state } = res;
  useTitle(state.data ? `Report: ${state.data.campaign.title}` : "Report");
  if (state.status === "loading") {
    return (
      <div className="page tp-page">
        <PageLoading />
      </div>
    );
  }
  if (state.status === "error") {
    return (
      <div className="page page-narrow tp-page">
        <ErrorState error={state.error} onRetry={() => void res.reload()} title={errorCode(state.error) === "not_found" ? "This report is not available" : "This did not load"} />
      </div>
    );
  }
  return <ReportView r={state.data} />;
}

async function download(url: string, filename: string) {
  const res = await fetch(url);
  if (!res.ok) return;
  const blob = await res.blob();
  const href = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = href;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
}

function ReportView({ r }: { r: ReportDto }) {
  const c = r.campaign;
  const m = r.metrics;
  const rate = c.ckbUsdRate;
  const reasons = Object.entries(m.rejectionsByReason).sort((a, b) => b[1] - a[1]);
  const maxReason = Math.max(1, ...reasons.map(([, n]) => n));
  const countries = Object.entries(m.testersByCountry).sort((a, b) => b[1] - a[1]);
  const testerTotal = countries.reduce((a, [, n]) => a + n, 0);
  const steps = [...new Set(r.rows.map((x) => x.stepTitle))];
  const [filter, setFilter] = useState<string>("all");
  const rows = filter === "all" ? r.rows : r.rows.filter((x) => x.stepTitle === filter);
  const csv = api.reportUrl(c.id, "csv");
  const json = api.reportUrl(c.id, "json");
  const pending = m.submitted - m.approved - m.rejected;

  return (
    <div className="page tp-page report-page">
      <PageHead
        eyebrow="Public step ledger"
        title={c.title}
        actions={
          <>
            <a
              className="btn"
              href={csv}
              download={`proba-${c.slug}.csv`}
              onClick={(e) => {
                e.preventDefault();
                void download(csv, `proba-${c.slug}.csv`);
              }}
            >
              <Icon name="download" size={16} />
              CSV
            </a>
            <a
              className="btn"
              href={json}
              download={`proba-${c.slug}.json`}
              onClick={(e) => {
                e.preventDefault();
                void download(json, `proba-${c.slug}.json`);
              }}
            >
              <Icon name="download" size={16} />
              JSON
            </a>
          </>
        }
      >
        <p>
          Run by {c.builderName} with Proba's {TEMPLATES[c.template].name.toLowerCase().startsWith("play") ? TEMPLATES[c.template].name : TEMPLATES[c.template].name.toLowerCase()}. Every step, every rejection and its reason, and a receipt for every payout.
        </p>
        <div className="row report-tags">
          <Badge tone={c.status === "live" ? "brand" : c.status === "closed" ? "returned" : "neutral"} dot>
            {c.status === "live" ? "Live" : c.status === "closed" ? "Closed" : c.status === "closing" ? "Closing" : "Not published"}
          </Badge>
          <CampaignTags c={c} />
          <span className="xsmall ink-2">Generated {fmtDateTime(r.generatedAt)}</span>
        </div>
      </PageHead>

      <div className="stack stack-6">
        <section className="stats report-stats" aria-label="Metrics">
          <Metric label="Submitted" value={String(m.submitted)} sub={pending > 0 ? `${pending} in review` : undefined} />
          <Metric label="Approved" value={String(m.approved)} sub={`${m.paid} paid`} />
          <Metric label="Rejected" value={String(m.rejected)} sub="Reasons below" />
          <Metric label="Median approval to payout" value={m.medianApprovalToPaySeconds !== null ? fmtLatency(m.medianApprovalToPaySeconds) : "-"} />
          <Metric label="Cost per verified step" value={m.costPerVerifiedStepUsd !== null ? fmtUsd(m.costPerVerifiedStepUsd) : "-"} sub="Including Proba's fee" />
        </section>

        <div className="grid-3 report-panels">
          <section className="card card-pad stack stack-4">
            <h2 className="section-title">Rejections by reason</h2>
            {reasons.length === 0 ? (
              <p className="small ink-2">No rejections.</p>
            ) : (
              <ul className="bar-list">
                {reasons.map(([k, n]) => (
                  <li key={k}>
                    <div className="row row-between small">
                      <span>{REJECT_REASONS[k as RejectReason] ?? k}</span>
                      <span className="num strong">{n}</span>
                    </div>
                    <div className="bar">
                      <span style={{ width: `${(n / maxReason) * 100}%` }} />
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
          <section className="card card-pad stack stack-4">
            <h2 className="section-title">Testers by country</h2>
            {countries.length === 0 ? (
              <p className="small ink-2">No testers yet.</p>
            ) : (
              <ul className="bar-list">
                {countries.map(([cc, n]) => (
                  <li key={cc}>
                    <div className="row row-between small">
                      <span>
                        <span aria-hidden="true">{countryFlag(cc)} </span>
                        {countryName(cc === "??" ? null : cc)}
                      </span>
                      <span className="num strong">{n}</span>
                    </div>
                    <div className="bar country">
                      <span style={{ width: `${(n / Math.max(1, testerTotal)) * 100}%` }} />
                    </div>
                  </li>
                ))}
              </ul>
            )}
            {m.ownBrowserTesters ? <p className="small ink-2">{plural(m.ownBrowserTesters, "tester")} used a browser the builder has signed in from.</p> : null}
          </section>
          <section className="card card-pad stack stack-4">
            <h2 className="section-title">Budget</h2>
            <dl className="report-budget">
              <div>
                <dt>Locked, not sent</dt>
                <dd>
                  <Money shannons={m.trancheSummary.locked} rate={rate} />
                </dd>
              </div>
              <div>
                <dt>Settled to testers</dt>
                <dd>
                  <Money shannons={m.trancheSummary.settled} rate={rate} />
                </dd>
              </div>
              <div>
                <dt>Returned to the builder</dt>
                <dd>
                  <Money shannons={m.trancheSummary.returned} rate={rate} />
                </dd>
              </div>
            </dl>
            <p className="xsmall muted">{UNIT_CAP}, shown in dollars at the campaign's frozen rate.</p>
          </section>
        </div>

        <section className="card" aria-labelledby="ledger-h">
          <div className="card-head ledger-head">
            <h2 id="ledger-h" className="section-title">
              Ledger, {plural(r.rows.length, "step")}
            </h2>
            {steps.length > 1 ? (
              <label className="row small">
                <span className="ink-2">Step</span>
                <select className="select select-sm" value={filter} onChange={(e) => setFilter(e.target.value)}>
                  <option value="all">All steps</option>
                  {steps.map((s) => (
                    <option key={s} value={s}>
                      {s}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
          </div>
          <div className="ledger-table-wrap">
            <table className="table ledger-table">
              <thead>
                <tr>
                  <th scope="col">Step</th>
                  <th scope="col">Tester</th>
                  <th scope="col">Status</th>
                  <th scope="col">Evidence hash</th>
                  <th scope="col">Payment proof</th>
                  <th scope="col" className="right">
                    Paid
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((x) => (
                  <LedgerRow key={x.submissionId} x={x} rate={rate} />
                ))}
              </tbody>
            </table>
          </div>
          <ul className="ledger-cards">
            {rows.map((x) => (
              <LedgerCard key={x.submissionId} x={x} rate={rate} />
            ))}
          </ul>
          <div className="card-foot ledger-foot">
            <span className="small ink-2">Ledger head</span>
            {r.ledgerHead ? (
              <span className="row small">
                <span className="num">#{r.ledgerHead.seq}</span>
                <Hash value={r.ledgerHead.hash} label="ledger head hash" keep={10} />
              </span>
            ) : (
              <span className="small muted">Empty</span>
            )}
          </div>
        </section>

        <section className="card card-pad stack stack-4 verify" aria-labelledby="verify-h">
          <h2 id="verify-h" className="h-card">
            How to verify
          </h2>
          <ol className="verify-steps">
            <li>
              <strong>Download the JSON.</strong> Every row has the tester's evidence hash and, if paid, the payment hash and preimage.
            </li>
            <li>
              <strong>Check each payment.</strong> SHA-256 of the preimage must equal the payment hash. Only the payee's node knew the preimage, so a matching pair proves the tester was paid. Use "Check" on any paid row.
            </li>
            <li>
              <strong>Check what was paid for.</strong> Each payout invoice was issued by the tester's own node with the description <code>proba:v1:base:&lt;campaign&gt;:&lt;claim&gt;:&lt;evidence hash&gt;</code>, binding the payment to that evidence.
            </li>
            <li>
              <strong>Check nothing was removed.</strong> Ledger events are hash-chained; the head hash above changes if any earlier event is edited or dropped.
            </li>
          </ol>
          <p className="small ink-2">Recordings and pictures stay private to the builder and the tester (and Proba's operator when a tester appeals), and are deleted 30 days after close. Only their hashes are public.</p>
        </section>
      </div>
    </div>
  );
}

function Metric({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="stat">
      <div className="stat-label">{label}</div>
      <div className="stat-value">{value}</div>
      {sub ? <div className="stat-sub">{sub}</div> : null}
    </div>
  );
}

function statusBadge(x: ReportRowDto) {
  const badge =
    x.status === "approved" ? (
      <span className={`badge ${x.paidAt ? "badge-paid" : "badge-approved"}`}>{x.paidAt ? "Paid" : "Approved"}</span>
    ) : x.status === "rejected" ? (
      <Badge tone="danger">Rejected</Badge>
    ) : x.status === "appealed" ? (
      <Badge tone="review">Appealed</Badge>
    ) : (
      <Badge tone="review">In review</Badge>
    );
  const note = appealNote(x);
  if (!note) return badge;
  return (
    <span className="stack stack-1 stack-start">
      {badge}
      <span className="xsmall muted">{note}</span>
    </span>
  );
}

/** A rejection that was appealed stays visible in the report, whichever way the appeal went. */
function appealNote(x: ReportRowDto): string | null {
  const why = x.appealedReason ? ` (${REJECT_REASONS[x.appealedReason as RejectReason] ?? x.appealedReason})` : "";
  switch (x.appealOutcome) {
    case "overturned":
      return `Rejected${why}, then approved on appeal`;
    case "expired_for_tester":
      return `Rejected${why}, appeal not decided in time, so paid`;
    case "upheld":
      return "Appeal upheld the rejection";
    default:
      return null;
  }
}

function CheckButton({ x }: { x: ReportRowDto }) {
  const [res, setRes] = useState<"idle" | "ok" | "bad">("idle");
  if (!x.preimage || !x.paymentHash) return null;
  return (
    <button type="button" className={`check-btn ${res}`} onClick={() => void preimageMatches(x.preimage!, x.paymentHash!).then((ok) => setRes(ok ? "ok" : "bad"))} aria-live="polite">
      {res === "ok" ? (
        <>
          <Icon name="check" size={13} /> Matches
        </>
      ) : res === "bad" ? (
        "No match"
      ) : (
        "Check"
      )}
    </button>
  );
}

function LedgerRow({ x, rate }: { x: ReportRowDto; rate: number }) {
  return (
    <tr>
      <td>
        <div className="strong nowrap">{x.stepTitle}</div>
        <div className="xsmall muted nowrap">{fmtDateTime(x.submittedAt)}</div>
      </td>
      <td>
        <div className="mono small nowrap">{x.tester}</div>
        <div className="xsmall muted">{x.countryDeclared ? `${countryFlag(x.countryDeclared)} ${x.countryDeclared}` : "-"}</div>
      </td>
      <td>
        <div className="stack stack-1" style={{ alignItems: "flex-start" }}>
          {statusBadge(x)}
          {x.reason ? <span className="xsmall ink-2">{REJECT_REASONS[x.reason as RejectReason] ?? x.reason}</span> : null}
        </div>
      </td>
      <td>
        <Hash value={x.evidenceSha256} label="evidence hash" keep={5} />
      </td>
      <td>
        {x.paymentHash && x.preimage ? (
          <div className="proof-cell">
            <span className="proof-label">Hash</span>
            <Hash value={x.paymentHash} label="payment hash" keep={6} />
            <span className="proof-label">Preimage</span>
            <span className="row row-nowrap" style={{ gap: 4 }}>
              <Hash value={x.preimage} label="preimage" keep={6} />
              <CheckButton x={x} />
            </span>
          </div>
        ) : (
          <span className="muted">-</span>
        )}
      </td>
      <td className="right">{x.amountShannons ? <Money shannons={x.amountShannons} rate={rate} /> : <span className="muted">-</span>}</td>
    </tr>
  );
}

function LedgerCard({ x, rate }: { x: ReportRowDto; rate: number }) {
  return (
    <li className="ledger-card">
      <div className="row row-between row-nowrap" style={{ alignItems: "flex-start" }}>
        <div style={{ minWidth: 0 }}>
          <div className="strong">{x.stepTitle}</div>
          <div className="xsmall muted">
            <span className="mono">{x.tester}</span>
            {x.countryDeclared ? ` · ${countryFlag(x.countryDeclared)} ${x.countryDeclared}` : ""}
          </div>
        </div>
        {x.amountShannons ? <Money shannons={x.amountShannons} rate={rate} /> : statusBadge(x)}
      </div>
      {x.reason ? (
        <div className="small">
          <Badge tone="danger">Rejected</Badge> <span className="ink-2">{REJECT_REASONS[x.reason as RejectReason] ?? x.reason}</span>
        </div>
      ) : null}
      {appealNote(x) ? <div className="xsmall muted">{appealNote(x)}</div> : null}
      <dl className="ledger-card-hashes">
        <dt>Evidence</dt>
        <dd>
          <Hash value={x.evidenceSha256} label="evidence hash" keep={6} />
        </dd>
        {x.paymentHash ? (
          <>
            <dt>Payment</dt>
            <dd>
              <Hash value={x.paymentHash} label="payment hash" keep={6} />
            </dd>
            <dt>Preimage</dt>
            <dd className="row row-nowrap" style={{ gap: 4 }}>
              <Hash value={x.preimage} label="preimage" keep={6} />
              <CheckButton x={x} />
            </dd>
          </>
        ) : null}
      </dl>
    </li>
  );
}
