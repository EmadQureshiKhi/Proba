import { isPlayRun, type BuilderCampaignDto, type CampaignTesterDto } from "@proba/shared";
import { useState } from "react";
import { Link, useParams } from "react-router";
import { campaigns as api } from "../../api/endpoints";
import { useStreamEvents } from "../../api/stream";
import { useResource } from "../../api/useResource";
import { useTitle } from "../../app/guards";
import { countryFlag, countryName, fmtRelative, plural, toBig } from "../../lib/format";
import { Menu } from "../../ui/Menu";
import { Money } from "../../ui/Money";
import { PageHead } from "../../ui/PageHead";
import { EmptyState, ErrorState, PageLoading, Skeleton } from "../../ui/States";
import { CampaignMeta, Kpi } from "./parts";
import { BlockDialog, BlockedNote, TesterFlags, recordText, useUnblock } from "./testerParts";

export function Testers() {
  const { id = "" } = useParams();
  const camp = useResource(`campaign:${id}`, () => api.get(id));
  const testers = useResource(`testers:${id}`, () => api.testers(id).then((r) => r.testers));
  useStreamEvents(["submission.created", "submission.decided", "payout.paid", "campaign.updated"], (e) => {
    if (e.campaignId !== id) return;
    void camp.reload();
    void testers.reload();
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
  return <TestersView c={camp.state.data} testers={testers.state.data ?? null} error={testers.state.status === "error" ? testers.state.error : null} reload={() => void testers.reload()} />;
}

function TestersView({ c, testers, error, reload }: { c: BuilderCampaignDto; testers: CampaignTesterDto[] | null; error: Error | null; reload: () => void }) {
  const [blocking, setBlocking] = useState<CampaignTesterDto | null>(null);
  const unblock = useUnblock(c.id, reload);
  const lines = testers ?? [];
  const active = lines.filter((t) => t.submitted > 0);
  const paidTotal = lines.reduce((a, t) => a + toBig(t.paidShannons), 0n);
  const idle = lines.filter((t) => t.place === "idle").length;
  /** Among those who hold a place: somebody whose place went on is not expected to. */
  const notYet = lines.filter((t) => t.place !== "released" && !active.includes(t)).length;
  return (
    <div className="page builder">
      <PageHead title="Testers">
        <p>Everyone who joined, how their steps went here and in other campaigns, and what they were paid.</p>
        <CampaignMeta c={c} />
      </PageHead>

      <div className="stack stack-5">
        <section className="kpis kpis-3" aria-label="Totals">
          <Kpi label="Places taken" value={c.counts.testers} sub={`of ${c.testerCap}${idle ? `, ${idle} ${isPlayRun(c) ? "to fill again" : "unused for a day"}` : ""}`} />
          <Kpi label="Handed in a step" value={testers ? active.length : "-"} sub={testers && notYet ? `${notYet} not yet` : undefined} />
          <Kpi label="Paid to testers" value={<Money shannons={paidTotal} rate={c.ckbUsdRate} />} />
        </section>

        <section className="card" aria-labelledby="testers-h">
          <div className="panel-head">
            <h2 id="testers-h" className="panel-label">
              Testers
            </h2>
            {testers ? <span className="xsmall muted">{plural(lines.length, "tester")}, latest activity first</span> : null}
          </div>
          {error && !testers ? (
            <ErrorState error={error} onRetry={reload} title="The testers did not load" />
          ) : testers === null ? (
            <div className="panel-body stack stack-3" role="status" aria-live="polite">
              <span className="visually-hidden">Loading testers</span>
              {[0, 1, 2].map((i) => (
                <Skeleton key={i} h={40} />
              ))}
            </div>
          ) : lines.length === 0 ? (
            <EmptyState icon="users" title="Nobody has joined yet">
              Share the campaign link, and testers appear here as they join.
            </EmptyState>
          ) : (
            <table className="rows-table tester-table">
              <thead>
                <tr>
                  <th scope="col">Tester</th>
                  <th scope="col">All campaigns</th>
                  <th scope="col" className="right">
                    Handed in
                  </th>
                  <th scope="col" className="right">
                    Approved
                  </th>
                  <th scope="col" className="right">
                    Rejected
                  </th>
                  <th scope="col" className="right">
                    Total paid
                  </th>
                  <th scope="col">Last activity</th>
                  <th scope="col">
                    <span className="visually-hidden">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {lines.map((t) => (
                  <tr key={t.testerId} className={t.place === "released" ? "is-released" : undefined}>
                    <td data-label="Tester">
                      <div className="strong">{t.displayName}</div>
                      <div className="xsmall muted">
                        <span className="mono nowrap">{t.tester}</span>
                        {t.country ? (
                          <span title="Declared by the tester">
                            {" · "}
                            <span aria-hidden="true">{countryFlag(t.country)} </span>
                            {countryName(t.country)}
                          </span>
                        ) : null}
                      </div>
                      {t.blocked ? <BlockedNote blocked={t.blocked} /> : null}
                      {t.place === "released" ? <div className="xsmall muted">Their place went to somebody else</div> : t.place === "idle" ? <div className="xsmall muted">{t.blocked ? "Their place is free for the next tester" : isPlayRun(c) ? "Nothing for days: their place is free for the next tester" : "Nothing for a day: their place is free for the next tester"}</div> : null}
                      <TesterFlags flags={t.flags} />
                    </td>
                    <td data-label="All campaigns" className="small">
                      {recordText(t.record)}
                    </td>
                    <td data-label="Handed in" className="right num">
                      {t.submitted}
                      {t.inReview > 0 ? (
                        <div className="xsmall">
                          <Link to={`/build/${c.id}/review`}>{t.inReview} in review</Link>
                        </div>
                      ) : null}
                    </td>
                    <td data-label="Approved" className="right num">
                      {t.approved}
                    </td>
                    <td data-label="Rejected" className="right num">
                      {t.rejected}
                    </td>
                    <td data-label="Total paid" className="right">
                      {toBig(t.paidShannons) > 0n ? <Money shannons={t.paidShannons} rate={c.ckbUsdRate} /> : <span className="muted">-</span>}
                    </td>
                    <td data-label="Last activity" className="nowrap small">
                      {fmtRelative(t.lastAt)}
                    </td>
                    <td className="tester-actions">
                      <Menu
                        label={`Actions for ${t.displayName}`}
                        items={
                          t.blocked
                            ? [
                                { label: "Unblock", icon: "check", onSelect: () => void unblock(t) },
                                { label: "Change your note", icon: "edit", onSelect: () => setBlocking(t) },
                              ]
                            : [{ label: "Block tester", icon: "x", danger: true, onSelect: () => setBlocking(t) }]
                        }
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {testers && lines.length > 0 ? (
            <div className="panel-foot xsmall muted">
              Reports name testers by their pseudonym only. Countries are what testers declared. A shared browser or network can be a family or an office, so look at the work before you decide.
            </div>
          ) : null}
        </section>
      </div>
      {blocking ? <BlockDialog key={blocking.testerId} campaignId={c.id} t={blocking} onClose={() => setBlocking(null)} onDone={reload} /> : null}
    </div>
  );
}
