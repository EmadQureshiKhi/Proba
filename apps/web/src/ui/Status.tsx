import type { ReactNode } from "react";
import type { BuilderCampaignDto, PayoutDto, SubmissionDto, TrancheDto } from "@proba/shared";
import { clockLabel } from "../lib/format";
import { Icon, type IconName } from "./Icon";
import { UNIT, UNIT_CAP } from "../lib/network";

/** brand is coral, for what is live now; settled is green, for money that landed and work that passed. */
type Tone = "brand" | "settled" | "locked" | "review" | "danger" | "returned" | "neutral";

export function Badge({ tone = "neutral", dot = false, children }: { tone?: Tone; dot?: boolean; children: ReactNode }) {
  return <span className={`badge badge-${tone}${dot ? " badge-dot" : ""}`}>{children}</span>;
}

const CAMPAIGN: Record<BuilderCampaignDto["status"], [string, Tone]> = {
  draft: ["Draft", "neutral"],
  funding: ["Funding", "locked"],
  live: ["Live", "brand"],
  closing: ["Closing", "neutral"],
  closed: ["Closed", "returned"],
};
export function CampaignStatus({ c }: { c: Pick<BuilderCampaignDto, "status" | "pause"> }) {
  const [label, tone]: [string, Tone] = c.status === "live" && c.pause ? ["Paused", "review"] : CAMPAIGN[c.status];
  return (
    <Badge tone={tone} dot>
      {label}
    </Badge>
  );
}

export const TRANCHE_LABEL: Record<TrancheDto["status"], [string, Tone]> = {
  requested: ["Waiting for payment", "review"],
  received: ["Locked, not sent", "locked"],
  settling: ["Settling: open Proba to release", "review"],
  settled: ["Settled to testers", "settled"],
  cancelled: ["Returned to you", "returned"],
  expired: ["Expired, returned", "returned"],
  failed: ["Payment failed", "danger"],
};
export function TrancheStatus({ status }: { status: TrancheDto["status"] }) {
  const [label, tone] = TRANCHE_LABEL[status];
  return <Badge tone={tone}>{label}</Badge>;
}

const SUBMISSION: Record<SubmissionDto["status"], [string, Tone]> = {
  pending_review: ["In review", "review"],
  approved: ["Approved", "settled"],
  rejected: ["Rejected", "danger"],
  appealed: ["Appealed", "review"],
};
export function SubmissionStatus({ status }: { status: SubmissionDto["status"] }) {
  const [label, tone] = SUBMISSION[status];
  return <Badge tone={tone}>{label}</Badge>;
}

export const PAYOUT_LABEL: Record<PayoutDto["status"], [string, Tone]> = {
  needs_invoice: ["Waiting for your wallet", "locked"],
  ready: ["About to send", "review"],
  sending: ["Sending", "review"],
  waiting_payee: ["Payment queued", "locked"],
  needs_capacity: ["Waiting for channel", "locked"],
  paid: ["Paid", "settled"],
  failed_final: ["Failed", "danger"],
  superseded: ["Reissuing invoice", "locked"],
  frozen: ["On hold", "neutral"],
};
export function PayoutStatus({ status }: { status: PayoutDto["status"] }) {
  const [label, tone] = PAYOUT_LABEL[status];
  return <Badge tone={tone}>{label}</Badge>;
}

/** While a payment from this wallet waits for its old channel to be gone (`oldChannelClosing`). */
export const OLD_CHANNEL_CLOSING = "Your old payment channel is still closing. The payment goes out by itself in a few minutes; keep this page open.";

/** Plain explanation of a payout that has not landed yet. */
export function payoutWaitText(p: Pick<PayoutDto, "status" | "onClosedChannel">): string | null {
  if (p.status === "sending" && p.onClosedChannel) return "This was on its way when the payment channel closed. Fiber gives it back within a few hours, and it is then paid over the new channel.";
  switch (p.status) {
    case "waiting_payee":
      return "Payment queued, it lands when Proba is open.";
    case "needs_capacity":
      return "Waiting for your payment channel. It lands once the channel is open.";
    case "needs_invoice":
    case "superseded":
      return "Your wallet signs a fresh invoice next time Proba is open.";
    case "ready":
    case "sending":
      return "Sending now. Retrying safely if the network is slow.";
    case "failed_final":
      return "This payment failed after several tries. Proba's operator has been alerted.";
    case "frozen":
      return "Paused while Proba checks its records. Nothing is lost.";
    default:
      return null;
  }
}

type MockKind = "testnet" | "demoClock" | "simulated" | "sampleMerchant" | "custodial" | "practice";

const MOCK: Record<MockKind, { icon: IconName; text: string; title: string }> = {
  testnet: { icon: "info", text: `${UNIT_CAP}, shown in dollars at a frozen rate`, title: `Payouts move real ${UNIT}. Dollar figures use the campaign's frozen CKB/USD rate.` },
  demoClock: { icon: "clock", text: "Demo clock: 1 s = 1 h", title: "Timeouts on this campaign run fast so a demo fits in minutes." },
  simulated: { icon: "flask", text: "Demo mode", title: "The Google Play Integrity check runs in demo mode here." },
  sampleMerchant: { icon: "flask", text: "Sample merchant", title: "This app node is Proba's own sample merchant, not the builder's app." },
  practice: { icon: "flask", text: "Practice", title: "One of Proba's own campaigns, always open on testnet. Each of its steps counts once in your record." },
  custodial: { icon: "flask", text: "Custodial wallet", title: "This wallet is held by Proba on its custody node." },
};

export function MockTag({ kind, clockSpeed, text }: { kind: MockKind; clockSpeed?: number; text?: string }) {
  const m = MOCK[kind];
  const label = text ?? (kind === "demoClock" && clockSpeed ? `Demo clock: ${clockLabel(clockSpeed)}` : m.text);
  return (
    <span className="mock-tag" title={m.title}>
      <Icon name={m.icon} size={13} />
      {label}
    </span>
  );
}
