/**
 * "Your app confirms it": everything the builder needs on their server (address, key, code to paste) and proof that it
 * works, updated live while they try it.
 */
import { APP_TEST_CODE, CONFIRM_TOLERANCE_S, SNIPPETS, SNIPPET_LABELS, confirmSnippet, withClaimCode, type AppCallDto, type AppLinkDto, type BuilderCampaignDto, type Snippet } from "@proba/shared";
import { useState } from "react";
import { Link, useParams } from "react-router";
import { campaigns as api } from "../../api/endpoints";
import { errorMessage } from "../../api/errors";
import { useStreamEvents } from "../../api/stream";
import { useResource } from "../../api/useResource";
import { useTitle } from "../../app/guards";
import { fmtRelative, plural } from "../../lib/format";
import { CopyButton } from "../../ui/Copy";
import { Dialog } from "../../ui/Dialog";
import { Icon } from "../../ui/Icon";
import { PageHead } from "../../ui/PageHead";
import { Banner, EmptyState, ErrorState, PageLoading } from "../../ui/States";
import { useToast } from "../../ui/Toast";
import { CampaignMeta } from "./parts";

export function ConnectApp() {
  const { id = "" } = useParams();
  const camp = useResource(`campaign:${id}`, () => api.get(id));
  const link = useResource(`app-link:${id}`, () => api.appLink(id));
  useStreamEvents(["campaign.app_called", "campaign.updated"], (e) => {
    if (e.campaignId !== id) return;
    void link.reload();
    if (e.type === "campaign.updated") void camp.reload();
  });
  useTitle(camp.state.data ? `Connect your app: ${camp.state.data.title}` : "Connect your app");
  const failed = camp.state.status === "error" ? camp.state.error : link.state.status === "error" ? link.state.error : null;
  if (failed) {
    return (
      <div className="page page-narrow">
        <ErrorState
          error={failed}
          onRetry={() => {
            void camp.reload();
            void link.reload();
          }}
        />
      </div>
    );
  }
  if (!camp.state.data || !link.state.data) {
    return (
      <div className="page">
        <PageLoading />
      </div>
    );
  }
  return <ConnectView c={camp.state.data} link={link.state.data} />;
}

