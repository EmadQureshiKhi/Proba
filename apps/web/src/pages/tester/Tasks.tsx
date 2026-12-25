import { MAX_OPEN_STEPS, type TaskFeedDetailDto } from "@proba/shared";
import { Link } from "react-router";
import { me as meApi } from "../../api/endpoints";
import { useStreamEvents } from "../../api/stream";
import { useResource } from "../../api/useResource";
import { useTitle } from "../../app/guards";
import { STEP_ICON } from "../../lib/campaignDraft";
import { fmtDuration, fmtWhen } from "../../lib/format";
import { WalletSetup } from "../../wallet/WalletSetup";
import { Icon } from "../../ui/Icon";
import { stepLabel } from "../../lib/step-facts";
import { Money } from "../../ui/Money";
import { PageHead } from "../../ui/PageHead";
import { Banner, EmptyState, ErrorState, Skeleton } from "../../ui/States";
import { CampaignTags } from "../builder/parts";
import { PausedNote, StoppedNote } from "./AppProblem";
import { PlaceNote, lostText } from "./PlaceNote";
import { PlayNote } from "./PlayNote";
import { handsInLate } from "./late";

type Entry = TaskFeedDetailDto["campaigns"][number];
type StepEntry = Entry["steps"][number];

const BLOCKED: Record<NonNullable<StepEntry["blocked"]>, string> = {
  campaign_full: "Campaign full",
  budget: "Campaign full",
  not_live: "Closed",
  paused: "Paused",
  no_tries: "No tries left",
  done: "Submitted",
  wait_next_day: "Back tomorrow",
  ended: "Days over",
  no_target: "No bug to reproduce yet",
  blocked: "Closed to you",
  too_many_open: `${MAX_OPEN_STEPS} steps running`,
  try_later: "Wait a day",
  email: "Account needed",
  not_added: "Builder's turn",
  earlier: "After step 1",
  earlier_rejected: "Closed",
};

export function Tasks() {
  useTitle("Tasks");
  const res = useResource("tasks", () => meApi.tasks());
  useStreamEvents(["submission.decided", "submission.created", "campaign.updated", "campaign.closed", "campaign.problem", "payout.paid"], () => void res.reload());
  const { state } = res;
  // The step to do next: one already started, else the first open step in the feed.
  const all = state.data?.campaigns.flatMap((e) => e.steps) ?? [];
  const next = all.find((s) => s.activeClaim && !s.blocked) ?? all.find((s) => !s.blocked) ?? null;
  return (
    <div className="page page-medium tp-page">
      <PageHead title="Tasks">Steps you can do now. Each one pays when it is approved.</PageHead>
      <div className="stack stack-6">
        <WalletSetup compact />
        {state.status === "loading" ? (
          <div className="stack stack-3" aria-busy="true">
            <Skeleton w={180} h={12} />
            <Skeleton w="100%" h={76} r={14} />
            <Skeleton w="100%" h={76} r={14} />
          </div>
        ) : state.status === "error" ? (
          <div className="card">
            <ErrorState error={state.error} onRetry={() => void res.reload()} />
          </div>
        ) : state.data.campaigns.length === 0 && !state.data.lost?.length ? (
          <div className="card">
            <EmptyState
              icon="list"
              title="No tasks yet"
              action={
                <Link to="/campaigns" className="btn btn-primary">
                  <Icon name="search" size={16} />
                  Find campaigns
                </Link>
              }
            >
              Join a campaign from the list, or open the link a builder sent you. Its steps appear here.
            </EmptyState>
          </div>
        ) : (
          <>
            {state.data.campaigns.map((e) => (
              <CampaignTasks key={e.campaign.id} e={e} nextId={next?.step.id ?? null} reload={res.reload} />
            ))}
            {state.data.lost?.map((l) => (
              <Banner key={l.campaignId} tone="info" icon="users" title={`Your place in ${l.title} went to somebody else`}>
                {lostText(l)} <Link to={l.final ? "/campaigns" : `/c/${l.slug}`}>{l.final ? "Find another campaign" : l.slotsLeft > 0 ? "A place is free: join again" : "Look at the campaign"}</Link>
              </Banner>
            ))}
          </>
        )}
      </div>
    </div>
  );
}

