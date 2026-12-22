/**
 * The ways into Proba with a passkey, shaped by what this browser can do (auth/browser.ts): on this device, with the
 * user's phone, or by opening the page in a full browser. Used by sign-up, sign-in and wallet unlock.
 */
import { useAuth } from "../auth/AuthProvider";
import { fullBrowserLink, onHandheld, passkeyRoute, type PasskeySupport } from "../auth/browser";
import { passkeyClosed, passkeyErrorDetail, passkeyErrorMessage, passkeyRefused, type PasskeyVia } from "../auth/ceremony";
import { errorCode } from "../api/errors";
import { NET, OTHER_NETWORK, OTHER_NETWORK_URL, RULES } from "../lib/network";
import { useCopy } from "./Copy";
import { Dialog } from "./Dialog";
import { Icon } from "./Icon";
import { Banner } from "./States";

const OLD_SITE_URL = import.meta.env.VITE_PROBA_OLD_SITE_URL || null;
const handheld = (s: PasskeySupport | null) => s?.os === "ios" || s?.os === "android";

function CopyLink({ primary = false }: { primary?: boolean }) {
  const [copied, copy] = useCopy();
  return (
    <button type="button" className={`btn btn-block${primary ? " btn-primary btn-lg" : ""}`} onClick={() => copy(location.href)}>
      <Icon name={copied ? "check" : "copy"} size={18} />
      <span aria-live="polite">{copied ? "Link copied" : "Copy this page's link"}</span>
    </button>
  );
}

