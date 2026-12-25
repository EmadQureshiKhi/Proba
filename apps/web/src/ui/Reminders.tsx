/** Turning browser notifications on: the card in Settings, and a short offer where one would help. */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { useNavigate } from "react-router";
import { push as api } from "../api/endpoints";
import { useAuth } from "../auth/AuthProvider";
import { keepOn, reminderError, reminderState, turnOff, turnOn, type ReminderState } from "../lib/reminders";
import { Icon } from "./Icon";
import { Banner } from "./States";
import { useToast } from "./Toast";

export function useReminders() {
  const { me } = useAuth();
  const id = me?.account.id;
  const [state, setState] = useState<ReminderState | null>(null);
  const [busy, setBusy] = useState<"on" | "off" | "test" | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!id) return;
    let gone = false;
    const look = () => void reminderState(id).then((s) => !gone && setState(s));
    look();
    // The permission is changed in the browser's own settings, on another page.
    document.addEventListener("visibilitychange", look);
    return () => {
      gone = true;
      document.removeEventListener("visibilitychange", look);
    };
  }, [id]);
  const run = useCallback(
    async (what: "on" | "off" | "test") => {
      if (!id) return false;
      setBusy(what);
      setError(null);
      try {
        if (what === "on") {
          const next = await turnOn(id);
          setState(next);
          return next === "on";
        }
        if (what === "off") {
          await turnOff();
          setState("off");
        } else await api.test();
        return true;
      } catch (err) {
        setError(reminderError(err));
        return false;
      } finally {
        setBusy(null);
      }
    },
    [id],
  );
  return { state, busy, error, run };
}

const WHAT = {
  builder: "When a step waits for your decision, testers say your app isn't working, your wallet is needed, or a campaign is about to end.",
  tester: "When money waits for your wallet, the time of a step is nearly over, a step was not approved, a new day opens, or a campaign opens that you asked to hear about.",
  operator: "When an appeal or an alert waits for you.",
} as const;

export function RemindersCard() {
  const { me } = useAuth();
  const { state, busy, error, run } = useReminders();
  const toast = useToast();
  if (!me || state === "unavailable") return null;
  const spin = <span className="spinner" aria-hidden="true" />;
  return (
    <section className="stack stack-3" aria-labelledby="rem-h" id="reminders">
      <h2 id="rem-h" className="section-title">
        Reminders
      </h2>
      <div className="card settings-card stack stack-4">
        <div className="reminder-row">
          <span className="step-icon lg" aria-hidden="true">
            <Icon name="bell" size={20} />
          </span>
          <div className="grow stack stack-1">
            <span className="strong">
              Notifications in this browser
              {state === "on" ? <span className="badge badge-paid badge-dot reminder-on">On</span> : null}
            </span>
            <span className="small ink-2">{WHAT[me.account.role]}</span>
          </div>
          {state === "on" ? (
            <div className="row row-nowrap reminder-actions">
              <button type="button" className="btn btn-sm" disabled={busy !== null} onClick={() => void run("test").then((ok) => ok && toast("Sent. It shows in a moment.", "bell"))}>
                {busy === "test" ? spin : null}
                Send a test
              </button>
              <button type="button" className="btn btn-sm btn-ghost" disabled={busy !== null} onClick={() => void run("off")}>
                {busy === "off" ? spin : null}
                Turn off
              </button>
            </div>
          ) : state === "off" ? (
            <div className="reminder-actions">
              <button type="button" className="btn btn-primary btn-sm" disabled={busy !== null} onClick={() => void run("on").then((ok) => ok && toast("Reminders are on in this browser.", "bell"))}>
                {busy === "on" ? spin : null}
                Turn on
              </button>
            </div>
          ) : null}
        </div>
        {state && state !== "on" && state !== "off" ? <Help>{REMINDER_HELP[state]}</Help> : null}
        {error ? (
          <div className="form-error" role="alert">
            {error}
          </div>
        ) : null}
      </div>
    </section>
  );
}

const Help = ({ children }: { children: ReactNode }) => <p className="small ink-2 reminder-help">{children}</p>;

export const REMINDER_HELP: Record<Exclude<ReminderState, "on" | "off" | "unavailable">, ReactNode> = {
  denied: (
    <>
      <strong>Your browser blocks notifications from Proba.</strong> Click the icon beside the web address, set Notifications to Allow, then come back to this page.
    </>
  ),
  apple_mobile: "On an iPhone or iPad, browsers do not take notifications from a web page. Sign in to Proba on your computer or an Android phone and turn them on there.",
  unsupported: "This browser takes no notifications. Open Proba in Chrome, Edge, Firefox or Safari on a computer, or in Chrome on an Android phone, and turn them on there.",
};

