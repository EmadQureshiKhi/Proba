import { campaignEvents, isPlayRun, type BuilderCampaignDto, type ReportRowDto } from "@proba/shared";
import { useEffect, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { campaigns as api } from "../../api/endpoints";
import { errorMessage } from "../../api/errors";
import { useStreamEvents } from "../../api/stream";
import { useResource } from "../../api/useResource";
import { useTitle } from "../../app/guards";
import { fmtLatency, fmtRelative, fmtWhen, plural, secondsBetween, toBig } from "../../lib/format";
import { useWallet } from "../../wallet/WalletProvider";
import { Dialog } from "../../ui/Dialog";
import { STEP_ICON } from "../../lib/campaignDraft";
import { Icon } from "../../ui/Icon";
import { Menu } from "../../ui/Menu";
import { Money } from "../../ui/Money";
import { PageHead } from "../../ui/PageHead";
import { Banner, EmptyState, ErrorState, PageLoading } from "../../ui/States";
import { ReminderOffer } from "../../ui/Reminders";
import { useToast } from "../../ui/Toast";
import { holdsOf } from "./CampaignActions";
import { ListingCard, OperatorNotes } from "./Listing";
import { PauseDialog, PausedBanner, ProblemsCard } from "./Running";
import { PlayCard } from "./playParts";
import { BudgetBuckets, BudgetMeter, CampaignMeta, Kpi, SettlingBanner, ShareCard, TrancheList } from "./parts";

export function Dashboard() {
  const { id = "" } = useParams();
  const res = useResource(`campaign:${id}`, () => api.get(id));
  const feed = useResource(`feed:${id}`, () => api.report(id));
  const [flash, setFlash] = useState<string | null>(null);
  useStreamEvents(["submission.created", "submission.decided", "payout.paid", "payout.updated", "tranche.received", "tranche.settled", "tranche.cancelled", "campaign.updated", "campaign.closed", "campaign.problem"], (e) => {
    if (e.campaignId !== id) return;
    void res.reload();
    void feed.reload();
    if (e.type === "payout.paid" && e.payoutId) setFlash(e.payoutId);
  });
  const { state } = res;
  useTitle(state.data?.title ?? "Campaign");
  if (state.status === "loading") {
    return (
      <div className="page">
        <PageLoading />
      </div>
    );
  }
  if (state.status === "error") {
    return (
      <div className="page page-narrow">
        <ErrorState error={state.error} onRetry={() => void res.reload()} />
      </div>
    );
  }
  return <DashboardView c={state.data} rows={feed.state.data?.rows ?? null} feedError={feed.state.status === "error"} flash={flash} onChange={(c) => res.set(c)} reload={res.reload} />;
}

function DashboardView({ c, rows, feedError, flash, onChange, reload }: { c: BuilderCampaignDto; rows: ReportRowDto[] | null; feedError: boolean; flash: string | null; onChange: (c: BuilderCampaignDto) => void; reload: () => Promise<void> }) {
  const [params, setParams] = useSearchParams();
  const { state: wallet } = useWallet();
  const [closing, setClosing] = useState(false);
  // The campaign list's "Close campaign" opens this page with ?close=1.
  const [confirmClose, setConfirmClose] = useState(() => params.get("close") === "1" && c.status === "live");
  const [closeError, setCloseError] = useState<string | null>(null);
  // And its "Pause campaign" with ?pause=1.
  const [pausing, setPausing] = useState(() => params.get("pause") === "1" && c.status === "live");
  const toast = useToast();
  const published = params.get("published") === "1";
  const saved = params.get("saved") === "1";
  const toldSaved = useRef(false);
  useEffect(() => {
    if (!saved || toldSaved.current) return;
    toldSaved.current = true;
    toast("Changes saved. Testers see the new wording now.", "checkCircle");
    setParams(
      (p) => {
        p.delete("saved");
        return p;
      },
      { replace: true },
    );
  }, [saved, toast, setParams]);
  const isLive = c.status === "live";
  const isClosed = c.status === "closed" || c.status === "closing";
  // One whose channel closed is collected on chain, without the wallet.
  const hasHolds = c.tranches.some((t) => t.status === "received" && !t.channelClosed);
  const settling = c.tranches.some((t) => t.status === "settling");
  // Closed means no work is left; the money (settling the last hold, then the refund) can still be on its way.
  const moneyOpen = c.tranches.some((t) => t.status === "requested" || t.status === "received" || t.status === "settling") || toBig(c.budget.refundingShannons) > 0n || toBig(c.budget.availableShannons) > 0n;
  const wrappingUp = c.status === "closing" || (c.status === "closed" && moneyOpen);
  // Only once the wallet is actually away (locked, in another tab, failed, or offline), not while it boots.
  const walletAway = wallet.phase === "locked" || wallet.phase === "other_tab" || wallet.phase === "other_device" || wallet.phase === "error" || (wallet.phase === "ready" && !wallet.online);
  const minStep = c.steps.reduce((m, s) => (toBig(s.payoutShannons) < m ? toBig(s.payoutShannons) : m), toBig(c.steps[0]?.payoutShannons ?? "0"));
  const budgetOut = isLive && toBig(c.budget.availableShannons) < minStep;
  const paidRows = (rows ?? []).filter((r) => r.paidAt).sort((a, b) => Date.parse(b.paidAt!) - Date.parse(a.paidAt!));

  async function close() {
    setClosing(true);
    setCloseError(null);
    try {
      const updated = await api.close(c.id);
      onChange(updated);
      setConfirmClose(false);
      toast("Campaign closed. Unused tranches are being returned.", "checkCircle");
    } catch (err) {
      setCloseError(errorMessage(err));
    } finally {
      setClosing(false);
    }
  }

  // How testers get here comes first until somebody has joined; after that the numbers do.
  const justOpen = published || c.counts.testers === 0;
  const reach = isLive ? (
    <div className="reach-grid">
      <ShareCard c={c} highlight={published} />
      <ListingCard c={c} onChange={onChange} />
    </div>
  ) : null;

  return (
    <div className="page builder">
      <PageHead
        title={c.title}
        actions={
          <>
            <Link to={`/build/${c.id}/review`} className="btn btn-primary">
              <Icon name="inbox" size={18} />
              Review queue
              {c.counts.pendingReview > 0 ? <span className="btn-count">{c.counts.pendingReview}</span> : null}
            </Link>
            {!isClosed && !isLive ? (
              <Link to={`/build/${c.id}/edit`} className="btn">
                <Icon name="edit" size={16} />
                Edit campaign
              </Link>
            ) : null}
            {isLive ? (
              <Menu
                label="More actions"
                className="head-menu"
                items={[
                  { label: "Edit wording", icon: "edit", to: `/build/${c.id}/edit` },
                  ...(c.pause ? [] : [{ label: "Pause campaign", icon: "pause" as const, onSelect: () => setPausing(true) }]),
                  { label: "Close campaign", icon: "x", danger: true, onSelect: () => setConfirmClose(true) },
                ]}
              />
            ) : null}
          </>
        }
      >
        <CampaignMeta c={c} link={false} app />
      </PageHead>

      <div className="stack stack-5">
        <OperatorNotes c={c} />
        {isLive ? <PausedBanner c={c} onChange={onChange} onEditNote={() => setPausing(true)} /> : null}
        <ProblemsCard c={c} onPause={() => setPausing(true)} onResolved={() => void reload()} />
        {settling && !(isClosed && c.counts.pendingReview === 0) ? (
          <SettlingBanner tranches={c.tranches} walletReady={!walletAway} />
        ) : isLive && hasHolds && walletAway ? (
          <Banner tone="warn" icon="lock" title="Open Proba to release the next tranche">
            Your wallet must be online for Proba to settle a held tranche. Payouts pause after one tranche until it is. Keep this tab open while testers work.
          </Banner>
        ) : null}
        {isClosed && c.counts.pendingReview > 0 ? (
          <Banner tone="info" icon="clock" title={`Closed, ${plural(c.counts.pendingReview, "submission")} in review`}>
            No new steps can start. Submissions already in review are still decided, and their timeouts still apply, so one tranche stays locked until they are.
          </Banner>
        ) : c.status === "closing" && c.appealsUntil ? (
          <Banner tone="info" icon="clock" title="Closed, waiting for a possible appeal">
            A tester can appeal your last rejection until {fmtWhen(c.appealsUntil)}, so the money for that step stays locked until then. Everything nobody used comes back to you after that.
          </Banner>
        ) : wrappingUp ? (
          <Banner tone={walletAway ? "warn" : "info"} icon="refresh" title={c.status === "closing" ? "Closing" : "Closed, returning your money"}>
            Every submission is decided. Proba settles what testers earned, then returns the unused part to your wallet.
            {walletAway ? " Your wallet must be online for this, so keep Proba open." : null}
          </Banner>
        ) : isClosed ? (
          <Banner tone="success" title="Closed">
            Every submission is decided. Unused tranches were cancelled and returned to you; the public report is final.
          </Banner>
        ) : null}
        {budgetOut ? (
          <Banner
            tone="warn"
            title="Add a tranche"
            actions={
              <Link to={`/build/${c.id}/fund`} className="btn btn-sm">
                Add a tranche
              </Link>
            }
          >
            Every locked dollar is reserved or paid. Testers see "Campaign full" until you add one.
          </Banner>
        ) : null}

        {isPlayRun(c) && c.status !== "draft" && c.status !== "funding" ? <PlayCard c={c} /> : null}
        {justOpen ? reach : null}
        {isLive ? <ReminderOffer title="Know when a step waits for you">Proba tells you when a tester hands something in, when your app isn't working for them, and when your wallet is needed.</ReminderOffer> : null}

        <section className="kpis" aria-label="Counts">
          <Kpi label="Testers" value={c.counts.testers} sub={`of ${c.testerCap} places${c.counts.idle ? `, ${c.counts.idle} ${isPlayRun(c) ? "to fill again" : "unused"}` : ""}`} />
          <Kpi label="In review" value={c.counts.pendingReview} sub={c.counts.pendingReview ? "Waiting for you" : "All caught up"} tone={c.counts.pendingReview ? "attention" : undefined} />
          <Kpi label="Approved" value={c.counts.approved} />
          <Kpi label="Rejected" value={c.counts.rejected} sub="Reasons are public" />
          <Kpi label="Paid steps" value={c.counts.paid} sub="Each with a receipt" />
        </section>

        <section className="card" aria-labelledby="budget-h">
          <div className="panel-head">
            <h2 id="budget-h" className="panel-label">
              Budget
            </h2>
            <Link to={`/r/${c.slug}`} className="panel-link">
              Public report
            </Link>
          </div>
          <div className="panel-body stack stack-5">
            <BudgetMeter budget={c.budget} rate={c.ckbUsdRate} closed={isClosed} />
            <BudgetBuckets budget={c.budget} rate={c.ckbUsdRate} />
          </div>
        </section>

        {justOpen ? null : reach}

        <div className="overview-grid">
          <section className="card" aria-labelledby="feed-h">
            <div className="panel-head">
              <h2 id="feed-h" className="panel-label">
                Recent payouts
              </h2>
              <span className="row row-3">
                {isLive ? (
                  <span className="row small ink-2 live-note">
                    <span className="live-dot" aria-hidden="true" />
                    Live
                  </span>
                ) : null}
                <Link to={`/build/${c.id}/payouts`} className="panel-link">
                  Payouts ledger
                </Link>
              </span>
            </div>
            {rows === null && !feedError ? (
              <div className="panel-body">
                <div className="skeleton" style={{ height: 160 }} />
              </div>
            ) : feedError ? (
              <div className="panel-body small ink-2">The payout feed did not load. It refreshes with the next payout.</div>
            ) : paidRows.length === 0 ? (
              <EmptyState icon="coins" title="No payouts yet">
                Approved steps are paid here in about a second, each with a receipt.
              </EmptyState>
            ) : (
              <>
                <ul className="feed" aria-live="polite">
                  {paidRows.slice(0, 6).map((r) => (
                    <FeedRow key={r.submissionId} r={r} rate={c.ckbUsdRate} fresh={flash !== null && paidRows[0]?.submissionId === r.submissionId} />
                  ))}
                </ul>
                {paidRows.length > 6 ? (
                  <div className="panel-foot">
                    <Link to={`/build/${c.id}/payouts`} className="panel-link">
                      All {paidRows.length} payouts
                      <Icon name="arrowRight" size={14} />
                    </Link>
                  </div>
                ) : null}
              </>
            )}
          </section>

          <div className="stack stack-5">
            <section className="card" aria-labelledby="tr-h">
              <div className="panel-head">
                <h2 id="tr-h" className="panel-label">
                  Tranches
                </h2>
                <Link to={`/build/${c.id}/fund`} className="panel-link">
                  Manage
                </Link>
              </div>
              <div className="panel-body">{c.tranches.length ? <TrancheList tranches={c.tranches} rate={c.ckbUsdRate} /> : <p className="small ink-2">No tranches yet.</p>}</div>
            </section>
            <section className="card" aria-labelledby="steps-h">
              <div className="panel-head">
                <h2 id="steps-h" className="panel-label">
                  Steps
                </h2>
                {campaignEvents(c.steps).length ? (
                  <Link to={`/build/${c.id}/connect`} className="panel-link">
                    Your app's connection
                  </Link>
                ) : null}
              </div>
              <ul className="step-summary">
                {c.steps.map((s) => (
                  <li key={s.id}>
                    <span className="step-icon" aria-hidden="true">
                      <Icon name={STEP_ICON[s.kind]} size={16} />
                    </span>
                    <span className="grow">
                      {s.title}
                      {s.maxPerTester > 1 ? <span className="muted"> x{s.maxPerTester}</span> : null}
                    </span>
                    <Money shannons={s.payoutShannons} rate={c.ckbUsdRate} />
                  </li>
                ))}
              </ul>
            </section>
          </div>
        </div>
      </div>

      <PauseDialog c={c} open={pausing} onClose={() => setPausing(false)} onChange={onChange} />
      <Dialog
        open={confirmClose}
        onClose={() => setConfirmClose(false)}
        title="Close this campaign?"
        actions={
          <>
            <button type="button" className="btn" onClick={() => setConfirmClose(false)} disabled={closing}>
              Keep it open
            </button>
            <button type="button" className="btn btn-danger-solid" onClick={() => void close()} disabled={closing}>
              {closing ? <span className="spinner" aria-hidden="true" /> : null}
              Close and return unused budget
            </button>
          </>
        }
      >
        <ul className="explain-list ink-2">
          {isPlayRun(c) ? <li>Testers who have not done their 14 days cannot finish them, and Google starts counting from day one for new ones. Apply for production in Play Console before you close.</li> : null}
          <li>No new steps can start. Testers who are mid-step get 2 hours to submit.</li>
          <li>Tranches nobody needed are cancelled. {holdsOf(c).onChain ? "Their channel closed, so that money comes back to your wallet on chain when they run out." : "That money never left your channel and is free again at once."}</li>
          <li>A partly used tranche is settled and the unused part is refunded to your wallet.</li>
          <li>Submissions in review ({c.counts.pendingReview}) are still decided, and their timeouts still apply, so closing never skips a payment.</li>
          {c.appealsUntil ? <li>A step you rejected can still be appealed until {fmtWhen(c.appealsUntil)}, so the campaign finishes closing after that.</li> : null}
        </ul>
        {closeError ? <div className="form-error">{closeError}</div> : null}
      </Dialog>
    </div>
  );
}

function FeedRow({ r, rate, fresh }: { r: ReportRowDto; rate: number; fresh: boolean }) {
  const latency = secondsBetween(r.decidedAt, r.paidAt);
  const ref = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (fresh) ref.current?.classList.add("flash-in");
  }, [fresh]);
  return (
    <li ref={ref} className="feed-row">
      <span className="feed-icon" aria-hidden="true">
        <Icon name="check" size={14} />
      </span>
      <div className="grow feed-main">
        <div className="feed-title">
          <span className="mono">{r.tester}</span> <span className="ink-2">{r.stepTitle}</span>
        </div>
        <div className="xsmall muted">
          {latency !== null ? `Paid ${fmtLatency(latency)} after approval` : "Paid"} · {fmtRelative(r.paidAt)}
        </div>
      </div>
      {r.amountShannons ? <Money shannons={r.amountShannons} rate={rate} className="feed-amount" /> : null}
    </li>
  );
}
