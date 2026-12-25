import { isPlayRun, type BudgetDto, type BuilderCampaignDto, type CampaignDto, type TrancheDto } from "@proba/shared";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { campaigns as campaignsApi } from "../../api/endpoints";
import { useAuth } from "../../auth/AuthProvider";
import { fmtDateTime, fmtWhen, sentence, toBig } from "../../lib/format";
import { SETUP_STEPS, setupIndex } from "../../wallet/phases";
import { useWallet } from "../../wallet/WalletProvider";
import { WalletAlternatives, WalletSetup } from "../../wallet/WalletSetup";
import { useCopy } from "../../ui/Copy";
import { Icon } from "../../ui/Icon";
import { Money } from "../../ui/Money";
import { QrCode } from "../../ui/QrCode";
import { Banner } from "../../ui/States";
import { CampaignStatus, MockTag, TrancheStatus } from "../../ui/Status";

/** Labels a campaign carries wherever it appears: demo clock, sample merchant, demo-mode steps. */
export function CampaignTags({ c }: { c: BuilderCampaignDto | { demo: boolean; clockSpeed: number; appNodePubkey: string | null; sampleMerchant?: boolean; practice?: boolean; steps: Array<{ kind: string }> } }) {
  return (
    <>
      {c.practice ? <MockTag kind="practice" /> : null}
      {c.demo ? <MockTag kind="demoClock" clockSpeed={c.clockSpeed} /> : null}
      {c.sampleMerchant || (c.appNodePubkey && isSampleMerchant(c.appNodePubkey)) ? <MockTag kind="sampleMerchant" /> : null}
      {c.steps.some((s) => s.kind === "daily_open") ? <MockTag kind="simulated" text="Play check in demo mode" /> : null}
    </>
  );
}

/**
 * The campaign a page belongs to: its title (a link back to the overview once it has one), status, the app
 * under test and its labels. Pages under a campaign show it under their one-line description.
 */