function CampaignTasks({ e, nextId, reload }: { e: Entry; nextId: string | null; reload: () => Promise<void> }) {
  const c = e.campaign;
  const open = e.steps.filter((s) => !s.blocked).length;
  return (
    <section className="task-group" aria-labelledby={`t-${c.id}`}>
      <div className="task-group-head">
        <div className="stack stack-1" style={{ minWidth: 0 }}>
          <p className="section-title">{c.builderName}</p>
          <h2 id={`t-${c.id}`} className="task-group-title">
            <Link to={`/c/${c.slug}`}>{c.title}</Link>
          </h2>
        </div>
        <span className="task-group-count">{open === 0 ? (e.steps.some((s) => s.blocked === "email") ? "Waiting for your Google account" : "Nothing to do right now") : open === 1 ? "1 step open" : `${open} steps open`}</span>
      </div>
      <div className="row task-group-tags">
        <CampaignTags c={c} />
      </div>
      <StoppedNote c={c} />
      <PausedNote c={c} />
      {e.play && c.place?.state !== "blocked" ? <PlayNote c={c} play={e.play} onChange={reload} /> : <PlaceNote c={c} />}
      <ul className="card tp-list">
        {e.steps.map((s) => (
          <TaskRow key={s.step.id} s={s} campaignId={c.id} rate={c.ckbUsdRate} isNext={s.step.id === nextId} late={handsInLate(c, s)} />
        ))}
      </ul>
    </section>
  );
}

function TaskRow({ s, campaignId, rate, isNext, late }: { s: StepEntry; campaignId: string; rate: number; isNext: boolean; late: boolean }) {
  const href = `/tasks/${campaignId}/${s.step.id}`;
  const total = s.completed + s.remaining;
  // Finished work can still be handed in, whatever stops a new try.
  const blocked = late ? null : s.blocked;
  const label = s.activeClaim ? "Continue" : late ? "Hand in" : "Start";
  const kind = stepLabel(s.step);
  return (
    <li className={`task-row${blocked ? " is-blocked" : ""}${isNext ? " is-next" : ""}`}>
      <span className="task-icon" aria-hidden="true">
        <Icon name={STEP_ICON[s.step.kind]} size={18} />
      </span>
      <div className="task-main">
        <div className="task-title">
          <span className="task-name">{s.step.title}</span>
          {isNext ? <span className="task-next">Next</span> : null}
        </div>
        <div className="task-meta">
          {kind !== s.step.title ? <span>{kind}</span> : null}
          {late && s.late ? <span>{s.late.until ? `Time ran out, accepted until ${fmtWhen(s.late.until)}` : "Time ran out, still accepted now"}</span> : null}
          {s.activeClaim?.frozenLeftS != null ? <span>{fmtDuration(s.activeClaim.frozenLeftS)} left, standing still</span> : null}
          {total > 1 ? (
            <span className="num">
              {s.completed} of {total} done
            </span>
          ) : null}
        </div>
        {total > 1 ? (
          <div className="progress task-progress" aria-hidden="true">
            <span style={{ width: `${(s.completed / total) * 100}%` }} />
          </div>
        ) : null}
      </div>
      <Money shannons={s.step.payoutShannons} rate={rate} className="task-pay" />
      <div className="task-action">
        {blocked ? (
          <span className={`tp-state${blocked === "done" ? " done" : " wait"}`}>
            {blocked === "done" ? <Icon name="checkCircle" size={16} /> : <span className="tp-dot" aria-hidden="true" />}
            {blocked === "try_later" && s.availableAt ? `From ${fmtWhen(s.availableAt)}` : BLOCKED[blocked]}
          </span>
        ) : (
          <Link to={href} className={`btn btn-sm${s.activeClaim || late || isNext ? " btn-primary" : ""} task-go`} aria-label={`${label}: ${s.step.title}`}>
            {label}
            <Icon name="arrowRight" size={15} />
          </Link>
        )}
      </div>
    </li>
  );
}
