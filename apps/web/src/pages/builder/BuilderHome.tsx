import { TEMPLATES, type BuilderCampaignDto } from "@proba/shared";
import { Link } from "react-router";
import { campaigns as api } from "../../api/endpoints";
import { useStreamEvents } from "../../api/stream";
import { useResource } from "../../api/useResource";
import { useTitle } from "../../app/guards";
import { fmtRelative, plural } from "../../lib/format";
import { Icon } from "../../ui/Icon";
import { Money } from "../../ui/Money";
import { PageHead } from "../../ui/PageHead";
import { CampaignStatus, MockTag } from "../../ui/Status";
import { EmptyState, ErrorState, Skeleton } from "../../ui/States";

export function campaignHref(c: BuilderCampaignDto): string {
  if (c.status === "draft") return `/build/${c.id}/edit`;
  if (c.status === "funding") return `/build/${c.id}/fund`;
  return `/build/${c.id}`;
}

export function BuilderHome() {
  useTitle("Campaigns");
  const res = useResource("mine", () => api.mine().then((r) => r.campaigns));
  useStreamEvents(["campaign.updated", "campaign.closed", "submission.created", "submission.decided", "payout.paid", "tranche.received"], () => void res.reload());
  const { state } = res;
  return (
    <div className="page builder">
      <PageHead
        title="Campaigns"
        actions={
          <Link to="/build/new" className="btn btn-primary">
            <Icon name="plus" size={18} />
            New campaign
          </Link>
        }
      >
        <p>Each campaign pays testers per verified step from a budget locked in your own channel.</p>
      </PageHead>
      {state.status === "loading" ? (
        <div className="card campaign-table" role="status" aria-live="polite">
          <span className="visually-hidden">Loading your campaigns</span>
          {[0, 1, 2].map((i) => (
            <div key={i} className="campaign-skeleton" aria-hidden="true">
              <Skeleton w="38%" h={18} />
              <Skeleton w="22%" h={14} />
            </div>
          ))}
        </div>
      ) : state.status === "error" ? (
        <div className="card">
          <ErrorState error={state.error} onRetry={() => void res.reload()} />
        </div>
      ) : state.data.length === 0 ? (
        <div className="card">
          <EmptyState
            icon="layers"
            title="No campaigns yet"
            action={
              <Link to="/build/new" className="btn btn-primary">
                Start a campaign
              </Link>
            }
          >
            Pick a template, point it at your app and lock the budget. Testers can start in minutes.
          </EmptyState>
        </div>
      ) : (
        <>
          <section className="card campaign-table" aria-label="Your campaigns">
            <div className="campaign-cols" aria-hidden="true">
              <span>Campaign</span>
              <span>Testers</span>
              <span>In review</span>
              <span>Paid steps</span>
              <span>Locked budget</span>
              <span />
            </div>
            <ul className="campaign-list">
              {state.data.map((c) => (
                <CampaignRow key={c.id} c={c} />
              ))}
            </ul>
          </section>
          <p className="list-foot">{plural(state.data.length, "campaign")}. Open one to review steps, see payouts and manage its budget.</p>
        </>
      )}
    </div>
  );
}

function CampaignRow({ c }: { c: BuilderCampaignDto }) {
  const t = TEMPLATES[c.template];
  const funded = BigInt(c.budget.lockedShannons) + BigInt(c.budget.settledShannons);
  const action = c.status === "draft" ? "Finish setup" : c.status === "funding" ? "Fund" : c.counts.pendingReview > 0 ? `Review ${c.counts.pendingReview}` : "Open";
  const when = c.status === "draft" ? `Created ${fmtRelative(c.createdAt)}` : c.closedAt ? `Closed ${fmtRelative(c.closedAt)}` : c.publishedAt ? `Live since ${fmtRelative(c.publishedAt)}` : `Created ${fmtRelative(c.createdAt)}`;
  return (
    <li className="campaign-row">
      <div className="campaign-row-main">
        <Link to={campaignHref(c)} className="campaign-row-title row-link">
          {c.title}
        </Link>
        <div className="campaign-row-sub">
          <CampaignStatus status={c.status} />
          <span>{t.name}</span>
          <span aria-hidden="true">·</span>
          <span>{when}</span>
          {c.demo ? <MockTag kind="demoClock" clockSpeed={c.clockSpeed} /> : null}
        </div>
      </div>
      <dl className="campaign-row-stats">
        <div>
          <dt>Testers</dt>
          <dd className="num">
            {c.counts.testers}
            <span className="muted"> / {c.testerCap}</span>
          </dd>
        </div>
        <div>
          <dt>In review</dt>
          <dd className={`num${c.counts.pendingReview > 0 ? " attention" : ""}`}>{c.counts.pendingReview}</dd>
        </div>
        <div>
          <dt>Paid steps</dt>
          <dd className="num">{c.counts.paid}</dd>
        </div>
        <div>
          <dt>Locked budget</dt>
          <dd>{funded > 0n ? <Money shannons={c.budget.lockedShannons} rate={c.ckbUsdRate} /> : <span className="muted">Not funded</span>}</dd>
        </div>
      </dl>
      <span className="campaign-row-cta" aria-hidden="true">
        {action}
        <Icon name="chevronRight" size={16} />
      </span>
    </li>
  );
}
