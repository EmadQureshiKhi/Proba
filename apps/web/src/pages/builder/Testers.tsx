import type { BuilderCampaignDto, ReportRowDto } from "@proba/shared";
import { useParams } from "react-router";
import { campaigns as api } from "../../api/endpoints";
import { useStreamEvents } from "../../api/stream";
import { useResource } from "../../api/useResource";
import { useTitle } from "../../app/guards";
import { countryFlag, countryName, fmtRelative, plural, toBig } from "../../lib/format";
import { Money } from "../../ui/Money";
import { PageHead } from "../../ui/PageHead";
import { EmptyState, ErrorState, PageLoading, Skeleton } from "../../ui/States";
import { CampaignMeta, Kpi } from "./parts";

/** One tester's steps in this campaign, from the report rows. */
type TesterLine = { name: string; country: string | null; submitted: number; approved: number; paid: number; paidShannons: bigint; inReview: number; lastAt: number };

function byTester(rows: ReportRowDto[]): TesterLine[] {
  const map = new Map<string, TesterLine>();
  for (const r of rows) {
    const t = map.get(r.tester) ?? { name: r.tester, country: r.countryDeclared, submitted: 0, approved: 0, paid: 0, paidShannons: 0n, inReview: 0, lastAt: 0 };
    t.submitted += 1;
    if (r.status === "approved") t.approved += 1;
    if (r.status === "pending_review" || r.status === "appealed") t.inReview += 1;
    if (r.paidAt) {
      t.paid += 1;
      t.paidShannons += toBig(r.amountShannons);
    }
    t.country ??= r.countryDeclared;
    t.lastAt = Math.max(t.lastAt, ...[r.submittedAt, r.decidedAt, r.paidAt].filter((x): x is string => Boolean(x)).map((x) => Date.parse(x)));
    map.set(r.tester, t);
  }
  return [...map.values()].sort((a, b) => b.lastAt - a.lastAt);
}

export function Testers() {
  const { id = "" } = useParams();
  const camp = useResource(`campaign:${id}`, () => api.get(id));
  const report = useResource(`report:${id}`, () => api.report(id));
  useStreamEvents(["submission.created", "submission.decided", "payout.paid", "campaign.updated"], (e) => {
    if (e.campaignId !== id) return;
    void camp.reload();
    void report.reload();
  });
  useTitle(camp.state.data ? `Testers: ${camp.state.data.title}` : "Testers");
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
  return <TestersView c={camp.state.data} rows={report.state.data?.rows ?? null} error={report.state.status === "error" ? report.state.error : null} onRetry={() => void report.reload()} />;
}

function TestersView({ c, rows, error, onRetry }: { c: BuilderCampaignDto; rows: ReportRowDto[] | null; error: Error | null; onRetry: () => void }) {
  const lines = rows ? byTester(rows) : [];
  const paidTotal = lines.reduce((a, t) => a + t.paidShannons, 0n);
  return (
    <div className="page builder">
      <PageHead title="Testers">
        <p>Everyone who has submitted a step, by the name the public report uses, with what they were paid for steps.</p>
        <CampaignMeta c={c} />
      </PageHead>

      <div className="stack stack-5">
        <section className="kpis kpis-3" aria-label="Totals">
          <Kpi label="Joined" value={c.counts.testers} sub={`of ${c.testerCap} places`} />
          <Kpi label="Submitted a step" value={rows ? lines.length : "-"} sub={rows && c.counts.testers > lines.length ? `${c.counts.testers - lines.length} not yet submitted` : undefined} />
          <Kpi label="Paid for steps" value={<Money shannons={paidTotal} rate={c.ckbUsdRate} />} />
        </section>

        <section className="card" aria-labelledby="testers-h">
          <div className="panel-head">
            <h2 id="testers-h" className="panel-label">
              Testers
            </h2>
            {rows ? <span className="xsmall muted">{plural(lines.length, "tester")}, latest activity first</span> : null}
          </div>
          {error ? (
            <ErrorState error={error} onRetry={onRetry} title="The testers did not load" />
          ) : rows === null ? (
            <div className="panel-body stack stack-3" role="status" aria-live="polite">
              <span className="visually-hidden">Loading testers</span>
              {[0, 1, 2].map((i) => (
                <Skeleton key={i} h={40} />
              ))}
            </div>
          ) : lines.length === 0 ? (
            <EmptyState icon="users" title="No tester has submitted a step yet">
              {c.counts.testers > 0 ? `${plural(c.counts.testers, "tester")} joined. They appear here with their first submitted step.` : "Testers appear here with their first submitted step."}
            </EmptyState>
          ) : (
            <table className="rows-table tester-table">
              <thead>
                <tr>
                  <th scope="col">Tester</th>
                  <th scope="col">Country</th>
                  <th scope="col" className="right">
                    Submitted
                  </th>
                  <th scope="col" className="right">
                    Approved
                  </th>
                  <th scope="col" className="right">
                    Paid
                  </th>
                  <th scope="col" className="right">
                    Total paid
                  </th>
                  <th scope="col">Last activity</th>
                </tr>
              </thead>
              <tbody>
                {lines.map((t) => (
                  <tr key={t.name}>
                    <td data-label="Tester">
                      <span className="mono small strong nowrap">{t.name}</span>
                      {t.inReview > 0 ? <div className="xsmall muted">{t.inReview} in review</div> : null}
                    </td>
                    <td data-label="Country">
                      {t.country ? (
                        <span title="Declared by the tester">
                          <span aria-hidden="true">{countryFlag(t.country)} </span>
                          {countryName(t.country)}
                        </span>
                      ) : (
                        <span className="muted">Not given</span>
                      )}
                    </td>
                    <td data-label="Submitted" className="right num">
                      {t.submitted}
                    </td>
                    <td data-label="Approved" className="right num">
                      {t.approved}
                    </td>
                    <td data-label="Paid" className="right num">
                      {t.paid}
                    </td>
                    <td data-label="Total paid" className="right">
                      {t.paidShannons > 0n ? <Money shannons={t.paidShannons} rate={c.ckbUsdRate} /> : <span className="muted">-</span>}
                    </td>
                    <td data-label="Last activity" className="nowrap small">
                      {fmtRelative(new Date(t.lastAt).toISOString())}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {rows && lines.length > 0 ? (
            <div className="panel-foot xsmall muted">
              Country is what each tester declared at sign-up.
              {c.template === "play_pass" ? " Totals count steps only; the day-14 bonus is not included." : ""}
            </div>
          ) : null}
        </section>
      </div>
    </div>
  );
}
