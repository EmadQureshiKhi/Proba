import { PLAY_DAYS, campaignEvents, isPlayRun, type BuilderCampaignDto, type TrancheDto } from "@proba/shared";
import { useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { campaigns as api } from "../../api/endpoints";
import { errorMessage } from "../../api/errors";
import { useStreamEvents } from "../../api/stream";
import { useResource } from "../../api/useResource";
import { useTitle } from "../../app/guards";
import { fmtUsd, plural, toBig, usdOf } from "../../lib/format";
import { useWallet } from "../../wallet/WalletProvider";
import { RULES, UNIT } from "../../lib/network";
import { Banner } from "../../ui/States";
import { HashFull } from "../../ui/Copy";
import { Icon } from "../../ui/Icon";
import { Money } from "../../ui/Money";
import { PageHead } from "../../ui/PageHead";
import { ErrorState, PageLoading } from "../../ui/States";
import { OLD_CHANNEL_CLOSING } from "../../ui/Status";
import { BudgetBuckets, CampaignMeta, SettlingBanner, TrancheList, WalletGate, type TrancheProgress } from "./parts";
import { ChangeBudgetDialog, DeleteCampaign } from "./CampaignActions";
import { PlayBudget, PlayHoldNote, usePlayRun } from "./playParts";

export function Funding() {
  const { id = "" } = useParams();
  const res = useResource(`campaign:${id}`, () => api.get(id));
  useStreamEvents(["tranche.received", "tranche.settled", "tranche.cancelled", "tranche.requested", "campaign.updated"], (e) => {
    if (e.campaignId === id) void res.reload();
  });
  const { state } = res;
  useTitle(state.data ? `Fund ${state.data.title}` : "Fund campaign");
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
  return <FundingView c={state.data} onChange={(c) => res.set(c)} reload={() => void res.reload()} />;
}

function FundingView({ c, onChange, reload }: { c: BuilderCampaignDto; onChange: (c: BuilderCampaignDto) => void; reload: () => void }) {
  const navigate = useNavigate();
  const { controller, state: wallet } = useWallet();
  const [count, setCount] = useState(3);
  const [requesting, setRequesting] = useState(false);
  const [requestError, setRequestError] = useState<string | null>(null);
  const [progress, setProgress] = useState<Record<string, TrancheProgress>>({});
  const [funding, setFunding] = useState(false);
  const [attested, setAttested] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [publishError, setPublishError] = useState<string | null>(null);
  const [attestError, setAttestError] = useState(false);
  const [changing, setChanging] = useState(false);

  const active = c.tranches.filter((t) => t.status !== "cancelled" && t.status !== "expired");
  const requested = c.tranches.filter((t) => t.status === "requested" && t.sendParams);
  const received = c.tranches.filter((t) => t.status === "received" || t.status === "settled");
  const payoutBudget = c.steps.reduce((a, s) => a + toBig(s.payoutShannons) * BigInt(s.maxPerTester), 0n) * BigInt(c.testerCap);
  const lockedTotal = c.tranches.filter((t) => t.status !== "cancelled" && t.status !== "expired" && t.status !== "failed").reduce((a, t) => a + toBig(t.amountShannons), 0n);
  const isLive = c.status === "live";
  const untested = c.untestedEvents ?? [];
  // Published once: a closing or closed campaign has nothing left to publish, only its budget to show.
  const published = isLive || c.status === "closing" || c.status === "closed";

  async function requestTranches(n: number) {
    setRequesting(true);
    setRequestError(null);
    try {
      await api.requestTranches(c.id, n);
      reload();
    } catch (err) {
      setRequestError(errorMessage(err));
    } finally {
      setRequesting(false);
    }
  }

  async function payOne(t: TrancheDto): Promise<boolean> {
    if (!t.sendParams) return false;
    setProgress((p) => ({ ...p, [t.id]: { state: "paying" } }));
    try {
      // A hold invoice never reaches Success while locked, so wait only long enough to see Inflight or Failed.
      const r = await controller.payInvoice(t.sendParams.invoice, { tlcExpiryLimitMs: BigInt(t.sendParams.tlc_expiry_limit), timeoutMs: 6_000 });
      if (r.status === "Failed") {
        // The node says "no path found" when no channel has enough on this wallet's side for the tranche.
        const error = /no path found/i.test(r.failedError ?? "") ? "Your wallet's channel does not hold enough for this tranche." : (r.failedError ?? "The payment failed.");
        setProgress((p) => ({ ...p, [t.id]: { state: "failed", error } }));
        return false;
      }
      // A hold invoice stays Inflight until Proba settles or cancels it ("locked, not sent").
      setProgress((p) => ({ ...p, [t.id]: { state: "sent" } }));
      // Ask the hub to look now so "Locked" shows at once instead of on its next poll.
      await api.checkTranches(c.id).catch(() => null);
      reload();
      return true;
    } catch (err) {
      setProgress((p) => ({ ...p, [t.id]: { state: "failed", error: errorMessage(err) } }));
      return false;
    }
  }

  async function fundAll() {
    setFunding(true);
    // Mainnet rules: try only the tranches that fit in a channel; the rest wait for a top-up.
    const space = [...each];
    for (const t of requested) {
      if (progress[t.id]?.state === "sent") continue;
      if (RULES === "mainnet") {
        const i = space.findIndex((r) => r >= toBig(t.amountShannons));
        if (i < 0) continue;
        space[i]! -= toBig(t.amountShannons);
      }
      await payOne(t);
    }
    setFunding(false);
  }

  async function publish() {
    if (!attested) {
      setAttestError(true);
      document.getElementById("attest")?.focus();
      return;
    }
    setPublishing(true);
    setPublishError(null);
    try {
      const updated = await api.publish(c.id);
      onChange(updated);
      navigate(`/build/${c.id}?published=1`);
    } catch (err) {
      setPublishError(errorMessage(err));
      setPublishing(false);
    }
  }

  const play = usePlayRun(c.id, isPlayRun(c) && isLive).state.data;
  const allSent = requested.length > 0 && requested.every((t) => progress[t.id]?.state === "sent");
  // Mainnet rules: the builder brings their own CKB. What the unlocked tranches need beyond the wallet's channels,
  // and what to send to the wallet address for it: the shortfall plus a new channel's overhead, less what already
  // sits there.
  const unsent = requested.filter((t) => progress[t.id]?.state !== "sent");
  const toLock = unsent.reduce((a, t) => a + toBig(t.amountShannons), 0n);
  // A tranche is one payment, so it must fit inside one channel: pack the unsent tranches into the channels
  // (largest first) and size a new channel for the ones left over.
  const each = wallet.phase === "ready" ? (wallet.channel?.spendableEach ?? (wallet.channel ? [wallet.channel.spendableShannons] : [])) : [];
  const room = [...each];
  let shortfall = 0n;
  for (const amount of unsent.map((t) => toBig(t.amountShannons)).sort((a, b) => (a < b ? 1 : a > b ? -1 : 0))) {
    const i = room.findIndex((r) => r >= amount);
    if (i >= 0) room[i]! -= amount;
    else shortfall += amount;
  }
  if (RULES !== "mainnet") shortfall = 0n;
  // A new channel's 100 CKB reserve, the 62 CKB leftover cell, and 4 CKB of headroom for fees.
  const channelOverhead = 166n * CKB_SHANNONS;
  const sendMore = shortfall > 0n ? shortfall + channelOverhead - (wallet.onChainShannons ?? 0n) : 0n;
  const nextFits = unsent.length === 0 || RULES !== "mainnet" || unsent.some((t) => each.some((r) => r >= toBig(t.amountShannons)));
  const firstDeposit = RULES === "mainnet" ? toLock + channelOverhead : undefined;
  // Only while this page asks for a top-up does new CKB at the wallet address open a further channel.
  const wantsTopUp = shortfall > 0n;
  useEffect(() => {
    controller.wantTopUp?.(wantsTopUp);
    return () => controller.wantTopUp?.(false);
  }, [controller, wantsTopUp]);

  return (
    <div className="page builder">
      <PageHead
        title={published ? "Budget and tranches" : "Lock the budget"}
        actions={
          published ? undefined : (
            <Link to={`/build/${c.id}/edit`} className="btn btn-ghost">
              <Icon name="arrowLeft" size={16} />
              Back to steps
            </Link>
          )
        }
      >
        <p>Your wallet pays each tranche as a hold invoice. The money stays locked in your own channel and is not sent to anyone until testers' steps are approved.</p>
        <CampaignMeta c={c} />
      </PageHead>

      <div className="split split-wide">
        <div className="stack stack-5">
          <SettlingBanner tranches={c.tranches} walletReady={wallet.phase === "ready" && wallet.online} />
          <BudgetBuckets budget={c.budget} rate={c.ckbUsdRate} />

          <section className="card" aria-labelledby="tranches-h">
            <div className="panel-head panel-head-wrap">
              <h2 id="tranches-h" className="panel-label">
                Tranches
              </h2>
              {active.length > 0 ? (
                <div className="row row-3 panel-head-sum">
                  <span className="small ink-2">
                    {active.length} x <Money shannons={toBig(active[0]!.amountShannons)} rate={c.ckbUsdRate} inline className="legend-money" /> = <Money shannons={lockedTotal} rate={c.ckbUsdRate} inline className="legend-money" />
                  </span>
                  {!published ? (
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => setChanging(true)} disabled={funding}>
                      <Icon name="edit" size={16} />
                      Change tranches
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>
            <div className="panel-body stack stack-4">
              {active.length === 0 ? (
                <div className="stack stack-4">
                  <p className="ink-2">
                    Split the payout budget of <strong>{fmtUsd(usdOf(payoutBudget, c.ckbUsdRate))}</strong> into tranches. Proba settles one tranche at a time as payouts need it, so at most one tranche is ever exposed.
                  </p>
                  <PlayHoldNote c={c} />
                  <div className="tranche-picker">
                    <label className="field-label" htmlFor="tranche-count">
                      Number of tranches
                    </label>
                    <div className="row row-3">
                      <input id="tranche-count" className="range" type="range" min={1} max={10} value={count} onChange={(e) => setCount(Number(e.target.value))} aria-describedby="tranche-each" />
                      <span className="num strong tranche-count">{count}</span>
                    </div>
                    <div id="tranche-each" className="small ink-2">
                      {count} x <Money shannons={payoutBudget / BigInt(count)} rate={c.ckbUsdRate} inline />
                    </div>
                  </div>
                  {requestError ? <div className="form-error">{requestError}</div> : null}
                  <div>
                    <button type="button" className="btn btn-primary" onClick={() => void requestTranches(count)} disabled={requesting}>
                      {requesting ? <span className="spinner" aria-hidden="true" /> : <Icon name="receipt" size={18} />}
                      Create {count} hold invoice{count === 1 ? "" : "s"}
                    </button>
                  </div>
                </div>
              ) : (
                <TrancheList tranches={c.tranches} rate={c.ckbUsdRate} progress={progress} onRetry={(t) => void payOne(t)} />
              )}
            </div>
            {requested.length > 0 ? (
              <div className="card-foot stack stack-3">
                <WalletGate action="Funding" depositTarget={firstDeposit}>
                  <div className="row row-between">
                    <p className="small ink-2 grow">
                      {requested.length} tranche
                      {requested.length === 1 ? "" : "s"} to lock, <Money shannons={requested.reduce((a, t) => a + toBig(t.amountShannons), 0n)} rate={c.ckbUsdRate} inline /> in total.
                    </p>
                    <button type="button" className="btn btn-primary" onClick={() => void fundAll()} disabled={funding || allSent || wallet.phase !== "ready" || !nextFits}>
                      {funding ? <span className="spinner" aria-hidden="true" /> : <Icon name="lock" size={18} />}
                      {funding ? "Locking tranches" : "Fund with my wallet"}
                    </button>
                  </div>
                  {funding && wallet.oldChannelClosing ? (
                    <p className="small ink-2" role="status">
                      {OLD_CHANNEL_CLOSING}
                    </p>
                  ) : null}
                  {shortfall > 0n && wallet.phase === "ready" && !funding ? <TopUpCard shortfall={shortfall} sendMore={sendMore} rate={c.ckbUsdRate} /> : null}
                  {!published && (shortfall > 0n || Object.values(progress).some((p) => p.state === "failed")) ? (
                    <p className="small ink-2">
                      Budget too large for your wallet?{" "}
                      <button type="button" className="link-btn" onClick={() => setChanging(true)}>
                        Change the tranches
                      </button>{" "}
                      or <Link to={`/build/${c.id}/edit`}>lower the prices or places</Link>.
                    </p>
                  ) : null}
                </WalletGate>
              </div>
            ) : isLive ? (
              <div className={`card-foot${play ? "" : " row row-between"}`}>
                {play ? (
                  <PlayBudget c={c} run={play} onLock={() => void requestTranches(1)} busy={requesting} />
                ) : (
                  <>
                    <p className="small ink-2 grow">Running low? Add a tranche to keep steps open.</p>
                    <button type="button" className="btn" onClick={() => void requestTranches(1)} disabled={requesting}>
                      <Icon name="plus" size={16} />
                      Add a tranche
                    </button>
                  </>
                )}
              </div>
            ) : null}
          </section>
        </div>

        <aside className="sticky-side stack stack-4">
          {!published ? (
            <section className="card" aria-labelledby="publish-h">
              <div className="panel-head">
                <h2 id="publish-h" className="panel-label">
                  Publish
                </h2>
              </div>
              <div className="panel-body stack stack-4">
                {received.length === 0 ? (
                  <p className="small ink-2">Lock at least one tranche to publish. Testers can only claim steps the locked budget can pay.</p>
                ) : (
                  <p className="small ink-2">
                    {received.length} tranche{received.length === 1 ? "" : "s"} locked. {untested.length ? "One thing is left." : requested.length > 0 ? "You can publish now; the rest lock in the background." : "Ready to publish."}
                  </p>
                )}
                {c.clockSpeed === 1 && c.durationDays ? (
                  <p className="small ink-2">
                    {isPlayRun(c)
                      ? `New testers can join for ${plural(c.durationDays, "day")}, and each one gets ${PLAY_DAYS} days of their own. It ends by itself after the last of them. You can pause it, or close it sooner.`
                      : `It runs for ${plural(c.durationDays, "day")} from now and ends by itself. You can pause it, or close it sooner.`}
                  </p>
                ) : null}
                <label className="check">
                  <input
                    id="attest"
                    type="checkbox"
                    checked={attested}
                    onChange={(e) => {
                      setAttested(e.target.checked);
                      setAttestError(false);
                    }}
                    aria-invalid={attestError || undefined}
                    aria-describedby={attestError ? "attest-err" : undefined}
                  />
                  <span className="small">No step in this campaign rewards a rating, a review, a follow or a public install. If an appeal is not decided in time, it is paid to the tester from this budget.</span>
                </label>
                {attestError ? (
                  <div className="field-error" id="attest-err" role="alert">
                    <Icon name="alertCircle" size={15} />
                    <span>Confirm the policy line to publish.</span>
                  </div>
                ) : null}
                {untested.length ? (
                  <div className="publish-first stack stack-3">
                    <p className="small">
                      <strong>Connect your app first.</strong> Your steps wait for it to confirm <code>{untested.join(", ")}</code>. Send one test for each, so testers are never left waiting.
                    </p>
                    <Link to={`/build/${c.id}/connect`} className="btn btn-block">
                      <Icon name="link" size={16} />
                      Connect your app
                    </Link>
                  </div>
                ) : campaignEvents(c.steps).length ? (
                  <p className="small ink-2">
                    Your app reaches Proba. <Link to={`/build/${c.id}/connect`}>See its messages</Link>
                  </p>
                ) : null}
                {publishError ? <div className="form-error">{publishError}</div> : null}
                <button type="button" className="btn btn-primary btn-lg btn-block" onClick={() => void publish()} disabled={received.length === 0 || untested.length > 0 || publishing}>
                  {publishing ? <span className="spinner" aria-hidden="true" /> : null}
                  Publish campaign
                </button>
              </div>
            </section>
          ) : (
            <Link to={`/build/${c.id}`} className="btn btn-block">
              <Icon name="arrowLeft" size={16} />
              Back to the overview
            </Link>
          )}
          <LockedVersusSpendable c={c} />
          {!published ? <DeleteCampaign c={c} className="btn btn-ghost btn-danger btn-block" /> : null}
          <section className="card card-pad stack stack-3 explain">
            <h2 className="panel-label">Why tranches</h2>
            <ul className="explain-list small ink-2">
              <li>Each tranche is a Fiber hold invoice. Paying it locks the money in your channel; Proba cannot spend it without settling, and settles only once receipts cover it.</li>
              <li>At close, tranches nobody needed are cancelled and the money never leaves you. A partly used tranche is settled and the rest refunded.</li>
              <li>Your browser must be online for a tranche to settle, so keep Proba open while testers work.</li>
              {isPlayRun(c) ? <li>A hold lasts 8 days at most. When one runs out in a Play run, Proba collects what your testers can still earn, and what nobody earned comes back at close.</li> : null}
            </ul>
          </section>
        </aside>
      </div>
      <ChangeBudgetDialog
        c={c}
        open={changing}
        onClose={() => setChanging(false)}
        title="Change the tranches?"
        then={(draft) => {
          setChanging(false);
          setProgress({});
          onChange(draft);
        }}
      />
    </div>
  );
}

/**
 * Locked and spendable are different money: a paid hold invoice is still in the builder's channel but cannot be
 * spent while held. fnn counts held TLCs in its local balance; the wallet's spendable figure already leaves them out.
 */
function LockedVersusSpendable({ c }: { c: BuilderCampaignDto }) {
  const { state } = useWallet();
  const spendable = state.phase === "ready" && state.channel ? state.channel.spendableShannons : null;
  return (
    <section className="card" aria-labelledby="lvs-h">
      <div className="panel-head">
        <h2 id="lvs-h" className="panel-label">
          Locked versus spendable
        </h2>
      </div>
      <div className="panel-body stack stack-4">
        <dl className="money-split">
          <div>
            <dt>
              <span className="swatch" style={{ background: "var(--fill-locked)" }} aria-hidden="true" />
              Locked in tranches
            </dt>
            <dd>
              <Money shannons={c.budget.lockedShannons} rate={c.ckbUsdRate} />
            </dd>
          </div>
          <div>
            <dt>
              <span className="swatch" style={{ background: "var(--ink-3)" }} aria-hidden="true" />
              Spendable in your channel
            </dt>
            <dd>{spendable !== null ? <Money shannons={spendable} rate={c.ckbUsdRate} /> : <span className="small muted">Wallet not ready</span>}</dd>
          </div>
        </dl>
        <p className="small ink-2">Locked money is still in your channel, but you cannot spend it while Proba holds it. It leaves only when a tranche settles to pay testers; a cancelled tranche becomes spendable again.</p>
      </div>
    </section>
  );
}

const CKB_SHANNONS = 100_000_000n;
const ckb = (s: bigint) => Number((s + CKB_SHANNONS - 1n) / CKB_SHANNONS).toLocaleString("en-US");

/**
 * Mainnet rules: the builder's channels hold less than the tranches still to lock. Fiber channels cannot grow,
 * so CKB sent to the wallet's address opens a further channel by itself; this says how much and where.
 */
function TopUpCard({ shortfall, sendMore, rate }: { shortfall: bigint; sendMore: bigint; rate: number }) {
  const { state } = useWallet();
  if (state.toppingUpShannons) {
    return (
      <Banner tone="info" icon="refresh" title="Opening a channel with your new deposit">
        <Money shannons={state.toppingUpShannons} rate={rate} inline /> goes into a second channel to Proba's hub. About two minutes; the remaining tranches lock once it is ready.
      </Banner>
    );
  }
  return (
    <Banner tone="info" icon="wallet" title="Send more CKB to lock every tranche">
      <div className="stack stack-2">
        <span>
          The tranches that do not fit in your wallet's channel need <Money shannons={shortfall} rate={rate} inline /> in a further one. Send at least{" "}
          <strong>
            {ckb(sendMore > 0n ? sendMore : 0n)} {UNIT}
          </strong>{" "}
          to your wallet's address and a further channel opens by itself. You can lock the tranches that fit now and publish.
        </span>
        {state.ckbAddress ? (
          <span className="stack stack-1 small" style={{ minWidth: 0 }}>
            <span className="muted">Your wallet's address</span>
            <HashFull value={state.ckbAddress} label="wallet address" />
          </span>
        ) : null}
      </div>
    </Banner>
  );
}
