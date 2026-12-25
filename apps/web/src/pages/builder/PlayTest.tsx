/** A Google Play run: who is in the closed test, whom to add to its list, today's pictures, and what Google asks at the end. */
import { PLAY_DAYS, PLAY_TESTERS, isPlayRun, playCsv, type BuilderCampaignDto, type PlayRunDto, type PlayTesterDto, type SubmissionDto } from "@proba/shared";
import { useState } from "react";
import { Link, Navigate, useParams } from "react-router";
import { campaigns as api } from "../../api/endpoints";
import { errorMessage } from "../../api/errors";
import { useStreamEvents } from "../../api/stream";
import { useResource } from "../../api/useResource";
import { useTitle } from "../../app/guards";
import { fmtDate, fmtRelative, fmtWhen, occurrenceLabel, plural } from "../../lib/format";
import { useCopy } from "../../ui/Copy";
import { useReloadWhilePreparing } from "../../ui/EvidenceView";
import { Icon } from "../../ui/Icon";
import { Menu } from "../../ui/Menu";
import { PageHead } from "../../ui/PageHead";
import { ReminderOffer } from "../../ui/Reminders";
import { Banner, EmptyState, ErrorState, PageLoading } from "../../ui/States";
import { Badge } from "../../ui/Status";
import { useToast } from "../../ui/Toast";
import { CampaignMeta, Kpi } from "./parts";
import { PlayBudget, PlayMeter, away, readyText, usePlayRun, waiting } from "./playParts";

export function PlayTest() {
  const { id = "" } = useParams();
  const camp = useResource(`campaign:${id}`, () => api.get(id));
  const c = camp.state.data;
  const run = usePlayRun(id, Boolean(c && isPlayRun(c)));
  const queue = useResource(`queue:${id}`, () => api.reviewQueue(id).then((r) => r.submissions));
  useReloadWhilePreparing(queue.state.data, queue.reload);
  useStreamEvents(["submission.created", "submission.decided", "campaign.updated", "campaign.closed"], (e) => {
    if (e.campaignId !== id) return;
    void camp.reload();
    void queue.reload();
  });
  useTitle(c ? `Google Play test: ${c.title}` : "Google Play test");
  if (camp.state.status === "error" || run.state.status === "error") {
    const failed = camp.state.status === "error" ? camp : run;
    return (
      <div className="page page-narrow">
        <ErrorState error={failed.state.status === "error" ? failed.state.error : null} onRetry={() => void failed.reload()} />
      </div>
    );
  }
  if (c && !isPlayRun(c)) return <Navigate to={`/build/${id}`} replace />;
  if (!c || !run.state.data) {
    return (
      <div className="page builder">
        <PageLoading />
      </div>
    );
  }
  return <PlayView c={c} run={run.state.data} subs={queue.state.data ?? []} queueError={queue.state.status === "error" && !queue.state.data ? queue.state.error : null} setRun={(r) => run.set(r)} reload={() => void Promise.all([run.reload(), queue.reload(), camp.reload()])} />;
}