export function CampaignMeta({ c, link = true, app = false }: { c: BuilderCampaignDto; link?: boolean; app?: boolean }) {
  const operator = useAuth().me?.account.role === "operator";
  const hasOverview = !operator && (c.status === "live" || c.status === "closing" || c.status === "closed");
  return (
    <div className="campaign-meta">
      {link ? (
        hasOverview ? (
          <Link to={`/build/${c.id}`} className="campaign-ref">
            {c.title}
          </Link>
        ) : (
          <span className="campaign-ref">{c.title}</span>
        )
      ) : null}
      <CampaignStatus c={c} />
      <CampaignTags c={c} />
      {app && c.status === "live" && c.closesAt && !c.pause ? (
        <span className="ends-by" title={isPlayRun(c) ? "After that nobody new can join. Everybody in the test finishes their own 14 days, then the unused budget returns to you." : "The campaign ends by itself: open steps can still be finished, then the unused budget returns to you."}>
          <Icon name="calendar" size={13} />
          {isPlayRun(c) ? "Join until" : "Ends"} {fmtWhen(c.closesAt)}
        </span>
      ) : null}
      {app ? (
        <a href={c.appUrl} target="_blank" rel="noreferrer" className="app-link">
          {c.appUrl.replace(/^https?:\/\//, "")}
          <Icon name="external" size={13} />
        </a>
      ) : null}
    </div>
  );
}

/** A count or amount on a tile: a small mono label, the figure, one quiet line under it. */
export function Kpi({ label, value, sub, tone }: { label: string; value: ReactNode; sub?: ReactNode; tone?: "attention" }) {
  return (
    <div className={`kpi${tone ? ` kpi-${tone}` : ""}`}>
      <div className="kpi-label">{label}</div>
      <div className="kpi-value">{value}</div>
      {sub ? <div className="kpi-sub">{sub}</div> : null}
    </div>
  );
}

/** Saves the campaign's report (CSV or JSON) through fetch, so the session cookie and the mock both apply. */
export async function downloadReport(c: Pick<CampaignDto, "id" | "slug">, format: "csv" | "json"): Promise<boolean> {
  const res = await fetch(campaignsApi.reportUrl(c.id, format)).catch(() => null);
  if (!res?.ok) return false;
  const href = URL.createObjectURL(await res.blob());
  const a = document.createElement("a");
  a.href = href;
  a.download = `proba-${c.slug}.${format}`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
  return true;
}

/**
 * Proba's own sample merchant node, labelled wherever it stands in for a builder's app.
 * Configured with VITE_PROBA_SAMPLE_MERCHANT_PUBKEY (mock mode sets a runtime value).
 */
export function isSampleMerchant(pubkey: string): boolean {
  const configured = import.meta.env.VITE_PROBA_SAMPLE_MERCHANT_PUBKEY ?? (globalThis as { __probaSampleMerchant?: string }).__probaSampleMerchant;
  if (!configured) return false;
  return pubkey.replace(/^0x/, "").toLowerCase() === configured.replace(/^0x/, "").toLowerCase();
}

/** The three buckets every builder screen uses: locked, settled to testers, returned. */
export function BudgetBuckets({ budget, rate }: { budget: BudgetDto; rate: number }) {
  return (
    <div className="buckets-wrap">
      <div className="buckets">
        <div className="bucket bucket-locked">
          <div className="bucket-label">
            <Icon name="lock" size={16} />
            Locked, not sent
          </div>
          <Money shannons={budget.lockedShannons} rate={rate} size="lg" />
          <p className="bucket-note">Held in your own channel. Nobody has received it.</p>
        </div>
        <div className="bucket bucket-settled">
          <div className="bucket-label">
            <Icon name="checkCircle" size={16} />
            Settled to testers
          </div>
          <Money shannons={budget.paidShannons} rate={rate} size="lg" />
          <p className="bucket-note">Paid for approved steps, each with a receipt.</p>
        </div>
        <div className="bucket bucket-returned">
          <div className="bucket-label">
            <Icon name="refresh" size={16} />
            Returned to you
          </div>
          <Money shannons={budget.returnedShannons} rate={rate} size="lg" />
          <p className="bucket-note">Cancelled tranches and refunds. Never left you.</p>
        </div>
      </div>
    </div>
  );
}

/** `closed`: no new steps can start, so what is left over is on its way back to the builder, not free. */
export function BudgetMeter({ budget, rate, closed = false }: { budget: BudgetDto; rate: number; closed?: boolean }) {
  const paid = toBig(budget.paidShannons);
  const reserved = toBig(budget.reservedShannons);
  const returned = toBig(budget.returnedShannons);
  const free = toBig(budget.availableShannons);
  const returning = toBig(budget.refundingShannons) + (closed ? free : 0n);
  const total = paid + reserved + free + returned + toBig(budget.refundingShannons);
  const pct = (v: bigint) => (total > 0n ? Number((v * 10000n) / total) / 100 : 0);
  const parts: Array<[string, bigint, string]> = [
    ["Paid to testers", paid, "var(--fill-paid)"],
    ["Reserved for steps still open", reserved, "var(--fill-reserved)"],
    ...(closed ? (returning > 0n ? ([["Being returned to you", returning, "var(--fill-returning)"]] as Array<[string, bigint, string]>) : []) : ([["Locked and free for new steps", free, "var(--fill-locked)"]] as Array<[string, bigint, string]>)),
    ["Returned to you", returned, "var(--fill-returned)"],
  ];
  return (
    <div className="stack stack-3">
      <div className="meter" role="img" aria-label={parts.map(([l, v]) => `${l}: ${pct(v)}%`).join(", ")}>
        {parts.map(([l, v, color]) => (v > 0n ? <span key={l} style={{ width: `${pct(v)}%`, background: color }} /> : null))}
      </div>
      <div className="meter-legend">
        {parts.map(([l, v, color]) => (
          <span className="key" key={l}>
            <span className="swatch" style={{ background: color }} />
            <span className="ink-2">{l}</span>
            <Money shannons={v} rate={rate} inline className="legend-money" />
          </span>
        ))}
      </div>
    </div>
  );
}

export type TrancheProgress = { state: "paying" | "sent" | "failed"; error?: string };

/**
 * The campaign's tranches, numbered in the order shown. Hold invoices cancelled before the wallet ever paid them (a
 * budget change before publishing) held no money and are left out.
 */
export function TrancheList({ tranches, rate, progress, onRetry }: { tranches: TrancheDto[]; rate: number; progress?: Record<string, TrancheProgress>; onRetry?: (t: TrancheDto) => void }) {
  const shown = tranches.filter((t) => !((t.status === "cancelled" || t.status === "expired") && t.tlcExpiryAt === null));
  if (shown.length === 0) return null;
  return (
    <ol className="tranche-list">
      {shown.map((t, i) => {
        const p = progress?.[t.id];
        const local = t.status === "requested" ? p : undefined;
        return (
          <li key={t.id} className={`tranche tranche-${t.status}`}>
            <div className="tranche-idx" aria-hidden="true">
              {i + 1}
            </div>
            <div className="tranche-main">
              <div className="row row-between">
                <span className="strong">Tranche {i + 1}</span>
                <Money shannons={t.amountShannons} rate={rate} inline />
              </div>
              <div className="row tranche-state">
                {local?.state === "paying" ? (
                  <span className="row ink-2 small">
                    <span className="spinner" aria-hidden="true" />
                    Paying the hold invoice from your wallet
                  </span>
                ) : local?.state === "sent" ? (
                  <span className="row ink-2 small">
                    <span className="spinner" aria-hidden="true" />
                    Sent. Waiting for Proba's hub to confirm the hold
                  </span>
                ) : local?.state === "failed" ? (
                  <span className="row small" style={{ color: "var(--danger)" }}>
                    <Icon name="alertCircle" size={15} />
                    {local.error ?? "Payment failed."}
                    {onRetry ? (
                      <button type="button" className="link-btn small" onClick={() => onRetry(t)}>
                        Retry
                      </button>
                    ) : null}
                  </span>
                ) : (
                  <TrancheStatus status={t.status} />
                )}
                {t.status === "received" && t.settleDeadlineAt && !t.channelClosed ? <span className="xsmall muted">Settle or cancel by {fmtDateTime(t.settleDeadlineAt)}</span> : null}
              </div>
              {t.channelClosed && CLOSED_CHANNEL[t.status] ? <p className="xsmall muted mb-0">{CLOSED_CHANNEL[t.status]!(t.tlcExpiryAt ? fmtDateTime(t.tlcExpiryAt) : "the end of its hold")}</p> : null}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

/** What becomes of a tranche whose channel closed: it stays good, on chain. */
const CLOSED_CHANNEL: Partial<Record<TrancheDto["status"], (until: string) => string>> = {
  received: (until) => `Its channel closed. Testers are still paid from it, and what they do not use comes back to your wallet on chain after ${until}.`,
  settling: () => "Its channel closed, so Proba collects it on chain. You have nothing to do.",
  cancelled: (until) => `Its channel closed, so it comes back to your wallet on chain after ${until}.`,
};

/**
 * A tranche is "settling": Proba settled it to cover payouts, but the builder's wallet was offline, so the
 * transfer has not completed. Payouts pause at one tranche of exposure until this browser's wallet is back.
 */
export function SettlingBanner({ tranches, walletReady }: { tranches: TrancheDto[]; walletReady: boolean }) {
  const { unlockWallet } = useAuth();
  const { state } = useWallet();
  const settling = tranches.filter((t) => t.status === "settling");
  if (settling.length === 0) return null;
  if (settling.every((t) => t.channelClosed)) {
    return (
      <Banner tone="info" icon="refresh" title="Collecting a tranche on chain">
        The payment channel this tranche was in has closed, so Proba collects it on chain. That can take an hour or two, and payouts beyond this tranche wait for it. You have nothing to do.
      </Banner>
    );
  }
  if (walletReady) {
    return (
      <Banner tone="info" icon="refresh" title="Releasing the next tranche">
        Your wallet is online, so the held tranche is being released to cover payouts. Keep this tab open for a moment.
      </Banner>
    );
  }
  return (
    <Banner
      tone="warn"
      icon="lock"
      title="Open Proba to release the next tranche"
      actions={
        state.phase === "locked" ? (
          <button type="button" className="btn btn-sm" onClick={() => void unlockWallet()}>
            Unlock wallet
          </button>
        ) : undefined
      }
    >
      Proba settled a tranche to pay testers, but your wallet was offline, so the money has not moved yet. Payouts pause after one tranche until your wallet is unlocked in this tab.
    </Banner>
  );
}

/** Explains why a wallet action is unavailable and what is happening meanwhile. */
export function WalletGate({ action, children, depositTarget }: { action: string; children?: ReactNode; depositTarget?: bigint }) {
  const { state } = useWallet();
  const { unlockWallet, walletIssue } = useAuth();
  if (walletIssue) return <WalletAlternatives />;
  if (state.phase === "ready") return <>{children}</>;
  if (state.phase === "locked") {
    return (
      <Banner
        tone="info"
        icon="lock"
        title="Unlock your wallet"
        actions={
          <button type="button" className="btn btn-sm" onClick={() => void unlockWallet()}>
            Unlock
          </button>
        }
      >
        {action} needs your wallet. Your passkey unlocks it on this device.
      </Banner>
    );
  }
  if (state.phase === "other_tab") {
    return (
      <Banner tone="warn" icon="tabs" title="Proba is open in another tab">
        Your wallet runs in that tab. {action} from there, or close it and your wallet opens here by itself.
      </Banner>
    );
  }
  if (state.phase === "other_device" || state.phase === "awaiting_deposit" || state.phase === "lost_channel" || state.phase === "restoring") {
    return <WalletSetup depositTarget={depositTarget} />;
  }
  if (state.phase === "error") {
    return (
      <div className="stack stack-3">
        <Banner tone="danger" title="Your wallet hit a problem">
          {state.error ?? "It stopped unexpectedly."}
        </Banner>
        <WalletAlternatives />
      </div>
    );
  }
  const idx = setupIndex(state.phase);
  const row = SETUP_STEPS[Math.max(0, Math.min(idx, SETUP_STEPS.length - 1))]!;
  return (
    <Banner tone="info" icon="wallet" title={state.reopening ? "Your wallet is opening a new payment channel" : `Your wallet is setting up: ${row.short}`}>
      {sentence(state.detail ?? row.detail)} {action} unlocks when it is ready.
    </Banner>
  );
}

export function ShareCard({ c, highlight }: { c: BuilderCampaignDto; highlight?: boolean }) {
  const url = `${location.origin}/c/${c.slug}`;
  const [copied, copy] = useCopy();
  return (
    <section className={`card share-card${highlight ? " share-highlight" : ""}`} aria-labelledby="share-h">
      <div className="share-body">
        <div className="share-text stack stack-1">
          <h2 id="share-h">{highlight ? "Your campaign is live" : "Share with testers"}</h2>
          <p className="small ink-2">Testers open this link, create a passkey and start step 1 while their wallet sets up.</p>
        </div>
        <div className="share-ways stack stack-3">
          <div className="share-link">
            <span className="share-url mono" title={url}>
              {url.replace(/^https?:\/\//, "")}
            </span>
            <button type="button" className="btn btn-sm" onClick={() => copy(url)}>
              <Icon name={copied ? "check" : "copy"} size={16} />
              {copied ? "Copied" : "Copy link"}
            </button>
          </div>
          <div className="row row-4">
            <Link to={`/c/${c.slug}`} className="link-btn small">
              View the campaign card
            </Link>
            <Link to={`/r/${c.slug}`} className="link-btn small">
              Public report
            </Link>
          </div>
        </div>
        <div className="share-qr">
          <QrCode value={url} size={128} label={`QR code for ${url}`} />
        </div>
      </div>
    </section>
  );
}
