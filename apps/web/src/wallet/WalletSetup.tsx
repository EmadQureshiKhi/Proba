import { useRef, useState } from "react";
import { useAuth } from "../auth/AuthProvider";
import { onHandheld } from "../auth/browser";
import { Icon } from "../ui/Icon";
import { Banner } from "../ui/States";
import { NoPrfHelp } from "../ui/PasskeyHelp";
import { Dialog } from "../ui/Dialog";
import { SETUP_STEPS, setupIndex } from "./phases";
import { useWallet } from "./WalletProvider";
import { explorerTxUrl } from "@proba/shared";
import { NETWORK, RULES, UNIT } from "../lib/network";
import { HashFull } from "../ui/Copy";
import { fmtCkb } from "../lib/format";
import { errorMessage } from "../api/errors";
import { ApiCallError } from "../api/client";
import type { ComingBack } from "./controller";

/**
 * Offered only when the browser node cannot run here (no WebAssembly threads) or failed, or when the server
 * retired this browser's node. Custodial wording is explicit: Proba holds the balance.
 */
export function WalletAlternatives() {
  const { state, mode } = useWallet();
  const { walletIssue, useCustodialWallet, setUpNewWallet, unlockWallet } = useAuth();
  const [busy, setBusy] = useState(false);
  if (walletIssue === "retired") {
    return (
      <Banner
        tone="warn"
        icon="refresh"
        title="This browser's wallet was replaced"
        actions={
          <button type="button" className="btn btn-sm" onClick={setUpNewWallet}>
            Set up a new wallet
          </button>
        }
      >
        Your account now uses a newer wallet, so this one stopped. Set up a new wallet here and payouts queued for you come to it.
      </Banner>
    );
  }
  if (walletIssue === "other_wallet") {
    return (
      <Banner
        tone="warn"
        icon="lock"
        title="Your passkey opened a different wallet"
        actions={
          <>
            {onHandheld() ? null : (
              <button type="button" className="btn btn-sm" onClick={() => void unlockWallet("phone")}>
                Unlock with my phone
              </button>
            )}
            <button type="button" className="btn btn-sm" onClick={() => void unlockWallet("device")}>
              Unlock on this device
            </button>
          </>
        }
      >
        Your wallet and its balance are untouched. Some phones give a passkey a different key when it is used by QR code than on the phone itself, so unlock it the same way you signed up.
      </Banner>
    );
  }
  if (walletIssue === "no_prf") {
    return <NoPrfHelp mainnet />;
  }
  // Mainnet rules never offer a custodial wallet: Proba would hold people's money.
  const offer = RULES !== "mainnet" && mode !== "custodial" && (walletIssue === "unsupported" || state.phase === "error");
  if (!offer) return null;
  return (
    <div className="custodial-offer">
      <div className="stack stack-2">
        <div className="row">
          <Icon name="wallet" size={18} />
          <strong>{walletIssue === "unsupported" ? "This browser cannot run the in-browser wallet" : "Use a custodial wallet instead"}</strong>
        </div>
        <p className="small ink-2">
          {walletIssue === "unsupported" ? "It lacks the WebAssembly threads the Fiber node needs. " : "Your own wallet could not finish setting up. "}
          Proba can hold your balance for you instead. That is a <strong>custodial</strong> wallet: Proba holds the money, it is labelled custodial everywhere, and you can switch back to your own wallet on a computer.
        </p>
      </div>
      <div>
        <button
          type="button"
          className="btn"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void useCustodialWallet().finally(() => setBusy(false));
          }}
        >
          {busy ? <span className="spinner" aria-hidden="true" /> : null}
          Use a custodial wallet
        </button>
      </div>
    </div>
  );
}

