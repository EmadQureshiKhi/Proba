/** Operators: campaigns somebody reported, ones that look odd, and everything on or taken off the public list. */
import { CAMPAIGN_REPORT_REASONS, type OperatorAction, type OpsCampaignDto, type OpsCampaignsDto } from "@proba/shared";
import { useState } from "react";
import { Link } from "react-router";
import { ops } from "../api/endpoints";
import { errorMessage } from "../api/errors";
import { useResource } from "../api/useResource";
import { useTitle } from "../app/guards";
import { fmtRelative, plural } from "../lib/format";
import { Dialog } from "../ui/Dialog";
import { Field } from "../ui/Field";
import { Icon } from "../ui/Icon";
import { PageHead } from "../ui/PageHead";
import { Badge } from "../ui/Status";
import { EmptyState, ErrorState, PageLoading } from "../ui/States";
import { TagChip } from "../ui/Tags";
import { useToast } from "../ui/Toast";

const FROM = { tester: "A tester of this campaign", account: "Somebody signed in", visitor: "A visitor" } as const;
const SECTIONS: Array<[keyof OpsCampaignsDto, string, string]> = [
  ["reported", "Reported", "The one waiting longest first."],
  ["worthALook", "Worth a look", "Approved steps came from the builder's own browser: the builder may be paying themself."],
  ["hidden", "Taken off the list", "Their links still work. A changed one waits for you to look again."],
  ["practice", "Proba's practice campaigns", "Always open on testnet. An answer nobody decides is paid after an hour."],
  ["listed", "On the list", "Listed by their builders. Full and paused ones are not shown to testers."],
];
const DONE: Record<OperatorAction, string> = { hide: "Taken off the list. The builder sees your note.", show: "Back on the list.", stop: "Stopped. The builder and testers see your note.", dismiss: "Reports closed." };