/** On the operators' page: alerts are worth something only when they reach somebody. `browsers`: how many take them now. */
export function OperatorAlerts({ browsers }: { browsers: number }) {
  const { state, busy, error, run } = useReminders();
  const toast = useToast();
  // On an iPhone notifications exist only for a page on the Home Screen, and that takes this file. Only here: testers and
  // builders keep a wallet in their browser, and a page on the Home Screen would not have it.
  useEffect(() => {
    const link = Object.assign(document.createElement("link"), { rel: "manifest", href: "/ops.webmanifest" });
    document.head.append(link);
    return () => link.remove();
  }, []);
  if (!state || state === "on" || state === "unavailable") return null;
  const nobody = browsers === 0;
  return (
    <Banner
      tone={nobody ? "warn" : "neutral"}
      icon="bell"
      title={nobody ? "Alerts reach nobody yet" : "Get alerts in this browser too"}
      actions={
        state === "off" ? (
          <button type="button" className={`btn btn-sm${nobody ? " btn-primary" : ""}`} disabled={busy !== null} onClick={() => void run("on").then((ok) => ok && toast("Alerts are on in this browser.", "bell"))}>
            {busy ? <span className="spinner" aria-hidden="true" /> : null}
            Turn on alerts
          </button>
        ) : undefined
      }
    >
      {state === "apple_mobile"
        ? "On this iPhone or iPad: open the Share menu, choose Add to Home Screen, open Proba from there, sign in, and turn alerts on."
        : state === "off"
          ? "Turn them on here, and in Chrome on your phone, to hear about a problem when it starts."
          : REMINDER_HELP[state]}
      {error ? <span className="form-error">{error}</span> : null}
    </Banner>
  );
}

/** "Not now" is respected for two weeks. */
const LATER = "proba.reminders.later";
const LATER_MS = 14 * 86_400_000;
const saidLater = () => {
  try {
    return Date.now() - Number(localStorage.getItem(LATER) ?? 0) < LATER_MS;
  } catch {
    return false;
  }
};

/** Offered where somebody is about to wait. Nothing is shown where it is on, blocked, impossible or was put off. */
export function ReminderOffer({ title, children }: { title: string; children: ReactNode }) {
  const { state, busy, error, run } = useReminders();
  const toast = useToast();
  const [later, setLater] = useState(saidLater);
  if (state !== "off" || later) return null;
  return (
    <section className="card reminder-offer" aria-label="Reminders">
      <span className="step-icon lg" aria-hidden="true">
        <Icon name="bell" size={20} />
      </span>
      <div className="grow stack stack-1">
        <span className="strong">{title}</span>
        <span className="small ink-2">{children}</span>
        {error ? <span className="form-error">{error}</span> : null}
      </div>
      <div className="row row-nowrap reminder-actions">
        <button type="button" className="btn btn-sm btn-primary" disabled={busy !== null} onClick={() => void run("on").then((ok) => ok && toast("Reminders are on in this browser.", "bell"))}>
          {busy ? <span className="spinner" aria-hidden="true" /> : null}
          Turn on reminders
        </button>
        <button
          type="button"
          className="btn btn-sm btn-ghost"
          onClick={() => {
            try {
              localStorage.setItem(LATER, String(Date.now()));
            } catch {
              // It goes away for this visit at least.
            }
            setLater(true);
          }}
        >
          Not now
        </button>
      </div>
    </section>
  );
}

/** Mounted once: keeps this browser connected, and opens the page a notification was about. */
export function ReminderEffects() {
  const { me } = useAuth();
  const navigate = useNavigate();
  const id = me?.account.id;
  useEffect(() => {
    if (id) void keepOn(id);
  }, [id]);
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    const onMessage = (e: MessageEvent) => {
      const m = e.data as { type?: string; url?: string } | null;
      if (m?.type === "proba.open" && typeof m.url === "string" && m.url.startsWith("/")) void navigate(m.url);
    };
    navigator.serviceWorker.addEventListener("message", onMessage);
    return () => navigator.serviceWorker.removeEventListener("message", onMessage);
  }, [navigate]);
  return null;
}