function PlayView({ c, run, subs, queueError, setRun, reload }: { c: BuilderCampaignDto; run: PlayRunDto; subs: SubmissionDto[]; queueError: unknown; setRun: (r: PlayRunDto) => void; reload: () => void }) {
  const live = c.status === "live";
  const gone = away(run).length;
  const joinOver = run.joinUntil !== null && Date.parse(run.joinUntil) <= Date.now();
  return (
    <div className="page builder">
      <PageHead
        title="Google Play test"
        actions={
          <a href="https://play.google.com/console" target="_blank" rel="noreferrer" className="btn">
            Play Console
            <Icon name="external" size={15} />
          </a>
        }
      >
        <p>
          Google asks a new personal developer account for {PLAY_TESTERS} testers who stay in a closed test for {PLAY_DAYS} days in a row. Here is where yours stand.
        </p>
        <CampaignMeta c={c} />
      </PageHead>

      <div className="stack stack-5">
        <section className="card" aria-labelledby="progress-h">
          <div className="panel-head">
            <h2 id="progress-h" className="panel-label">
              Progress
            </h2>
            {live && run.joinUntil ? <span className="xsmall muted">{joinOver ? "Nobody new can join any more" : `New testers can join until ${fmtWhen(run.joinUntil)}`}</span> : null}
          </div>
          <div className="panel-body stack stack-4">
            <div className="kpis kpis-3 play-kpis">
              <Kpi label="In the test" value={run.inTest} sub={`Google asks for ${PLAY_TESTERS}`} />
              <Kpi label={`${PLAY_DAYS} days done`} value={run.finished} sub={run.finished >= PLAY_TESTERS ? "Enough for Google" : `of ${PLAY_TESTERS}`} />
              <Kpi label="Can apply from" value={run.readyAt ? fmtDate(run.readyAt) : "-"} sub={run.readyAt ? "If nobody leaves" : `Known with ${PLAY_TESTERS} in the test`} />
            </div>
            <PlayMeter run={run} />
            <p className="small ink-2">
              {readyText(run)} A tester counts here from their first hand-in; Play Console has the last word.
            </p>
          </div>
        </section>

        {live ? <AddToTest c={c} run={run} setRun={setRun} /> : null}
        {live && gone ? (
          <Banner tone="warn" icon="users" title={gone === 1 ? "One tester stopped coming" : `${gone} testers stopped coming`}>
            Nothing came from them for three days, so their place is open to somebody new{joinOver ? ", but the days to join are over" : ""}. A new tester starts at day one.
          </Banner>
        ) : null}
        {queueError ? <ErrorState error={queueError} onRetry={reload} title="The days to approve did not load" /> : <TodayTogether c={c} subs={subs} onDone={reload} />}
        {live ? <ReminderOffer title="Know when a tester waits for you">Proba tells you when somebody has to be added to your test, and when somebody stops coming.</ReminderOffer> : null}

        <section className="card" aria-labelledby="who-h">
          <div className="panel-head">
            <h2 id="who-h" className="panel-label">
              Testers
            </h2>
            <span className="xsmall muted">
              {run.testers.filter((t) => t.place !== "left").length} of {c.testerCap} places taken
            </span>
          </div>
          {run.testers.length ? (
            <TesterTable c={c} run={run} setRun={setRun} />
          ) : (
            <EmptyState icon="users" title="Nobody has joined yet">
              Share the campaign link, and testers appear here with their Google account as they join.
            </EmptyState>
          )}
          {live ? (
            <div className="panel-foot">
              <PlayBudget c={c} run={run} />
            </div>
          ) : null}
        </section>

        <ForGoogle c={c} run={run} />
      </div>
    </div>
  );
}

// ---------- Google accounts ----------

function saveFile(name: string, text: string) {
  const href = URL.createObjectURL(new Blob([text], { type: "text/csv" }));
  const a = document.createElement("a");
  a.href = href;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
}