export function OpsCampaigns() {
  useTitle("Campaigns");
  const res = useResource("ops-campaigns", () => ops.campaigns(), { pollMs: 30_000 });
  const { state } = res;
  const [asked, setAsked] = useState<{ c: OpsCampaignDto; action: "hide" | "stop" } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const toast = useToast();

  async function decide(c: OpsCampaignDto, action: OperatorAction, note?: string) {
    setBusy(c.id);
    try {
      res.set(await ops.decideCampaign(c.id, { action, note }));
      toast(DONE[action], "checkCircle");
      setAsked(null);
      return null;
    } catch (err) {
      // Closed or changed since this page was loaded.
      void res.reload();
      const message = errorMessage(err);
      if (action === "show" || action === "dismiss") toast(message, "alert");
      return message;
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="page tp-page">
      <PageHead title="Campaigns">Campaigns need no approval. Look at the ones people report, and take down what breaks the rules.</PageHead>
      {state.status === "loading" ? (
        <PageLoading />
      ) : state.status === "error" ? (
        <div className="card">
          <ErrorState error={state.error} onRetry={() => void res.reload()} />
        </div>
      ) : (
        <div className="stack stack-6">
          {SECTIONS.map(([key, title, hint]) => {
            const list = state.data[key];
            if (!list.length && key !== "reported") return null;
            return (
              <section key={key} className="stack stack-3" aria-labelledby={`ops-${key}`}>
                <div className="stack stack-1">
                  <h2 id={`ops-${key}`} className="section-title">
                    {title} <span className="num">{list.length}</span>
                  </h2>
                  {list.length ? <p className="small ink-2">{hint}</p> : null}
                </div>
                {list.length ? (
                  <ul className="card tp-list">
                    {list.map((c) => (
                      <Item key={c.id} c={c} practice={key === "practice"} busy={busy === c.id} onAsk={(action) => setAsked({ c, action })} onDecide={(action) => void decide(c, action)} />
                    ))}
                  </ul>
                ) : (
                  <div className="card">
                    <EmptyState icon="checkCircle" title="Nothing reported">
                      Reports from campaign pages land here.
                    </EmptyState>
                  </div>
                )}
              </section>
            );
          })}
        </div>
      )}
      {asked ? <TakeDown key={`${asked.c.id}-${asked.action}`} {...asked} onClose={() => setAsked(null)} onSend={(note) => decide(asked.c, asked.action, note)} /> : null}
    </div>
  );
}

function Item({ c, practice, busy, onAsk, onDecide }: { c: OpsCampaignDto; practice: boolean; busy: boolean; onAsk: (a: "hide" | "stop") => void; onDecide: (a: "show" | "dismiss") => void }) {
  const live = c.status === "live";
  return (
    <li className="ops-campaign">
      <div className="ops-campaign-head">
        <div className="stack stack-1 grow" style={{ minWidth: 0 }}>
          <h3 className="h-card">
            <a href={`/c/${c.slug}`} target="_blank" rel="noreferrer">
              {c.title}
            </a>
          </h3>
          <p className="small ink-2 ops-campaign-meta">
            <span>{c.builderName}</span>
            <a href={c.appUrl} target="_blank" rel="noreferrer noopener" className="app-link">
              {c.appUrl.replace(/^https?:\/\//, "")}
              <Icon name="external" size={13} />
            </a>
            <span>
              {plural(c.testers, "tester")}, {c.approved} approved
            </span>
            {c.publishedAt ? <span>Live {fmtRelative(c.publishedAt)}</span> : null}
          </p>
        </div>
        <span className="row row-2">
          {c.status === "closing" ? <Badge>Closing</Badge> : c.status === "closed" ? <Badge tone="returned">Closed</Badge> : null}
          {c.hidden ? <Badge tone="danger">Off the list</Badge> : c.listed ? <Badge tone="settled">Listed</Badge> : <Badge>Link only</Badge>}
          {c.changedAt ? <Badge tone="review">Changed {fmtRelative(c.changedAt)}</Badge> : null}
        </span>
      </div>
      {c.tags.length ? (
        <div className="market-tags">
          {c.tags.map((t) => (
            <TagChip key={t.slug} tag={t} />
          ))}
        </div>
      ) : null}
      {c.reports.length ? (
        <ul className="ops-reports small">
          {c.reports.map((r) => (
            <li key={r.id}>
              <span className="strong">{CAMPAIGN_REPORT_REASONS[r.reason]}</span>
              {r.note ? <span className="pre-wrap">"{r.note}"</span> : null}
              <span className="ink-2">
                {FROM[r.from]}, {fmtRelative(r.at)}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      {c.ownBrowser.steps ? (
        <p className="small">
          <span className="strong">{plural(c.ownBrowser.steps, "approved step")}</span> from {plural(c.ownBrowser.testers, "account")} used in the builder's own browser.
        </p>
      ) : null}
      {c.hidden ? <p className="small ink-2">Told the builder {fmtRelative(c.hidden.at)}: "{c.hidden.note}"</p> : null}
      <div className="row row-2 ops-campaign-actions">
        {practice ? (
          <>
            <Link to={`/build/${c.id}/findings`} className="btn btn-sm">
              What testers answered
            </Link>
            <Link to={`/build/${c.id}/review`} className="btn btn-sm">
              Review queue
            </Link>
          </>
        ) : null}
        {c.reports.length ? (
          <button type="button" className="btn btn-sm" disabled={busy} onClick={() => onDecide("dismiss")}>
            Nothing wrong
          </button>
        ) : null}
        {c.hidden && live ? (
          <button type="button" className="btn btn-sm" disabled={busy} onClick={() => onDecide("show")}>
            Put back on the list
          </button>
        ) : null}
        {live && (!c.hidden || c.changedAt) ? (
          <button type="button" className="btn btn-sm" disabled={busy} onClick={() => onAsk("hide")}>
            {c.hidden ? "Keep it off the list" : "Take off the list"}
          </button>
        ) : null}
        {live ? (
          <button type="button" className="btn btn-sm btn-danger" disabled={busy} onClick={() => onAsk("stop")}>
            Stop the campaign
          </button>
        ) : null}
      </div>
    </li>
  );
}

function TakeDown({ c, action, onClose, onSend }: { c: OpsCampaignDto; action: "hide" | "stop"; onClose: () => void; onSend: (note: string) => Promise<string | null> }) {
  const [note, setNote] = useState("");
  const [short, setShort] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const stop = action === "stop";
  async function send() {
    if (note.trim().length < 5) return setShort(true);
    setBusy(true);
    setError(await onSend(note.trim()));
    setBusy(false);
  }
  return (
    <Dialog
      open
      onClose={() => !busy && onClose()}
      title={stop ? `Stop "${c.title}"?` : `Take "${c.title}" off the list?`}
      actions={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="button" className={`btn ${stop ? "btn-danger-solid" : "btn-primary"}`} onClick={() => void send()} disabled={busy}>
            {busy ? <span className="spinner" aria-hidden="true" /> : null}
            {stop ? "Stop the campaign" : "Take it off"}
          </button>
        </>
      }
    >
      <p className="ink-2">
        {stop
          ? "It closes for good. Testers who are mid-step get 2 hours to hand in, what they handed in is still decided and paid, and the unused budget returns to the builder."
          : "Testers no longer find it, and its link still works. When the builder changes it, it comes back to you here."}
      </p>
      <Field label="What is wrong" hint={stop ? "The builder reads it, and everybody who opens the campaign." : "Only the builder reads it. Say what to change."} error={short ? "Say why, in a few words." : undefined}>
        <textarea
          className="textarea"
          rows={3}
          maxLength={300}
          value={note}
          onChange={(e) => {
            setNote(e.target.value);
            setShort(false);
          }}
        />
      </Field>
      {error ? (
        <div className="form-error" role="alert">
          {error}
        </div>
      ) : null}
    </Dialog>
  );
}