/** The wallet setup indicator: five rows, the active one with its live detail line. */
export function WalletSetup({ compact = false, depositTarget }: { compact?: boolean; depositTarget?: bigint }) {
  const { state, mode } = useWallet();
  const { unlockWallet, walletIssue } = useAuth();
  // On an error, keep the steps that finished ticked and mark the one that stopped.
  const lastIdx = useRef(0);
  const live = setupIndex(state.phase);
  if (live >= 0) lastIdx.current = live;
  const failed = state.phase === "error";
  const idx = failed ? lastIdx.current : live;
  if (walletIssue) return <WalletAlternatives />;
  const done = idx >= SETUP_STEPS.length;
  const pct = done ? 100 : idx < 0 ? 0 : Math.round(((idx + 0.5) / SETUP_STEPS.length) * 100);

  if (state.phase === "locked") {
    return (
      <Banner
        tone="info"
        icon="lock"
        title="Your wallet is locked on this device"
        actions={
          <button type="button" className="btn btn-sm" onClick={() => void unlockWallet()}>
            Unlock wallet
          </button>
        }
      >
        Unlock it with your passkey to receive payouts. Approved steps wait for you meanwhile.
      </Banner>
    );
  }
  if (state.phase === "other_device") {
    return (
      <Banner
        tone="warn"
        icon="phone"
        title="Your wallet is open on another device"
        actions={
          <button type="button" className="btn btn-sm" onClick={() => void unlockWallet()}>
            Use it here
          </button>
        }
      >
        A mainnet wallet runs on one device at a time, so its channel never splits in two. Close Proba on the other device; this one takes over by itself about 90 seconds later.
      </Banner>
    );
  }
  if (state.phase === "lost_channel") {
    return <LostChannelCard />;
  }
  if (state.phase === "restoring") {
    return <ComingBackCard />;
  }
  if (state.phase === "awaiting_approval") {
    return (
      <Banner tone="success" icon="checkCircle" title="Your wallet is ready to earn">
        Do steps now; you need no money to start. Your first 262 CKB of approved earnings are paid on chain to your wallet as its deposit, which opens its payment channel; everything after that is paid over Fiber in about a second. The deposit is your own earnings and comes back to you when you cash out.
      </Banner>
    );
  }
  if (state.phase === "awaiting_deposit") {
    return <DepositCard compact={compact} target={depositTarget} />;
  }
  if (state.phase === "other_tab") {
    // The app-wide strip already says so; the compact row would only repeat it.
    if (compact) return null;
    return (
      <Banner tone="warn" icon="tabs" title="Proba is open in another tab">
        Your wallet runs there. Close that tab and it opens here by itself.
      </Banner>
    );
  }

  if (compact) {
    // A setup that stopped is the app-wide strip's to tell, with its Retry button: nothing is in progress here.
    if (done || failed) return null;
    const row = SETUP_STEPS[Math.max(0, idx)]!;
    return (
      <div className="wallet-compact" role="status" aria-live="polite">
        <div className="row row-between row-nowrap">
          <span className="row row-nowrap small">
            <span className="spinner" aria-hidden="true" />
            <span>
              <strong>{state.reopening ? "New payment channel:" : "Wallet setting up:"}</strong> {row.short}
            </span>
          </span>
          <span className="xsmall muted nowrap">
            {Math.max(1, idx + 1)} of {SETUP_STEPS.length}
          </span>
        </div>
        <div className="progress" aria-hidden="true">
          <span style={{ width: `${pct}%` }} />
        </div>
        <p className="xsmall ink-2">You can start a step now. Payouts wait until the channel is open.</p>
      </div>
    );
  }

  return (
    <div className="wallet-setup" role="status" aria-live="polite">
      <div className="row row-between">
        <h2 className="h-card">{done ? "Your wallet is ready" : state.reopening ? "Opening a new payment channel" : "Setting up your wallet"}</h2>
        {done ? (
          <span className="badge badge-paid badge-dot">Ready</span>
        ) : failed ? null : (
          <span className="small muted">About 2 minutes</span>
        )}
      </div>
      <div className="progress" aria-hidden="true">
        <span style={{ width: `${pct}%` }} />
      </div>
      <ol className="steps-progress">
        {SETUP_STEPS.map((s, i) => {
          const status = i < idx || done ? "done" : i === idx ? (failed ? "failed" : "active") : "pending";
          return (
            <li key={s.key} className={status} aria-current={status === "active" ? "step" : undefined}>
              <span className="sp-dot" aria-hidden="true">
                {status === "done" ? <Icon name="check" size={14} strokeWidth={2.5} /> : status === "active" ? <span className="sp-pulse" /> : status === "failed" ? <Icon name="alert" size={14} strokeWidth={2.5} /> : i + 1}
              </span>
              <div>
                <div className="sp-title">
                  {s.title}
                  <span className="visually-hidden">{status === "done" ? " (done)" : status === "active" ? " (in progress)" : status === "failed" ? " (stopped)" : ""}</span>
                </div>
                {status === "active" ? <div className="sp-detail">{state.detail ?? s.detail}</div> : null}
                {s.key === "fund" && state.sponsorTxHash && status !== "pending" ? (
                  <a className="xsmall" href={explorerTxUrl(NETWORK, state.sponsorTxHash)} target="_blank" rel="noreferrer">
                    Sponsor transaction <Icon name="external" size={12} style={{ display: "inline", verticalAlign: "-1px" }} />
                  </a>
                ) : null}
              </div>
            </li>
          );
        })}
      </ol>
      {state.deviceKey ? (
        <p className="device-key-note small">
          <Icon name="key" size={16} />
          <span>
            <strong>Wallet key kept in this browser.</strong> Your passkey cannot derive one here, so clearing this browser's data loses this wallet. Cash out first, or sign up again with a passkey saved to Google Password Manager, or to iCloud Keychain on iOS 18.4 or macOS 15.4.
          </span>
        </p>
      ) : null}
      {mode === "custodial" ? (
        <p className="device-key-note small">
          <Icon name="wallet" size={16} />
          <span>
            <strong>Custodial wallet.</strong> Proba holds this balance for you on its own node.
          </span>
        </p>
      ) : null}
      {state.phase === "error" ? (
        <Banner tone="danger" title="Setup stopped">
          {state.error ?? "Your wallet stopped before it was ready. Reload Proba to try again."}
        </Banner>
      ) : null}
      <WalletAlternatives />
    </div>
  );
}