function ConnectView({ c, link }: { c: BuilderCampaignDto; link: AppLinkDto }) {
  const waiting = link.events.filter((e) => !e.testedAt);
  const published = c.status !== "draft" && c.status !== "funding";
  if (!link.events.length) {
    return (
      <div className="page builder">
        <PageHead title="Connect your app">
          <CampaignMeta c={c} />
        </PageHead>
        <div className="card">
          <EmptyState
            icon="link"
            title="No step waits for your app"
            action={
              published ? undefined : (
                <Link to={`/build/${c.id}/edit`} className="btn">
                  Edit campaign
                </Link>
              )
            }
          >
            Add a step whose proof is "Your app confirms it" and its connection appears here.
          </EmptyState>
        </div>
      </div>
    );
  }
  return (
    <div className="page builder">
      <PageHead
        title="Connect your app"
        actions={
          <Link to={published ? `/build/${c.id}` : `/build/${c.id}/fund`} className="btn btn-ghost">
            <Icon name="arrowLeft" size={16} />
            {published ? "Back to the overview" : "Back to the budget"}
          </Link>
        }
      >
        <p>Your server tells Proba when a tester has finished, in one signed message. The step is then handed in by itself, even if the tester closed Proba long ago.</p>
        <CampaignMeta c={c} />
      </PageHead>

      <div className="split split-wide">
        <div className="stack stack-5">
          {waiting.length === 0 ? (
            <Banner tone="success" title="Your app reaches Proba">
              {published ? "Every event has been tested." : "Every event has been tested, so nothing here stops you from publishing."}
            </Banner>
          ) : published ? null : (
            <Banner tone="info" icon="link" title={`${plural(waiting.length, "event")} still to test`}>
              Send one test message for each event below. Publishing opens once all of them arrived.
            </Banner>
          )}

          <section className="card" aria-labelledby="key-h">
            <div className="panel-head">
              <h2 id="key-h" className="panel-label">
                1. Put the key on your server
              </h2>
            </div>
            <div className="panel-body stack stack-4">
              <SigningKey c={c} made={link.keyMadeAt !== null} />
            </div>
          </section>

          <section className="card" aria-labelledby="code-h">
            <div className="panel-head">
              <h2 id="code-h" className="panel-label">
                2. Add this to your server
              </h2>
            </div>
            <div className="panel-body stack stack-4">
              <SendCode link={link} />
            </div>
          </section>

          <section className="card" aria-labelledby="test-h">
            <div className="panel-head">
              <h2 id="test-h" className="panel-label">
                3. Test it
              </h2>
            </div>
            <div className="panel-body stack stack-4">
              <p className="small ink-2">
                Open your app as a test tester and do each step. The address carries the code <code>{APP_TEST_CODE}</code>, which never pays anyone. The Terminal code above sends the same test without your app.
              </p>
              <a className="btn self-start" href={withClaimCode(c.appUrl, APP_TEST_CODE)} target="_blank" rel="noreferrer">
                Open your app as a test tester
                <Icon name="external" size={15} />
              </a>
              <ul className="event-list" aria-live="polite">
                {link.events.map((e) => (
                  <li key={e.event}>
                    <Icon name={e.testedAt ? "checkCircle" : "clock"} size={18} className={e.testedAt ? "ok" : "wait"} />
                    <span className="grow">
                      <code>{e.event}</code>
                      <span className="small ink-2">{e.stepTitle}</span>
                    </span>
                    <span className="small muted">{e.testedAt ? `Tested ${fmtRelative(e.testedAt)}` : "Waiting for a test"}</span>
                  </li>
                ))}
              </ul>
            </div>
          </section>
        </div>

        <aside className="sticky-side stack stack-4">
          <Calls calls={link.calls} />
          <section className="card card-pad stack stack-3 explain">
            <h2 className="panel-label">Good to know</h2>
            <ul className="explain-list small ink-2">
              <li>
                Testers open your app with their code at the end of the address: <code>?proba=CODE</code>. Keep it with their session or account until they finish.
              </li>
              <li>Sending the same message twice is safe: a tester is paid once.</li>
              <li>Try again only when Proba answers 429 or 5xx, or does not answer. Any other answer says what to change.</li>
              <li>Send from your server, never from a page or an app on a phone, where anyone could read the key.</li>
              <li>Each message is good for {CONFIRM_TOLERANCE_S / 60} minutes, so your server's clock has to be right.</li>
            </ul>
          </section>
        </aside>
      </div>
    </div>
  );
}

