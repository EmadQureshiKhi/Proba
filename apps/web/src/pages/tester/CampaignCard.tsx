import { PLAY_DAYS, TEMPLATES, isPlayRun, tooFewApproved, usdToShannons, type PublicCampaignDto } from "@proba/shared";
import { stepFacts, stepSummary } from "../../lib/step-facts";
import { useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { tester } from "../../api/endpoints";
import { errorCode, errorMessage } from "../../api/errors";
import { useResource } from "../../api/useResource";
import { useAuth } from "../../auth/AuthProvider";
import { useTitle } from "../../app/guards";
import { STEP_ICON } from "../../lib/campaignDraft";
import { fmtUsd, fmtWhen, plural, toBig } from "../../lib/format";
import { lostText } from "./PlaceNote";
import { Icon } from "../../ui/Icon";
import { Money } from "../../ui/Money";
import { Badge } from "../../ui/Status";
import { Banner, ErrorState, Skeleton } from "../../ui/States";
import { TagChip } from "../../ui/Tags";
import { CampaignTags } from "../builder/parts";
import { StoppedNote } from "./AppProblem";
import { ReportCampaign } from "./ReportCampaign";
import { UNIT_CAP } from "../../lib/network";
import { PageHead } from "../../ui/PageHead";

export function CampaignCard() {
  const { slug = "" } = useParams();
  const res = useResource(`c:${slug}`, () => tester.campaign(slug));
  const { state } = res;
  useTitle(state.data?.title ?? "Campaign");
  if (state.status === "loading") return <CardSkeleton />;
  if (state.status === "error") {
    return (
      <div className="page page-narrow tp-page">
        <ErrorState error={state.error} onRetry={() => void res.reload()} title={errorCode(state.error) === "not_found" ? "This campaign is not available" : "This did not load"} />
      </div>
    );
  }
  return <CardView c={state.data} onEnrolled={() => void res.reload()} />;
}

function CardSkeleton() {
  return (
    <div className="page tp-page" aria-busy="true">
      <div className="stack stack-4">
        <Skeleton w={160} h={12} />
        <Skeleton w="60%" h={36} />
        <Skeleton w="100%" h={140} r={14} />
        <Skeleton w="100%" h={260} r={14} />
      </div>
    </div>
  );
}

function CardView({ c, onEnrolled }: { c: PublicCampaignDto; onEnrolled: () => void }) {
  const { status, me } = useAuth();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [full, setFull] = useState(c.slotsLeft <= 0);
  const autoJoin = useRef(false);
  const play = isPlayRun(c);
  const bonusUsd = TEMPLATES[c.template].completionBonusUsd ?? 0;
  const total = c.steps.reduce((a, s) => a + toBig(s.payoutShannons) * BigInt(s.maxPerTester), 0n) + usdToShannons(bonusUsd, c.ckbUsdRate);
  const isTester = me?.account.role === "tester";
  // Between its last minute and the job that closes it, a campaign takes nobody new either.
  const over = c.status === "live" && Boolean(c.closesAt) && Date.parse(c.closesAt!) <= Date.now();
  const live = c.status === "live" && !over;
  const place = isTester ? (c.place?.state ?? null) : null;
  const tooFew = isTester && !place && !c.enrolled ? tooFewApproved(c.minApproved ?? 0, c.viewerApproved ?? 0) : null;
  const slotsPct = Math.round(((c.testerCap - Math.max(0, c.slotsLeft)) / Math.max(1, c.testerCap)) * 100);

  async function join() {
    setBusy(true);
    setError(null);
    try {
      await tester.enroll(c.id);
      onEnrolled();
      navigate(`/c/${c.slug}/welcome`);
    } catch (err) {
      const code = errorCode(err);
      if (code === "campaign_full") setFull(true);
      // Paused, ended or closed to this tester since the page was opened.
      if (code === "paused" || code === "not_live" || code === "blocked" || code === "too_few_approved") onEnrolled();
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  // Coming back from sign-up with ?join=1: enrol without a second click.
  useEffect(() => {
    if (params.get("join") !== "1" || autoJoin.current || status !== "signed_in" || !isTester) return;
    autoJoin.current = true;
    const next = new URLSearchParams(params);
    next.delete("join");
    setParams(next, { replace: true });
    if (c.enrolled) navigate(`/c/${c.slug}/welcome`, { replace: true });
    else if (live && !full && !c.pause && !tooFew && place !== "blocked" && !c.place?.final) void join();
  }, [params, status, isTester]);

  let cta: React.ReactNode;
  if (c.enrolled && isTester) {
    cta = (
      <Link to="/tasks" className="btn btn-primary btn-lg btn-block">
        Go to your tasks
        <Icon name="arrowRight" size={18} />
      </Link>
    );
  } else if (!live) {
    cta = (
      <button type="button" className="btn btn-lg btn-block" disabled>
        {over || c.status === "closed" || c.status === "closing" ? "This campaign has closed" : "Not open yet"}
      </button>
    );
  } else if (place === "blocked") {
    cta = (
      <button type="button" className="btn btn-lg btn-block" disabled>
        Closed to you
      </button>
    );
  } else if (c.place?.final) {
    cta = (
      <Link to="/campaigns" className="btn btn-lg btn-block">
        Find another campaign
      </Link>
    );
  } else if (full) {
    cta = (
      <div className="stack stack-2">
        <button type="button" className="btn btn-lg btn-block" disabled>
          Campaign full
        </button>
        <p className="small ink-2 center-text">Every place is taken. A place nobody uses opens again, so look back later.</p>
      </div>
    );
  } else if (c.pause) {
    cta = (
      <button type="button" className="btn btn-lg btn-block" disabled>
        Paused, nobody can join right now
      </button>
    );
  } else if (tooFew) {
    cta = (
      <div className="stack stack-2">
        <button type="button" className="btn btn-lg btn-block" disabled>
          Needs {plural(c.minApproved!, "approved step")}
        </button>
        <p className="small ink-2 center-text">
          {tooFew} <Link to="/campaigns?for=me">See the ones you can join</Link>.
        </p>
      </div>
    );
  } else if (status === "signed_in" && !isTester) {
    cta = (
      <Banner tone="info" title={`You are signed in as a ${me?.account.role}`}>
        Testers join with their own account. Use a second browser profile to try the tester side.
      </Banner>
    );
  } else if (status === "signed_in") {
    cta = (
      <button type="button" className="btn btn-primary btn-lg btn-block" onClick={() => void join()} disabled={busy}>
        {busy ? <span className="spinner" aria-hidden="true" /> : null}
        {place === "released" ? "Take a place again" : play ? "Join the test" : "Join and start step 1"}
      </button>
    );
  } else {
    const next = encodeURIComponent(`/c/${c.slug}?join=1`);
    cta = (
      <Link to={`/signup?role=tester&next=${next}`} className="btn btn-primary btn-lg btn-block">
        Join with a passkey
        <Icon name="arrowRight" size={18} />
      </Link>
    );
  }

  const taken = c.testerCap - Math.max(0, c.slotsLeft);
  return (
    <div className="page tp-page campaign-page">
      <PageHead eyebrow={`${c.builderName} is paying testers`} title={c.title}>
        <span className="row campaign-tags">
          {live && full ? (
            <Badge tone="locked" dot>
              Full
            </Badge>
          ) : c.pause ? (
            <Badge tone="review" dot>
              Paused
            </Badge>
          ) : live ? (
            <span className="badge badge-paid badge-dot">Open</span>
          ) : (
            <Badge tone="neutral">{over || c.status === "closed" || c.status === "closing" ? "Closed" : "Not open"}</Badge>
          )}
          <CampaignTags c={c} />
          {c.tags?.map((t) => (
            <TagChip key={t.slug} tag={t} />
          ))}
        </span>
      </PageHead>

      {c.stopped ? (
        <div className="campaign-paused">
          <StoppedNote c={c} />
        </div>
      ) : null}

      {c.pause ? (
        <div className="campaign-paused">
          <Banner tone="info" icon="pause" title={`${c.builderName} paused this campaign`}>
            {c.pause.note ? `"${c.pause.note}" ` : ""}
            {c.enrolled ? "Steps you started keep their time, and you can hand them in." : "Come back a little later: nobody can join until it goes on."}
          </Banner>
        </div>
      ) : null}

      {place === "blocked" ? (
        <div className="campaign-paused">
          <Banner tone="info" icon="users" title={`${c.builderName} takes no new steps from you`}>
            {c.enrolled ? "What you handed in is still decided and paid, and steps in progress can be finished." : "Other campaigns are open to you."}
          </Banner>
        </div>
      ) : place === "released" && live ? (
        <div className="campaign-paused">
          <Banner tone="info" icon="users" title="Your place went to somebody else">
            {lostText({ final: c.place?.final })} {c.place?.final ? null : full ? "When a place is free again, you can take it here." : "There is a place free now."}
          </Banner>
        </div>
      ) : null}

      <div className="campaign-layout">
        <section className="card earn-card campaign-summary" aria-label="What you can earn">
          <div className="stack stack-1">
            <span className="section-title">Earn up to</span>
            <Money shannons={total} rate={c.ckbUsdRate} size="xl" className="tp-figure" />
          </div>
          <p className="tp-state paid earn-speed">
            <Icon name="zap" size={15} />
            Paid per approved step, in about a second
          </p>
          <div className="stack stack-2">
            <div className="row row-between small">
              <span className="strong">{full ? "Campaign full" : `${c.slotsLeft} of ${c.testerCap} places left`}</span>
              <span className="ink-2 num">{taken} taken</span>
            </div>
            <div className="progress" aria-hidden="true">
              <span style={{ width: `${slotsPct}%` }} />
            </div>
            {live && c.closesAt && !c.pause ? <span className="small ink-2">{play ? "Join until" : "Open until"} {fmtWhen(c.closesAt)}</span> : null}
          </div>
        </section>

        <section aria-labelledby="what-h" className="stack stack-3 campaign-steps">
          <h2 id="what-h" className="section-title">
            What you do
          </h2>
          <ol className="card tp-list cstep-list">
            {c.steps.map((s, i) => {
              return (
                <li key={s.id} className="cstep">
                  <div className="cstep-head">
                    <span className="task-icon" aria-hidden="true">
                      <Icon name={STEP_ICON[s.kind]} size={18} />
                    </span>
                    <div className="grow stack stack-1" style={{ minWidth: 0 }}>
                      <h3 className="cstep-name">
                        <span className="cstep-num num">{i + 1}.</span> {s.title}
                      </h3>
                      {s.maxPerTester > 1 ? (
                        <span className="xsmall ink-2">
                          Up to {s.maxPerTester} times{s.kind === "daily_open" || s.daily ? ", once a day" : ""}
                        </span>
                      ) : null}
                    </div>
                    <Money shannons={s.payoutShannons} rate={c.ckbUsdRate} className="tp-amount" />
                  </div>
                  <div className="cstep-body stack stack-3">
                    <p className="small-body ink-2 pre-wrap">{s.instructions}</p>
                    {s.doneRule ? (
                      <p className="small">
                        <span className="strong">Counts as done when: </span>
                        <span className="ink-2">{s.doneRule}</span>
                      </p>
                    ) : null}
                    {s.kind === "daily_open" ? (
                      <div>
                        <span className="mock-tag">
                          <Icon name="flask" size={13} />
                          Play check in demo mode
                        </span>
                      </div>
                    ) : null}
                    <dl className="tp-facts cstep-facts">
                      {stepFacts(s, c.clockSpeed).map((f) => (
                        <div key={f.label}>
                          <dt>{f.label}</dt>
                          <dd>{f.value}</dd>
                        </div>
                      ))}
                    </dl>
                    <details className="rule-details">
                      <summary>How it is checked</summary>
                      <p className="small ink-2">{stepSummary(s)}</p>
                    </details>
                  </div>
                </li>
              );
            })}
          </ol>
        </section>

        <section className="card card-pad stack stack-3 campaign-needs" aria-labelledby="needs-h">
          <h2 id="needs-h" className="section-title">
            You need
          </h2>
          <ul className="needs-list small">
            <li>
              <Icon name={play ? "phone" : "monitor"} size={16} /> {play ? "An Android phone with a Google account. The builder sees that address, to add you to the test." : youNeed(c.steps)}
            </li>
            <li>
              <Icon name="fingerprint" size={16} /> A passkey on this device. It also unlocks the wallet Proba sets up for you.
            </li>
            {c.minApproved ? (
              <li>
                <Icon name="award" size={16} /> At least {plural(c.minApproved, "approved step")} on Proba, from any campaign.
              </li>
            ) : null}
            <li>
              <Icon name="clock" size={16} /> {play ? `A few minutes a day for ${PLAY_DAYS} days in a row. After three days without a hand-in, your place can go to somebody else.` : "A first step within a day of joining. After a day without one, your place can go to somebody else."}
            </li>
            {play ? (
              <li>
                <Icon name="award" size={16} /> {fmtUsd(bonusUsd)} more after your {PLAY_DAYS}th day, when you came every day.
              </li>
            ) : null}
            <li>
              <Icon name="shield" size={16} /> Nothing here asks for a rating, a review, a follow or a public install.
            </li>
          </ul>
        </section>

        {/* Pin the call to action on phones only when there is something to do. */}
        <div className={`campaign-cta${live && !full && !c.pause && !tooFew && place !== "blocked" && !c.place?.final && !(status === "signed_in" && !isTester) ? " sticky-cta" : ""}`}>
          {error ? <div className="form-error">{error}</div> : null}
          {cta}
        </div>
        <div className="campaign-note">
          <p className="xsmall ink-2">{UNIT_CAP}, shown in dollars at a frozen rate. Payouts go to a wallet in your browser that only you control.</p>
          {(c.status === "live" || c.status === "closing") && !c.stopped ? <ReportCampaign slug={c.slug} /> : null}
        </div>
      </div>
    </div>
  );
}

/** What to have at hand, from what the steps ask for. */
function youNeed(steps: PublicCampaignDto["steps"]): string {
  const recorded = steps.some((s) => s.minDurationS != null || s.proofs?.some((p) => p.type === "recording"));
  const only = new Set(steps.map((s) => s.device ?? "any"));
  if (only.size === 1 && only.has("phone")) return recorded ? "A phone that can record its own screen." : "A phone: every step is done on one.";
  if (only.size === 1 && only.has("desktop")) return recorded ? "A computer with Chrome, to record your screen." : "A computer: every step is done on one.";
  return recorded ? "Desktop Chrome to record your screen, or a phone that can record its own screen." : "A computer or a phone with a current browser.";
}
