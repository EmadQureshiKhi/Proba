import { Link, useParams } from "react-router";
import { me as meApi, tester } from "../../api/endpoints";
import { useResource } from "../../api/useResource";
import { useTitle } from "../../app/guards";
import { STEP_ICON } from "../../lib/campaignDraft";
import { WalletSetup } from "../../wallet/WalletSetup";
import { useWallet } from "../../wallet/WalletProvider";
import { Icon } from "../../ui/Icon";
import { Money } from "../../ui/Money";
import { PlaceNote } from "./PlaceNote";
import { PlayNote } from "./PlayNote";
import { ErrorState, PageLoading } from "../../ui/States";
import { PageHead } from "../../ui/PageHead";

export function Onboarding() {
  const { slug = "" } = useParams();
  const res = useResource(`welcome:${slug}`, async () => {
    const c = await tester.campaign(slug);
    const feed = await meApi.tasks();
    return { c, entry: feed.campaigns.find((x) => x.campaign.id === c.id) ?? null };
  });
  const { state: wallet } = useWallet();
  const { state } = res;
  useTitle("Welcome");
  if (state.status === "loading") {
    return (
      <div className="page page-narrow tp-page">
        <PageLoading />
      </div>
    );
  }
  if (state.status === "error") {
    return (
      <div className="page page-narrow tp-page">
        <ErrorState error={state.error} onRetry={() => void res.reload()} />
      </div>
    );
  }
  const { c, entry } = state.data;
  const steps = entry?.steps ?? [];
  const first = steps.find((s) => !s.blocked) ?? null;
  const ready = wallet.phase === "ready";
  return (
    <div className="page page-narrow tp-page">
      <PageHead eyebrow={c.builderName} title={`You joined ${c.title}`}>
        {ready ? "Your wallet is ready, so approved steps are paid in about a second." : entry?.play ? "Your wallet is setting up in the background. Give your Google account now, and your first step opens when the builder has added you." : "Your wallet is setting up in the background. Start your first step now; anything approved before it is ready waits and then lands."}
      </PageHead>
      <div className="stack stack-6">
        <section className="card card-pad">
          <WalletSetup />
        </section>

        <section className="stack stack-3" aria-labelledby="next-h">
          <h2 id="next-h" className="section-title">
            Your steps
          </h2>
          {entry?.play ? <PlayNote c={entry.campaign} play={entry.play} onChange={res.reload} /> : entry ? <PlaceNote c={entry.campaign} /> : null}
          <ol className="card tp-list">
            {steps.map(({ step }, i) => (
              <li key={step.id} className="tp-row">
                <span className="task-icon" aria-hidden="true">
                  <Icon name={STEP_ICON[step.kind]} size={18} />
                </span>
                <span className="grow strong">
                  <span className="cstep-num num">{i + 1}.</span> {step.title}
                </span>
                <Money shannons={step.payoutShannons} rate={c.ckbUsdRate} className="tp-amount" />
              </li>
            ))}
          </ol>
        </section>

        <div className="sticky-cta">
          {first ? (
            <Link to={`/tasks/${c.id}/${first.step.id}`} className="btn btn-primary btn-lg btn-block">
              Start step {steps.indexOf(first) + 1}: {first.step.title}
              <Icon name="arrowRight" size={18} />
            </Link>
          ) : (
            <Link to="/tasks" className="btn btn-primary btn-lg btn-block">
              Go to your tasks
            </Link>
          )}
        </div>
      </div>
    </div>
  );
}