/** The key is fetched when asked for, and gone from the page when it is hidden or left. */
function SigningKey({ c, made }: { c: BuilderCampaignDto; made: boolean }) {
  const [key, setKey] = useState<string | null>(null);
  const [shown, setShown] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [replacing, setReplacing] = useState(false);
  const toast = useToast();
  const live = c.status === "live" || c.status === "closing";

  async function load(replace: boolean) {
    setBusy(true);
    setError(null);
    try {
      setKey((await api.appKey(c.id, replace)).key);
      setShown(true);
      if (replace) {
        setReplacing(false);
        toast("New key made. The old one stopped working.", "lock");
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }
  const failed = error ? (
    <div className="form-error" role="alert">
      {error}
    </div>
  ) : null;

  return (
    <>
      <p className="small ink-2">
        Save it as <code>PROBA_APP_KEY</code> in your server's environment. Whoever has it can confirm steps and spend this campaign's budget, so keep it out of your code and off your pages.
      </p>
      {key ? (
        <div className="secret">
          <code aria-label="Signing key">{shown ? key : `${key.slice(0, key.lastIndexOf("_") + 1)}${"•".repeat(24)}`}</code>
          <CopyButton value={key} label="signing key" />
        </div>
      ) : null}
      <div className="row row-3">
        <button type="button" className={key ? "btn btn-sm" : "btn btn-primary"} disabled={busy} onClick={() => (key ? setShown((s) => !s) : void load(false))}>
          {busy && !replacing ? <span className="spinner" aria-hidden="true" /> : <Icon name="lock" size={16} />}
          {key ? (shown ? "Hide" : "Show") : made ? "Show the key" : "Make the key"}
        </button>
        {made || key ? (
          <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => setReplacing(true)}>
            <Icon name="refresh" size={16} />
            Replace it
          </button>
        ) : null}
      </div>
      {replacing ? null : failed}
      <Dialog
        open={replacing}
        onClose={() => !busy && setReplacing(false)}
        title="Replace the signing key?"
        actions={
          <>
            <button type="button" className="btn" onClick={() => setReplacing(false)} disabled={busy}>
              Keep this key
            </button>
            <button type="button" className="btn btn-danger-solid" onClick={() => void load(true)} disabled={busy}>
              {busy ? <span className="spinner" aria-hidden="true" /> : null}
              Make a new key
            </button>
          </>
        }
      >
        <ul className="explain-list ink-2">
          <li>The key you use now stops working at once.</li>
          <li>{live ? "Until your server has the new one, testers who finish are not confirmed. Have the change ready before you replace it." : "Send the tests again with the new key before you publish."}</li>
        </ul>
        {failed}
      </Dialog>
    </>
  );
}

function SendCode({ link }: { link: AppLinkDto }) {
  const [lang, setLang] = useState<Snippet>("node");
  const code = confirmSnippet(lang, link.url, link.events[0]!.event);
  return (
    <>
      <p className="small ink-2">Call it when the tester has done the step, with the code they arrived with and the name of the event.</p>
      <div className="code-box">
        <div className="code-box-head">
          <div className="seg" role="group" aria-label="Language">
            {SNIPPETS.map((s) => (
              <button key={s} type="button" className="seg-btn" aria-pressed={lang === s} onClick={() => setLang(s)}>
                {SNIPPET_LABELS[s]}
              </button>
            ))}
          </div>
          <CopyButton value={code} label="code" />
        </div>
        <pre tabIndex={0} aria-label={`${SNIPPET_LABELS[lang]} code`}>
          <code>{code}</code>
        </pre>
      </div>
      <dl className="dl">
        <dt>Address</dt>
        <dd className="row row-nowrap" style={{ gap: 4 }}>
          <span className="mono small" style={{ overflowWrap: "anywhere" }}>
            {link.url}
          </span>
          <CopyButton value={link.url} label="address" />
        </dd>
        <dt>{link.events.length === 1 ? "Event" : "Events"}</dt>
        <dd>
          {link.events.map((e, i) => (
            <span key={e.event}>
              {i ? ", " : null}
              <code>{e.event}</code>
            </span>
          ))}
        </dd>
      </dl>
    </>
  );
}

function Calls({ calls }: { calls: AppCallDto[] }) {
  return (
    <section className="card" aria-labelledby="calls-h">
      <div className="panel-head">
        <h2 id="calls-h" className="panel-label">
          Last messages
        </h2>
        <span className="row small ink-2 live-note">
          <span className="live-dot" aria-hidden="true" />
          Live
        </span>
      </div>
      {calls.length === 0 ? (
        <div className="panel-body small ink-2">Nothing has arrived yet. Every message from your app shows up here at once, also the ones Proba turns away, with the reason.</div>
      ) : (
        <ul className="call-list" aria-live="polite">
          {calls.map((x) => (
            <li key={`${x.at} ${x.result} ${x.code}`}>
              <Icon name={x.ok ? "check" : "alert"} size={16} className={x.ok ? "ok" : "bad"} />
              <div className="grow">
                <div className="call-what">
                  {x.event ? <code>{x.event}</code> : <span className="strong">Not signed right</span>}
                  {x.code ? <span className="mono small ink-2">{x.code}</span> : null}
                </div>
                <div className="small ink-2">{x.message}</div>
                <div className="xsmall muted">{fmtRelative(x.at)}</div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