/** The builder's part: Google lets only them put an address on the test's list. */
function AddToTest({ c, run, setRun }: { c: BuilderCampaignDto; run: PlayRunDto; setRun: (r: PlayRunDto) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, copy] = useCopy();
  const toast = useToast();
  const add = waiting(run);
  const emails = add.flatMap((t) => (t.email ? [t.email] : []));
  // An upload replaces Google's list, so the file always holds everybody who has a place.
  const everybody = run.testers.flatMap((t) => (t.email && t.place !== "left" ? [t.email] : []));
  if (!everybody.length) return null;

  async function added() {
    setBusy(true);
    setError(null);
    try {
      const next = await api.playAdded(c.id, add.map((t) => ({ testerId: t.testerId, emailAt: t.emailAt! })));
      setRun(next);
      // Somebody who corrected their account meanwhile still waits, with the new one.
      const changed = waiting(next).filter((t) => add.some((a) => a.testerId === t.testerId)).length;
      if (changed < add.length) toast(`${plural(add.length - changed, "tester")} can start now.`, "check");
      if (changed) toast(`${plural(changed, "tester")} gave another Google account just now. Add the new one.`, "alert");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const download = (
    <button type="button" className="btn btn-sm" onClick={() => saveFile(`${c.slug}-testers.csv`, playCsv(everybody))}>
      <Icon name="download" size={15} />
      Whole list as a file
    </button>
  );
  if (!add.length) {
    return (
      <section className="card card-pad row row-between" aria-label="Your test's list">
        <span className="row row-nowrap">
          <Icon name="checkCircle" size={18} className="ok-icon" />
          <span className="small">Everybody who gave a Google account is on your test's list.</span>
        </span>
        {download}
      </section>
    );
  }
  return (
    <section className="card play-add" aria-labelledby="add-h">
      <div className="panel-head">
        <h2 id="add-h" className="panel-label">
          Add {plural(add.length, "tester")} to your test
        </h2>
        {download}
      </div>
      <div className="panel-body stack stack-4">
        <ol className="play-steps">
          <li>
            <div className="stack stack-2">
              <span className="strong">Copy the new addresses</span>
              <ul className="play-emails" aria-label="New Google accounts">
                {add.map((t) => (
                  <li key={t.testerId}>
                    <span className="mono">{t.email}</span>
                    <span className="xsmall muted">
                      {t.displayName}, {fmtRelative(t.emailAt)}
                    </span>
                  </li>
                ))}
              </ul>
              <button type="button" className="btn btn-sm fit" onClick={() => copy(emails.join(", "))}>
                <Icon name={copied ? "check" : "copy"} size={15} />
                {copied ? "Copied" : `Copy ${emails.length === 1 ? "it" : `all ${emails.length}`}`}
              </button>
            </div>
          </li>
          <li>
            <div className="stack stack-1">
              <span className="strong">Put them on the list in Play Console</span>
              <span className="small ink-2">Testing, Closed testing, your track, Testers, then open your email list, paste the addresses and save. If you upload the file instead, take the whole list: an upload replaces the addresses that are there.</span>
            </div>
          </li>
          <li>
            <div className="stack stack-2">
              <span className="strong">Say so here</span>
              <span className="small ink-2">Their first step opens at once, and they have two days to join the test.</span>
              {error ? (
                <div className="form-error" role="alert">
                  {error}
                </div>
              ) : null}
              <button type="button" className="btn btn-primary fit" onClick={() => void added()} disabled={busy}>
                {busy ? <span className="spinner" aria-hidden="true" /> : <Icon name="check" size={17} />}I added {add.length === 1 ? "this tester" : `these ${add.length} testers`}
              </button>
            </div>
          </li>
        </ol>
      </div>
    </section>
  );
}

// ---------- Today's pictures ----------

/** Daily hand-ins look alike, so they are looked at side by side and approved together. Anything odd goes to the review queue. */
function TodayTogether({ c, subs, onDone }: { c: BuilderCampaignDto; subs: SubmissionDto[]; onDone: () => void }) {
  const daily = new Set(c.steps.filter((s) => s.daily).map((s) => s.id));
  const open = subs.filter((s) => s.status === "pending_review" && daily.has(s.stepId));
  const others = subs.filter((s) => (s.status === "pending_review" && !daily.has(s.stepId)) || s.status === "appealed").length;
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const toast = useToast();
  const chosen = open.filter((s) => picked.has(s.id));
  if (!open.length && !others) return null;

  async function approve() {
    setBusy(true);
    setError(null);
    try {
      const r = await api.approveMany(c.id, chosen.map((s) => s.id));
      setPicked(new Set());
      toast(`${plural(r.approved, "day")} approved and being paid.${r.skipped ? ` ${r.skipped} had been decided already.` : ""}`, "coins");
      onDone();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }
  const toggle = (id: string) =>
    setPicked((p) => {
      const next = new Set(p);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  return (
    <section className="card" aria-labelledby="today-h">
      <div className="panel-head">
        <h2 id="today-h" className="panel-label">
          Days to approve
        </h2>
        <span className="row row-3">
          {open.length > 1 ? (
            <button type="button" className="link-btn small" onClick={() => setPicked(chosen.length === open.length ? new Set() : new Set(open.map((s) => s.id)))}>
              {chosen.length === open.length ? "Select none" : `Select all ${open.length}`}
            </button>
          ) : null}
          <Link to={`/build/${c.id}/review`} className="panel-link">
            Review queue
          </Link>
        </span>
      </div>
      {open.length ? (
        <ul className="play-days" role="list">
          {open.map((s) => {
            const pictures = s.proofs?.flatMap((p) => p.files ?? []) ?? [];
            const text = s.proofs?.find((p) => p.type === "text")?.text;
            return (
              <li key={s.id} className={picked.has(s.id) ? "is-picked" : undefined}>
                <label className="play-day-pick">
                  <input type="checkbox" checked={picked.has(s.id)} onChange={() => toggle(s.id)} />
                  <span className="grow">
                    <span className="strong">{s.testerName}</span> <span className="small ink-2">{occurrenceLabel(s.occurrenceKey)}</span>
                  </span>
                </label>
                <div className="play-day-pictures">
                  {pictures.map((f, i) =>
                    f.url ? (
                      <a key={f.uploadId} href={f.url} target="_blank" rel="noreferrer" aria-label={`Open picture ${i + 1} from ${s.testerName} in full size`}>
                        <img src={f.url} alt={`Picture ${i + 1} from ${s.testerName}, ${occurrenceLabel(s.occurrenceKey).toLowerCase()}`} loading="lazy" />
                      </a>
                    ) : (
                      <span key={f.uploadId} className="xsmall muted">
                        Being prepared
                      </span>
                    ),
                  )}
                </div>
                {text ? <p className="small ink-2 play-day-text">{text}</p> : null}
                <Link to={`/build/${c.id}/review?s=${s.id}`} className="small">
                  Look closer or reject
                </Link>
              </li>
            );
          })}
        </ul>
      ) : null}
      <div className="panel-foot row row-between">
        <span className="small ink-2">
          {others ? (
            <>
              {plural(others, "other hand-in waits", "other hand-ins wait")} in the <Link to={`/build/${c.id}/review`}>review queue</Link>.
            </>
          ) : (
            "What you do not decide is paid after 24 hours."
          )}
        </span>
        {open.length ? (
          <button type="button" className="btn btn-primary" onClick={() => void approve()} disabled={busy || !chosen.length}>
            {busy ? <span className="spinner" aria-hidden="true" /> : <Icon name="check" size={17} />}
            {chosen.length ? `Approve and pay ${chosen.length}` : "Approve and pay"}
          </button>
        ) : null}
      </div>
      {error ? (
        <div className="panel-foot">
          <div className="form-error" role="alert">
            {error}
          </div>
        </div>
      ) : null}
    </section>
  );
}

// ---------- Everybody ----------

const ORDER: Record<PlayTesterDto["state"], number> = { to_add: 0, needs_email: 1, invited: 2, testing: 3, done: 4 };
const rank = (t: PlayTesterDto) => (t.place === "left" ? 9 : t.place === "away" ? 5 : ORDER[t.state]);

function standing(t: PlayTesterDto): { tone: "neutral" | "locked" | "review" | "settled"; text: string; note: string | null } {
  const last = t.lastAt ? `Last hand-in ${fmtRelative(t.lastAt)}` : null;
  if (t.place === "left") return { tone: "neutral", text: t.day ? `Left on day ${t.day}` : "Left before the test", note: "Their place went to somebody else" };
  if (t.place === "away" && t.shut) return { tone: "neutral", text: "First step not approved", note: "Their place is open to somebody new" };
  if (t.place === "away" && t.blocked && !t.day) return { tone: "neutral", text: "Blocked", note: "Their place is open to somebody new" };
  if (t.place === "away") return { tone: "review", text: t.day ? "Stopped coming" : "Did not start", note: last ?? "Their place is open to somebody new" };
  switch (t.state) {
    case "needs_email":
      return { tone: "neutral", text: "No Google account yet", note: t.keptUntil ? `Place kept until ${fmtWhen(t.keptUntil)}` : null };
    case "to_add":
      return { tone: "review", text: "Waits for you", note: "Add them to your test's list" };
    case "invited":
      return { tone: "locked", text: "Added", note: t.keptUntil ? `Has until ${fmtWhen(t.keptUntil)} to join the test` : null };
    case "testing":
      return { tone: "locked", text: `Day ${Math.min(t.day, PLAY_DAYS)} of ${PLAY_DAYS}`, note: last };
    case "done":
      return { tone: "settled", text: `${PLAY_DAYS} days done`, note: last };
  }
}

function TesterTable({ c, run, setRun }: { c: BuilderCampaignDto; run: PlayRunDto; setRun: (r: PlayRunDto) => void }) {
  const toast = useToast();
  async function takeBack(t: PlayTesterDto) {
    try {
      const next = await api.playAdded(c.id, [{ testerId: t.testerId, emailAt: t.emailAt! }], false);
      setRun(next);
      if (next.testers.find((x) => x.testerId === t.testerId)?.addedAt) toast(`${t.displayName} has started testing, so they stay added.`, "alert");
      else toast(`${t.displayName} waits to be added again.`, "check");
    } catch (err) {
      toast(errorMessage(err), "alert");
    }
  }
  return (
    <table className="rows-table tester-table play-table">
      <thead>
        <tr>
          <th scope="col">Tester</th>
          <th scope="col">Google account</th>
          <th scope="col">Where they stand</th>
          <th scope="col" className="right">
            Days opened
          </th>
          <th scope="col">
            <span className="visually-hidden">Actions</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {[...run.testers]
          .sort((a, b) => rank(a) - rank(b) || a.joinedAt.localeCompare(b.joinedAt))
          .map((t) => {
            const s = standing(t);
            return (
              <tr key={t.testerId} className={t.place === "left" ? "is-released" : undefined}>
                <td data-label="Tester">
                  <div className="strong">{t.displayName}</div>
                  <div className="xsmall muted">Joined {fmtRelative(t.joinedAt)}</div>
                </td>
                <td data-label="Google account">{t.email ? <span className="mono small play-email">{t.email}</span> : <span className="muted">-</span>}</td>
                <td data-label="Where they stand">
                  <Badge tone={s.tone} dot>
                    {s.text}
                  </Badge>
                  {s.note ? <div className="xsmall muted play-note">{s.note}</div> : null}
                </td>
                <td data-label="Days opened" className="right num">
                  {t.opens}
                </td>
                <td className="tester-actions">{t.state === "invited" && t.place !== "left" ? <Menu label={`Actions for ${t.displayName}`} items={[{ label: "Not added yet", icon: "refresh", onSelect: () => void takeBack(t) }]} /> : null}</td>
              </tr>
            );
          })}
      </tbody>
    </table>
  );
}

// ---------- The production form ----------

/** Facts for the questions Google asks when a developer applies for production, true to how the testers were found. */
export function googleAnswers(run: PlayRunDto): string {
  const { optedIn, opens, notes } = run.facts;
  return [
    `${plural(optedIn, "tester")} joined the closed test through Proba, a service that pays testers for each step they do. ${run.finished} of them stayed in the test for ${PLAY_DAYS} days in a row.`,
    `Together they opened the app on ${plural(opens, "day")} and handed in a screenshot each time. They wrote ${plural(notes, "note")} about what they expected, what they did and what looked wrong.`,
  ].join("\n");
}

function ForGoogle({ c, run }: { c: BuilderCampaignDto; run: PlayRunDto }) {
  const [copied, copy] = useCopy();
  if (!run.facts.optedIn) return null;
  const text = googleAnswers(run);
  const ready = run.finished >= PLAY_TESTERS;
  return (
    <section className="card" aria-labelledby="google-h">
      <div className="panel-head">
        <h2 id="google-h" className="panel-label">
          When you apply for production
        </h2>
        <button type="button" className="btn btn-sm" onClick={() => copy(text)}>
          <Icon name={copied ? "check" : "copy"} size={15} />
          {copied ? "Copied" : "Copy the facts"}
        </button>
      </div>
      <div className="panel-body stack stack-3">
        <p className="small ink-2">Google asks how you found your testers, what they did, and what you changed because of them. These are the numbers so far; the last answer is yours to write.</p>
        <blockquote className="play-facts pre-wrap">{text}</blockquote>
        <p className="small">
          <Link to={`/build/${c.id}/findings`}>What testers wrote</Link>
          <span className="ink-2">{ready ? ". Apply first and close the campaign after that: testers stay in the test until it closes." : ", day by day."}</span>
        </p>
      </div>
    </section>
  );
}
