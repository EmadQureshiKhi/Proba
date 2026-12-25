/** A tester's way through a closed test on Google Play: their Google account, the test's link, and what keeps their place. */
import { PLAY_DAYS, PlayEmailBody, type PlayPlaceDto, type PublicCampaignDto } from "@proba/shared";
import { useState, type FormEvent } from "react";
import { tester } from "../../api/endpoints";
import { errorMessage } from "../../api/errors";
import { fmtWhen } from "../../lib/format";
import { deviceKind } from "../../lib/recorder";
import { Field } from "../../ui/Field";
import { Icon } from "../../ui/Icon";
import { ReminderOffer } from "../../ui/Reminders";
import { useToast } from "../../ui/Toast";

const iPhone = () => /iPhone|iPad|iPod/.test(navigator.userAgent);

export function PlayNote({ c, play, onChange }: { c: PublicCampaignDto; play: PlayPlaceDto; onChange: () => Promise<void> | void }) {
  const [editing, setEditing] = useState(false);
  if (c.status !== "live") return null;
  // Nothing here to do for them: the steps, and the note about the builder, say why.
  if (play.shut || (c.place?.state === "blocked" && play.state !== "testing" && play.state !== "done")) return null;
  if (play.state === "needs_email" || editing) {
    return (
      <section className="card card-pad play-tester" aria-label="Your Google account">
        <EmailForm c={c} play={play} onDone={async () => (setEditing(false), await onChange())} onCancel={editing ? () => setEditing(false) : undefined} />
      </section>
    );
  }
  const change = play.canChangeEmail ? (
    <button type="button" className="link-btn small play-change" onClick={() => setEditing(true)}>
      Use another account
    </button>
  ) : null;
  const kept = play.keptUntil && !c.pause ? play.keptUntil : null;
  if (play.state === "to_add") {
    return (
      <div className="stack stack-3">
        <section className="card card-pad play-tester stack stack-2">
          <p className="row strong">
            <Icon name="clock" size={17} />
            {c.builderName} has to add you to the test
          </p>
          <p className="small ink-2">
            They have your Google account <span className="mono play-email">{play.email}</span>. Your place is yours while you wait, and your first step opens as soon as you are on the list.
          </p>
          {change}
        </section>
        <ReminderOffer title="Know when you can start">Proba tells you as soon as {c.builderName} has added you.</ReminderOffer>
      </div>
    );
  }
  if (play.state === "invited") {
    return (
      <section className="card card-pad play-tester stack stack-3">
        <p className="row strong">
          <Icon name="checkCircle" size={17} className="ok-icon" />
          You are on the test's list
        </p>
        <p className="small ink-2">
          On your Android phone, signed in as <span className="mono play-email">{play.email}</span>, open the test and tap "Become a tester". Then install the app from the link on that page.
        </p>
        <div className="row">
          <a href={play.link} target="_blank" rel="noreferrer" className={`btn btn-sm${deviceKind() === "phone" ? " btn-primary" : ""}`}>
            Open the test
            <Icon name="external" size={15} />
          </a>
          {kept ? <span className="small ink-2">Hand in the first step by {fmtWhen(kept)} to keep your place.</span> : null}
          {change}
        </div>
        <p className="xsmall muted">Google can take a few minutes to let a new tester in. If the page says the app is not available, check which account your phone uses in the Play Store, then try again a little later.</p>
      </section>
    );
  }
  return (
    <p className="small ink-2 place-note">
      <Icon name={play.state === "done" ? "checkCircle" : "calendar"} size={15} className={play.state === "done" ? "ok-icon" : undefined} />
      <span>
        {play.state === "done"
          ? `You did your ${PLAY_DAYS} days. Please stay in the test, with the app installed, until the campaign closes.`
          : `Google counts days in a row, so open the app every day and stay in the test.${kept ? (Date.parse(kept) > Date.now() ? ` Your place is kept until ${fmtWhen(kept)}: hand in today's step before then.` : " Somebody else can take your place now: hand in today's step to keep it.") : ""}`}
      </span>
    </p>
  );
}

function EmailForm({ c, play, onDone, onCancel }: { c: PublicCampaignDto; play: PlayPlaceDto; onDone: () => Promise<void>; onCancel?: () => void }) {
  const [email, setEmail] = useState(play.email ?? "");
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  async function save(e: FormEvent) {
    e.preventDefault();
    const parsed = PlayEmailBody.safeParse({ email });
    if (!parsed.success) {
      setError(parsed.error.issues[0]!.message);
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      await tester.playEmail(c.id, parsed.data.email);
      toast(`${c.builderName} can add you now.`, "check");
      await onDone();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <form className="stack stack-3" onSubmit={(e) => void save(e)} noValidate>
      <Field label="Which Google account does your Android phone use?" hint={`${c.builderName} adds it to the closed test. Nobody else sees it, and it is deleted with your place, or 30 days after the campaign closes.`} error={error}>
        <input className="input" type="email" inputMode="email" autoComplete="email" autoCapitalize="off" spellCheck={false} placeholder="name@gmail.com" maxLength={254} value={email} onChange={(e) => setEmail(e.target.value)} />
      </Field>
      <div className="row">
        <button type="submit" className="btn btn-primary btn-sm" disabled={busy}>
          {busy ? <span className="spinner" aria-hidden="true" /> : null}
          {play.email ? "Save" : "Ask to be added"}
        </button>
        {onCancel ? (
          <button type="button" className="btn btn-sm" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
        ) : null}
        {!onCancel && play.keptUntil && !c.pause ? <span className="small ink-2">Your place is kept until {fmtWhen(play.keptUntil)}.</span> : null}
      </div>
      <p className="xsmall muted">
        {iPhone() ? "This test needs an Android phone: an iPhone cannot install the app." : "You find it on your phone in the Play Store: tap your picture at the top."}
      </p>
    </form>
  );
}