/** Mainnet rules: the wallet's own address, what to send, and what has arrived; the channel opens by itself. */
/** `target`: what the screen showing this knows it needs at the address (a campaign's budget), if more. */
function DepositCard({ compact, target }: { compact: boolean; target?: bigint }) {
  const { state } = useWallet();
  const asked = state.depositNeededShannons ?? 0n;
  const needed = target !== undefined && target > asked ? target : asked;
  const have = state.onChainShannons ?? 0n;
  const missing = needed > have ? needed - have : 0n;
  return (
    <Banner tone="info" icon="wallet" title="Send CKB to your wallet to open its channel">
      <div className="stack stack-2">
        <span>
          Send at least <strong>{fmtCkb(missing)} {UNIT}</strong> to your wallet's own address, from an exchange or another wallet. Your channel to Proba's hub opens by itself once it arrives (about a minute), and the CKB stays yours.
        </span>
        {state.ckbAddress ? (
          <span className="stack stack-1 small" style={{ minWidth: 0 }}>
            <span className="muted">Your wallet's address</span>
            <HashFull value={state.ckbAddress} label="wallet address" />
          </span>
        ) : null}
        {!compact ? (
          <span className="xsmall muted">
            At the address now: {fmtCkb(have)} {UNIT}. Needed: {fmtCkb(needed)} {UNIT}.
          </span>
        ) : null}
      </div>
    </Banner>
  );
}

/**
 * Mainnet rules: the hub has an open channel with this wallet, but this browser has no data for it (site data was
 * cleared, or the wallet ran on another device). Fiber keeps a channel's signing keys in the browser that opened it;
 * Proba keeps an encrypted backup of them that only the wallet's passkey opens. With a backup the balance comes back
 * on chain; without one (a channel from before backups) the owner may only start over, leaving that balance locked.
 * Either way it closes the channel, so it needs the owner's word: the same wallet may be running somewhere else.
 */
function LostChannelCard() {
  const { state, controller } = useWallet();
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const lost = state.lostShannons ?? 0n;
  const recoverable = state.lostRecoverable && Boolean(controller.restoreChannel);
  const act = () => {
    setBusy(true);
    setError(null);
    (recoverable ? controller.restoreChannel!() : controller.startNewChannel!())
      .then(() => setConfirm(false))
      .catch((e: unknown) => setError(e instanceof ApiCallError ? e.message : errorMessage(e)))
      .finally(() => setBusy(false));
  };
  const amount = lost > 0n ? <strong>{fmtCkb(lost)} {UNIT}</strong> : null;
  return (
    <>
      <Banner
        tone={recoverable ? "info" : "warn"}
        icon={recoverable ? "refresh" : "alert"}
        title={recoverable ? "Recover your wallet's channel" : "This browser has no data for your wallet's channel"}
        actions={
          <button type="button" className="btn btn-sm" disabled={busy} onClick={() => setConfirm(true)}>
            {recoverable ? "Recover my channel" : "Start a new channel"}
          </button>
        }
      >
        <div className="stack stack-2">
          {recoverable ? (
            <span>
              Your wallet is back, but this browser has no data for its payment channel{amount ? <> ({amount} on your side)</> : null}. Its keys are in your encrypted backup, which only your passkey opens, so the balance can come back to your wallet. If Proba is still open on another device or browser with this wallet, use that one instead.
            </span>
          ) : (
            <>
              <span>
                Your wallet is back, but its payment channel{amount ? <> ({amount} on your side)</> : null} was opened in another browser, or this browser's data was cleared, and it has no key backup. Fiber keeps a channel's keys only in the browser that opened it, so that balance moves only from there.
              </span>
              <span>If you still have that browser or device, open Proba there and cash out. If its data is gone too, start a new channel here.</span>
            </>
          )}
          {error && !confirm ? <span className="form-error">{error}</span> : null}
        </div>
      </Banner>
      <Dialog
        open={confirm}
        onClose={() => setConfirm(false)}
        title={recoverable ? "Recover your channel's balance?" : "Start a new channel?"}
        actions={
          <>
            <button type="button" className="btn" onClick={() => setConfirm(false)} disabled={busy}>
              Cancel
            </button>
            <button type="button" className={recoverable ? "btn btn-primary" : "btn btn-danger"} onClick={act} disabled={busy}>
              {busy ? <span className="spinner" aria-hidden="true" /> : null}
              {recoverable ? "Close and recover" : "Close the old channel"}
            </button>
          </>
        }
      >
        {recoverable ? (
          <>
            <p className="small">
              Proba's hub closes the channel. Fiber then holds its balance on chain for one CKB epoch, about four hours, so neither side can publish an old state; after that your wallet claims {amount ?? "its side"} back to its own address with the backed-up key, and a new channel opens from it.
            </p>
            <p className="xsmall muted">Keep Proba open, or come back later: the claim finishes the next time your wallet runs. Only do this if no other browser or device is running this wallet.</p>
          </>
        ) : (
          <>
            <p className="small">
              Proba's hub closes the old channel and your wallet opens a new one. {amount ? <>{amount} stays locked in the old channel on chain: without the keys from the browser that opened it, nobody can move it.</> : "Its balance stays locked on chain."}
            </p>
            <p className="xsmall muted">This cannot be undone. Only do it if no browser or device still has this wallet's data.</p>
          </>
        )}
        {error ? <div className="form-error">{error}</div> : null}
      </Dialog>
    </>
  );
}

