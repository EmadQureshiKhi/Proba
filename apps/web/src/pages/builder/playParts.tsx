/** Pieces of a Google Play run that more than one builder page shows. */
import { PLAY_TESTERS, isPlayRun, type BuilderCampaignDto, type PlayRunDto } from "@proba/shared";
import { Link } from "react-router";
import { campaigns as api } from "../../api/endpoints";
import { useStreamEvents } from "../../api/stream";
import { useResource } from "../../api/useResource";
import { fmtDate, plural, toBig } from "../../lib/format";
import { Icon } from "../../ui/Icon";
import { Money } from "../../ui/Money";

/** The run behind a campaign; nothing is asked for when it is not one. */
export function usePlayRun(id: string, on = true) {
  const res = useResource<PlayRunDto | null>(`play:${id}:${on}`, () => (on ? api.play(id) : Promise.resolve(null)));
  useStreamEvents(["submission.created", "submission.decided", "campaign.updated", "tranche.received"], (e) => {
    if (on && e.campaignId === id) void res.reload();
  });
  return res;
}

export const waiting = (run: PlayRunDto) => run.testers.filter((t) => t.state === "to_add" && t.place === "held");
export const away = (run: PlayRunDto) => run.testers.filter((t) => t.place === "away" && t.optedInAt && !t.blocked);

/** One segment per tester Google asks for: filled once their 14 days are done, half while they run. */
export function PlayMeter({ run }: { run: PlayRunDto }) {
  const cells = Array.from({ length: PLAY_TESTERS }, (_, i) => (i < run.finished ? "done" : i < run.inTest ? "in" : ""));
  return (
    <div className="play-meter" role="img" aria-label={`${run.inTest} of ${PLAY_TESTERS} testers in the test, ${run.finished} with their days done`}>
      {cells.map((c, i) => (
        <span key={i} className={c} />
      ))}
    </div>
  );
}

/** When Google's 12 testers will have their 14 days, in one sentence. */
export function readyText(run: PlayRunDto): string {
  if (run.finished >= PLAY_TESTERS) return `${PLAY_TESTERS} testers have been in the test for 14 days in a row. You can apply for production now.`;
  if (run.readyAt) return `If nobody leaves, you can apply for production on ${fmtDate(run.readyAt)}.`;
  const missing = PLAY_TESTERS - run.inTest;
  return `${missing === PLAY_TESTERS ? `Google asks for ${PLAY_TESTERS} testers` : `${plural(missing, "more tester")} to go`}. The 14 days count from the day the 12th one joined the test.`;
}

/** On the campaign's overview: how far it is, and what waits for the builder. */
export function PlayCard({ c }: { c: BuilderCampaignDto }) {
  const run = usePlayRun(c.id).state.data;
  if (!run) return null;
  const add = waiting(run).length;
  const gone = away(run).length;
  const short = shortOf(run) > 0n;
  return (
    <section className="card" aria-labelledby="play-h">
      <div className="panel-head">
        <h2 id="play-h" className="panel-label">
          Google Play test
        </h2>
        <Link to={`/build/${c.id}/play`} className="panel-link">
          Open
        </Link>
      </div>
      <div className="panel-body stack stack-4">
        <div className="row row-between play-line">
          <span>
            <strong className="num">
              {run.inTest} of {PLAY_TESTERS}
            </strong>{" "}
            testers in the test
          </span>
          <span className="small ink-2">{readyText(run)}</span>
        </div>
        <PlayMeter run={run} />
        {c.status === "live" && short ? <PlayBudget c={c} run={run} /> : null}
        {c.status === "live" && (add || gone) ? (
          <div className="row play-todo">
            {add ? (
              <Link to={`/build/${c.id}/play`} className="btn btn-sm btn-primary">
                <Icon name="users" size={15} />
                Add {plural(add, "tester")} to your test
              </Link>
            ) : null}
            {gone ? <span className="small ink-2">{gone === 1 ? "One tester stopped" : `${gone} testers stopped`} coming.</span> : null}
          </div>
        ) : null}
      </div>
    </section>
  );
}

/** What the testers already in the run can still earn and the budget has not; the rest of what is missing is for free places. */
export function shortOf(run: PlayRunDto): bigint {
  const short = toBig(run.money.missingShannons) + toBig(run.money.waitingShannons) - BigInt(run.money.open) * toBig(run.money.perRunShannons);
  return short > 0n ? short : 0n;
}

const WAITS = "Pay the tranche that waits for your wallet";

/** What is locked for a Play run and what a free place would still need. */
export function PlayBudget({ c, run, onLock, busy = false }: { c: BuilderCampaignDto; run: PlayRunDto; onLock?: () => void; busy?: boolean }) {
  const { money } = run;
  const missing = toBig(money.missingShannons);
  const short = shortOf(run);
  const waits = toBig(money.waitingShannons) > 0n;
  const joinOver = Boolean(run.joinUntil && Date.parse(run.joinUntil) <= Date.now());
  return (
    <div className="row row-between play-budget">
      <p className="small ink-2 grow">
        {short > 0n ? (
          <>
            <strong>Your testers can still earn more than your budget has left.</strong>{" "}
            {missing > 0n ? (
              <>
                Lock <Money shannons={missing} rate={c.ckbUsdRate} inline /> more
              </>
            ) : (
              WAITS
            )}
            , or their last days cannot start{money.open === 0 ? "" : ` and ${money.open === 1 ? "the free place stays" : `the ${money.open} free places stay`} empty`}.
          </>
        ) : money.open === 0 ? (
          joinOver ? "Everybody in the test is paid for to the last day." : "Every place is taken and paid for to the last day."
        ) : missing === 0n && waits ? (
          `${plural(money.open, "place is", "places are")} free, and your budget pays for ${money.covers === 0 ? "none of them" : money.covers}. ${WAITS}, and it covers the rest.`
        ) : missing === 0n ? (
          `Your budget pays for ${money.open === 1 ? "the free place" : `the ${money.open} free places`} to the last day.`
        ) : (
          <>
            {plural(money.open, "place is", "places are")} free, and your budget pays for {money.covers === 0 ? "none of them" : money.covers}. A new tester needs their whole 14 days covered: lock <Money shannons={missing} rate={c.ckbUsdRate} inline /> more to fill {money.open === 1 ? "it" : "them all"}.
          </>
        )}
      </p>
      {(missing > 0n || (waits && !onLock)) && c.status === "live" ? (
        onLock ? (
          <button type="button" className="btn" onClick={onLock} disabled={busy}>
            <Icon name="plus" size={16} />
            Lock what is missing
          </button>
        ) : (
          <Link to={`/build/${c.id}/fund`} className="btn btn-sm">
            Go to the budget
          </Link>
        )
      ) : null}
    </div>
  );
}

/** Said before the first tranche is locked, because a Play run is longer than a hold can last. */
export function PlayHoldNote({ c }: { c: BuilderCampaignDto }) {
  if (!isPlayRun(c)) return null;
  return (
    <p className="small ink-2">
      <strong>A Play run is longer than a hold.</strong> Fiber holds money for 8 days at most, and each tester needs 14. When a hold runs out, Proba collects what your testers can still earn, so nobody's days go unpaid. What nobody earned comes back to your wallet when the campaign closes.
    </p>
  );
}