/** Shown instead of the form when this browser cannot do it: an app's built-in browser, or one without passkeys. */
export function LeaveBrowser({ support, onStay }: { support: PasskeySupport; onStay?: () => void }) {
  const inApp = support.inApp;
  const open = inApp ? fullBrowserLink(support.os, location.href) : null;
  const browser = support.os === "ios" ? "Safari" : support.os === "android" ? "Chrome" : "Chrome, Edge or Safari";
  return (
    <div className="stack stack-4">
      <Banner tone="info" icon="external" title={inApp ? `Open Proba in ${browser} to continue` : "This browser cannot use passkeys"}>
        {inApp
          ? `You are in ${inApp === "this app" ? "an app's" : `${inApp}'s`} built-in browser. Passkeys and your wallet need your phone's own browser, so continue there. This page opens where you left off.`
          : `Proba signs you in with a passkey instead of a password. Open this page in an up-to-date ${browser}.`}
      </Banner>
      {open ? (
        <a className="btn btn-primary btn-lg btn-block" href={open.href}>
          <Icon name="external" size={18} />
          {open.label}
        </a>
      ) : null}
      <CopyLink primary={!open} />
      {open ? <p className="small ink-2">If nothing opens, use the menu at the top or bottom of the screen and choose "Open in browser", or paste the link into {browser}.</p> : null}
      {inApp && support.webauthn && onStay ? (
        <button type="button" className="btn btn-ghost btn-sm" onClick={onStay}>
          Try here anyway
        </button>
      ) : null}
    </div>
  );
}

/** Mainnet rules, before the click: this browser cannot derive a wallet from any passkey. */
export function BrowserWalletNote({ support }: { support: PasskeySupport | null }) {
  if (RULES !== "mainnet" || support?.prf !== false) return null;
  return (
    <Banner tone="warn" title="This browser cannot open a mainnet wallet">
      Your wallet's keys come from your passkey, and this browser version does not pass them on. Update it, or open Proba in the current Chrome, Edge, Firefox or Safari.
    </Banner>
  );
}

/** The passkey buttons: the route most likely to work here first, the other one under it. */
export function PasskeyButtons({ support, busy, label, submit = false, onGo }: { support: PasskeySupport | null; busy: boolean; label: string; submit?: boolean; onGo: (via: PasskeyVia) => void }) {
  const phoneFirst = support !== null && passkeyRoute(support) === "phone";
  const offerPhone = !phoneFirst && support !== null && support.phone !== false && !handheld(support);
  const main = busy ? "Waiting for your passkey" : phoneFirst ? "Continue with my phone" : label;
  return (
    <div className="stack stack-3">
      {phoneFirst ? (
        <p className="small ink-2">This computer has no fingerprint, face or PIN sign-in turned on, so your phone holds the passkey. {PHONE_HOW}</p>
      ) : null}
      {handheld(support) && support?.platformAuthenticator === false ? (
        <Banner tone="warn" icon="lock" title="Turn on a screen lock first">
          A passkey needs one: set a PIN, fingerprint or face unlock in your phone's settings, then come back.
        </Banner>
      ) : null}
      <button type={submit ? "submit" : "button"} className="btn btn-primary btn-lg btn-block" disabled={busy} onClick={submit ? undefined : () => onGo(phoneFirst ? "phone" : "device")}>
        {busy ? <span className="spinner" aria-hidden="true" /> : <Icon name={phoneFirst ? "phone" : "fingerprint"} size={20} />}
        {main}
      </button>
      {offerPhone ? (
        <button type="button" className="btn btn-block" disabled={busy} onClick={() => onGo("phone")}>
          <Icon name="phone" size={18} />
          Use my phone instead
        </button>
      ) : null}
      {phoneFirst ? (
        <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => onGo("device")}>
          Use this computer or a security key
        </button>
      ) : null}
    </div>
  );
}

const PHONE_HOW = "Your browser shows a QR code: scan it with your phone's camera and confirm there. Bluetooth must be on on both.";

/** What went wrong with a passkey, and the way round it. */
export function PasskeyProblem({ error, signingIn = false }: { error: unknown; signingIn?: boolean }) {
  const detail = passkeyErrorDetail(error);
  const wrongSite = signingIn && (passkeyClosed(error) || errorCode(error) === "unknown_passkey");
  return (
    <div className="stack stack-3">
      <div className="form-error" role="alert">
        {passkeyErrorMessage(error)}
      </div>
      {passkeyRefused(error) && !onHandheld() ? <p className="small ink-2">{PHONE_HOW}</p> : null}
      {detail ? <p className="xsmall muted mono passkey-detail">Browser said: {detail}</p> : null}
      {wrongSite ? (
        <Banner tone="info" icon="key" title="No passkey offered, or not the right one?">
          <SiteHint />
        </Banner>
      ) : null}
    </div>
  );
}

/** A passkey belongs to one site: say which one this is, and link the others a user may have signed up on. */
export function SiteHint() {
  const old = OLD_SITE_URL && new URL(OLD_SITE_URL).host !== location.host ? OLD_SITE_URL : null;
  return (
    <>
      Each Proba site has its own accounts and passkeys, and this is <strong>{location.host}</strong> ({NET.label.toLowerCase()}).
      {OTHER_NETWORK_URL ? (
        <>
          {" "}
          Signed up on {OTHER_NETWORK}? <a href={`${OTHER_NETWORK_URL}/signin`}>Sign in there</a>.
        </>
      ) : null}
      {old ? (
        <>
          {" "}
          Used the earlier address? <a href={`${old}/signin`}>Sign in at {new URL(old).host}</a>.
        </>
      ) : null}
    </>
  );
}

/** Mounted once in the shell: an unlock that did not work says why and offers this device again, or the phone. */
export function UnlockProblem() {
  const { unlockError, dismissUnlockError, unlockWallet } = useAuth();
  return (
    <Dialog
      open={Boolean(unlockError)}
      onClose={dismissUnlockError}
      title="Your wallet is still locked"
      actions={
        <>
          <button type="button" className="btn btn-ghost" onClick={dismissUnlockError}>
            Not now
          </button>
          {onHandheld() ? null : (
            <button type="button" className="btn" onClick={() => void unlockWallet("phone")}>
              <Icon name="phone" size={18} />
              Use my phone
            </button>
          )}
          <button type="button" className="btn btn-primary" onClick={() => void unlockWallet("device")}>
            Try again
          </button>
        </>
      }
    >
      {unlockError ? <PasskeyProblem error={unlockError} /> : null}
      <p className="small ink-2">Unlock with the passkey you signed up with.{onHandheld() ? "" : ' If it is on your phone, choose "Use my phone" and scan the QR code.'} Payouts wait for you meanwhile.</p>
    </Dialog>
  );
}