/**
 * The balance of a channel that one side closed alone, until a day after it is back. Nothing here needs pressing: the
 * wallet collects it by itself. When the wallet has no channel meanwhile (`restoring`), it also says what opens one.
 */
const when = (d: Date) => d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

export function ComingBackCard() {
  const { state } = useWallet();
  const { me } = useAuth();
  const r = state.restoring;
  if (!r || r.channels.length === 0) return null;
  const open = r.channels.filter((c) => !c.claimTxHash);
  const shown = open.length ? open : r.channels;
  const sum = (of: (c: ComingBack) => bigint) => (
    <strong>
      {fmtCkb(shown.reduce((a, c) => a + of(c), 0n))} {UNIT}
    </strong>
  );
  const amount = sum((c) => c.shannons);
  const held = shown.some((c) => c.heldShannons > 0n);
  const until = shown.reduce<Date | null>((a, c) => (c.heldUntil && (!a || c.heldUntil > a) ? c.heldUntil : a), null);
  const links = r.channels.map((c) => <ComingBackLine key={c.channelId} c={c} />);
  if (open.length === 0) {
    return (
      <Banner tone="success" icon="checkCircle" title="Your old channel's balance is back">
        <div className="stack stack-2">
          <span>{amount} came back to your wallet's own address. It goes into your next channel, or out with your next cash-out.</span>
          {links}
        </div>
      </Banner>
    );
  }
  const elsewhere = open.every((c) => c.waiting === "key");
  const noChannel = state.phase === "restoring";
  return (
    <Banner tone={elsewhere ? "warn" : "info"} icon="refresh" title={elsewhere ? "Your old channel's balance waits in another browser" : "Your old channel's balance is on its way back"}>
      <div className="stack stack-2">
        <span>
          {amount} on your side of the channel that closed on {when(r.since)}
          {held ? (
            <>
              , and {sum((c) => c.heldShannons)} locked in tranches. Testers are still paid from those; what they do not use comes back with the rest.{" "}
            </>
          ) : (
            ". "
          )}
          {elsewhere
            ? "It stays yours on chain until you collect it there."
            : `Fiber holds it on chain ${until ? `until ${when(until)} at the latest, because ${held ? "of those tranches" : "a payment was under way"}` : "for about four hours"}. Then your wallet collects it by itself, or the next time you open Proba.`}
        </span>
        {noChannel ? (
          <span>
            Your next channel opens with it.{" "}
            {RULES !== "mainnet"
              ? "Approved steps wait for you meanwhile."
              : me?.account.role === "builder"
                ? "To go on sooner, send at least 1,000 CKB to your wallet's address."
                : "Keep doing steps: once your approved earnings cover a new deposit, it opens without waiting."}
          </span>
        ) : null}
        {links}
      </div>
    </Banner>
  );
}

function ComingBackLine({ c }: { c: ComingBack }) {
  const link = (hash: string, text: string) => (
    <a href={explorerTxUrl(NETWORK, hash)} target="_blank" rel="noreferrer">
      {text}
    </a>
  );
  return (
    <span className="xsmall muted">
      {c.claimTxHash ? (
        <>
          {fmtCkb(c.shannons)} {UNIT} collected: {link(c.claimTxHash, "view the claim")}
        </>
      ) : (
        <>
          {c.waiting === "claim" ? "Collecting it now" : c.closeTxHash ? "Closed on chain" : "The close is being confirmed"}
          {c.closeTxHash ? <>: {link(c.closeTxHash, "view the close")}</> : null}
          {c.problem ? <>. {c.problem}</> : null}
        </>
      )}
    </span>
  );
}
