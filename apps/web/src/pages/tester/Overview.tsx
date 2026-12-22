import type { PayoutDto, SubmissionDto, TaskFeedDetailDto } from "@proba/shared";
import { Link } from "react-router";
import { me as meApi } from "../../api/endpoints";
import { useStreamEvents } from "../../api/stream";
import { useResource } from "../../api/useResource";
import { useAuth } from "../../auth/AuthProvider";
import { useTitle } from "../../app/guards";
import { STEP_ICON } from "../../lib/campaignDraft";
import { fmtLatency, fmtRelative, secondsBetween, toBig } from "../../lib/format";
import { blendedRate } from "../../lib/rate";
import { chipFor } from "../../wallet/phases";
import { useWallet } from "../../wallet/WalletProvider";
import { Icon } from "../../ui/Icon";
import { Money } from "../../ui/Money";
import { PageHead } from "../../ui/PageHead";
import { EmptyState, ErrorState, Skeleton } from "../../ui/States";
import { rateOf, stepName } from "./Earnings";
import { handsInLate } from "./late";

interface Data {
  tasks: TaskFeedDetailDto;
  payouts: PayoutDto[];
  subs: SubmissionDto[];
}

/** The tester's home: what to do next, what they earned, and their wallet, from the same data as the other pages. */
export function Overview() {
  useTitle("Overview");
  const { me } = useAuth();
  const { state: wallet } = useWallet();
  const res = useResource<Data>("tester-overview", async () => {
    const [tasks, p, s] = await Promise.all([meApi.tasks(), meApi.payouts(), meApi.submissions()]);
    return { tasks, payouts: p.payouts.filter((x) => x.kind !== "refund"), subs: s.submissions };
  });
  useStreamEvents(["payout.paid", "payout.updated", "submission.decided", "campaign.updated", "campaign.closed"], () => void res.reload());
  const { state } = res;
  const first = me?.account.displayName.split(" ")[0] ?? "";

  if (state.status === "error") {
    return (
      <div className="page tp-page">
        <ErrorState error={state.error} onRetry={() => void res.reload()} />
      </div>
    );
  }
  const d = state.data;
  const paid = (d?.payouts.filter((p) => p.status === "paid") ?? []).sort((a, b) => (b.paidAt ?? "").localeCompare(a.paidAt ?? ""));
  const earned = paid.reduce((a, p) => a + toBig(p.amountShannons), 0n);
  const earnedRate = blendedRate(paid.map((p) => ({ shannons: toBig(p.amountShannons), rate: rateOf(p) })));
  const inReview = d?.subs.filter((s) => s.status === "pending_review" || s.status === "appealed").length ?? 0;
  const steps = d?.tasks.campaigns.flatMap((c) => c.steps.map((s) => ({ ...s, campaign: c.campaign }))) ?? [];
  const open = steps.filter((s) => !s.blocked);
  const next = open.find((s) => s.activeClaim) ?? steps.find((s) => handsInLate(s.campaign, s)) ?? open[0] ?? null;
  const subsById = new Map(d?.subs.map((s) => [s.id, s]) ?? []);
  const chip = chipFor(wallet);

  return (
    <div className="page tp-page overview">
      <PageHead title={first ? `Welcome back, ${first}` : "Overview"}>What you can do now, what you have earned, and your wallet.</PageHead>

      <div className="stats overview-kpis">
        <Kpi label="Earned" loading={!d}>
          <Money shannons={earned.toString()} rate={earnedRate} size="lg" />
        </Kpi>
        <Kpi label="Paid steps" loading={!d}>
          <span className="stat-value">{paid.filter((p) => p.kind === "base").length}</span>
        </Kpi>
        <Kpi label="In review" loading={!d}>
          <span className="stat-value">{inReview}</span>
        </Kpi>
        <Kpi label="Open steps" loading={!d}>
          <span className="stat-value">{open.length}</span>
        </Kpi>
      </div>

      <div className="overview-grid">
        <div className="stack stack-5">
          <section className="card" aria-labelledby="next-h">
            <div className="card-head">
              <h2 id="next-h" className="section-title">
                Next step
              </h2>
              <Link to="/tasks" className="small">
                All tasks
              </Link>
            </div>
            <div className="card-body">
              {!d ? (
                <Skeleton h={56} />
              ) : next ? (
                <div className="overview-next">
                  <span className="step-icon lg" aria-hidden="true">
                    <Icon name={STEP_ICON[next.step.kind]} size={20} />
                  </span>
                  <div className="grow">
                    <div className="strong">{next.step.title}</div>
                    <div className="small muted">{next.campaign.title}</div>
                  </div>
                  <Money shannons={next.step.payoutShannons} rate={next.campaign.ckbUsdRate} />
                  <Link to={`/tasks/${next.campaign.id}/${next.step.id}`} className="btn btn-primary">
                    {next.activeClaim ? "Continue" : handsInLate(next.campaign, next) ? "Hand in" : "Start"}
                    <Icon name="arrowRight" size={16} />
                  </Link>
                </div>
              ) : (
                <EmptyState
                  icon="list"
                  title="Nothing open right now"
                  action={
                    <Link to="/campaigns" className="btn btn-primary">
                      <Icon name="search" size={16} />
                      Find campaigns
                    </Link>
                  }
                >
                  Steps appear here when you join a campaign. Finished steps stay in Submissions.
                </EmptyState>
              )}
            </div>
          </section>

          <section className="card" aria-labelledby="recent-h">
            <div className="card-head">
              <h2 id="recent-h" className="section-title">
                Recent payouts
              </h2>
              <Link to="/earnings" className="small">
                All receipts
              </Link>
            </div>
            {!d ? (
              <div className="card-body">
                <Skeleton h={88} />
              </div>
            ) : paid.length ? (
              <ul className="overview-list">
                {paid.slice(0, 4).map((p) => {
                  const s = secondsBetween(p.approvedAt, p.paidAt);
                  return (
                    <li key={p.id}>
                      <Icon name="checkCircle" size={18} className="ok-icon" />
                      <span className="grow">
                        <span className="strong">{stepName(p, subsById)}</span>
                        <span className="small muted">
                          {fmtRelative(p.paidAt)}
                          {s !== null ? ` · paid ${fmtLatency(s)} after approval` : ""}
                        </span>
                      </span>
                      <Money shannons={p.amountShannons} rate={rateOf(p)} />
                    </li>
                  );
                })}
              </ul>
            ) : (
              <div className="card-body">
                <p className="small muted">No payouts yet. Each approved step lands here about a second after approval, with its receipt.</p>
              </div>
            )}
          </section>
        </div>

        <div className="stack stack-5">
          <section className="card" aria-labelledby="wallet-h">
            <div className="card-head">
              <h2 id="wallet-h" className="section-title">
                Wallet
              </h2>
              <span className={`overview-dot ${chip.tone}`}>{chip.long}</span>
            </div>
            <div className="card-body stack stack-3">
              {wallet.channel ? (
                <>
                  <span className="small muted">Can spend</span>
                  <Money shannons={wallet.channel.spendableShannons.toString()} size="lg" />
                </>
              ) : (
                <p className="small muted">Your wallet is a Fiber node in this browser. Its channel opens by itself; payouts land once it is ready.</p>
              )}
              <Link to="/wallet" className="btn btn-sm">
                Open wallet
              </Link>
            </div>
          </section>

          <section className="card" aria-labelledby="campaigns-h">
            <div className="card-head">
              <h2 id="campaigns-h" className="section-title">
                Your campaigns
              </h2>
              <Link to="/campaigns" className="small">
                Find more
              </Link>
            </div>
            {!d ? (
              <div className="card-body">
                <Skeleton h={56} />
              </div>
            ) : d.tasks.campaigns.length ? (
              <ul className="overview-list">
                {d.tasks.campaigns.map(({ campaign, steps }) => {
                  const done = steps.reduce((a, s) => a + s.completed, 0);
                  const total = steps.reduce((a, s) => a + s.completed + s.remaining, 0);
                  return (
                    <li key={campaign.id}>
                      <span className="grow">
                        <Link to={`/c/${campaign.slug}`} className="strong">
                          {campaign.title}
                        </Link>
                        <span className="small muted">
                          {done} of {total} steps done
                        </span>
                      </span>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <div className="card-body">
                <p className="small muted">None yet. Each campaign lists what every step pays before you join.</p>
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}

function Kpi({ label, loading, children }: { label: string; loading: boolean; children: React.ReactNode }) {
  return (
    <div className="stat">
      <div className="stat-label">{label}</div>
      <div className="overview-kpi">{loading ? <Skeleton h={28} w={80} /> : children}</div>
    </div>
  );
}
