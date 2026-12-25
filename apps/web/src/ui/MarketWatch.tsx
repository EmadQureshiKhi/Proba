/** On Find campaigns: hear about new ones that match the filters in use. It rests on the reminders of this browser. */
import { MarketFilters, type MarketWatchDto, type TagDto } from "@proba/shared";
import { useEffect, useState } from "react";
import { Link, useLocation } from "react-router";
import { marketWatch as api } from "../api/endpoints";
import { errorMessage } from "../api/errors";
import { useAuth } from "../auth/AuthProvider";
import { sameWatch, watchWords } from "../lib/marketWatch";
import { Icon } from "./Icon";
import { REMINDER_HELP, useReminders } from "./Reminders";
import { useToast } from "./Toast";

export function MarketWatch({ params, tags, prominent = false }: { params: URLSearchParams; tags: readonly TagDto[]; prominent?: boolean }) {
  const { me } = useAuth();
  const loc = useLocation();
  const toast = useToast();
  const { state, busy, error, run } = useReminders();
  const [watch, setWatch] = useState<MarketWatchDto["watch"] | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [asked, setAsked] = useState(false);
  const tester = me?.account.role === "tester";
  const id = me?.account.id;
  useEffect(() => {
    if (!tester) return;
    let gone = false;
    api.get().then(
      (r) => !gone && setWatch(r.watch),
      () => !gone && setWatch(null),
    );
    return () => {
      gone = true;
    };
  }, [tester, id]);

  const button = `btn${prominent ? " btn-primary" : " btn-sm"}`;
  if (me && !tester) return null;
  if (!me)
    return (
      <Link className={button} to={`/signin?next=${encodeURIComponent(loc.pathname + loc.search)}`}>
        <Icon name="bell" size={prominent ? 16 : 15} />
        Tell me about new ones
      </Link>
    );
  if (watch === undefined || state === null || state === "unavailable") return null;

  const now = MarketFilters.parse(Object.fromEntries(params));
  async function change(act: () => Promise<MarketWatchDto>, done: string) {
    setSaving(true);
    setProblem(null);
    try {
      setWatch((await act()).watch);
      toast(done, "bell");
    } catch (err) {
      setProblem(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }
  const save = () => change(() => api.set(now), `You will hear about ${watchWords(now, tags)}.`);
  async function start() {
    setAsked(true);
    // Nothing to ask this browser: the help below says what to do instead.
    if (blocked) return;
    if (state !== "on" && !(await run("on"))) return;
    await save();
  }
  const waiting = saving || busy !== null;
  const spin = waiting ? <span className="spinner" aria-hidden="true" /> : <Icon name="bell" size={prominent ? 16 : 15} />;
  const blocked = state === "denied" || state === "apple_mobile" || state === "unsupported" ? state : null;
  const wrong = problem ?? error;

  return (
    <div className={`market-watch${prominent ? " is-prominent" : ""}`}>
      {watch && state === "on" ? (
        <p className="small ink-2 market-watch-on">
          <Icon name="bell" size={15} />
          <span>You hear about {watchWords(watch.filters, tags)}.</span>
          {sameWatch(watch.filters, now) ? null : (
            <button type="button" className="link-btn" disabled={waiting} onClick={() => void save()}>
              Use these filters
            </button>
          )}
          <button type="button" className="link-btn" disabled={waiting} onClick={() => void change(api.stop, "You hear about new campaigns no more.")}>
            Stop
          </button>
        </p>
      ) : (
        <button type="button" className={button} disabled={waiting} onClick={() => void start()}>
          {spin}
          {watch ? "Turn on in this browser" : "Tell me about new ones"}
        </button>
      )}
      {asked && blocked ? <p className="small ink-2 market-watch-help">{REMINDER_HELP[blocked]}</p> : null}
      {wrong ? (
        <p className="form-error" role="alert">
          {wrong}
        </p>
      ) : null}
    </div>
  );
}
