/**
 * In-process event bus. Workers publish domain events; the SSE route forwards them to browsers.
 * Events are notifications only: clients always re-read state from the API.
 */
import { EventEmitter } from "node:events";
import type { AccountRole } from "../db/types.js";

export type ProbaEvent =
  | { type: "tranche.received" | "tranche.settled" | "tranche.cancelled" | "tranche.requested"; campaignId: string; trancheId: string }
  | { type: "submission.created" | "submission.decided"; campaignId: string; submissionId: string; testerId: string; status: string }
  | { type: "payout.paid" | "payout.waiting" | "payout.updated" | "payout.invoice_needed"; payoutId: string; campaignId: string | null; payeeAccountId: string | null; status: string }
  | { type: "campaign.updated" | "campaign.closed"; campaignId: string }
  /** The app under test told Proba this tester did it. */
  | { type: "claim.confirmed"; campaignId: string; claimId: string; testerId: string }
  /** The app called, rightly or not: the builder's page shows it. */
  | { type: "campaign.app_called"; campaignId: string }
  /** A tester said the app does not work, or the builder answered them. */
  | { type: "campaign.problem"; campaignId: string; testerId: string }
  | { type: "node.presence"; accountId: string; online: boolean }
  /** The channel of this account's wallet was closed on the hub's side; the wallet opens a new one. */
  | { type: "wallet.channel_closed"; accountId: string }
  /** An account created or joined a campaign. For open streams only (`follow`), never sent to a browser. */
  | { type: "campaign.joined"; campaignId: string; accountId: string; as: "builder" | "tester" };

/** Who is listening on a stream, as far as deciding what it may see. */
export interface StreamViewer {
  accountId: string;
  role: AccountRole;
  /** Campaigns this account builds. */
  builds: Set<string>;
  /** Campaigns this account is actively enrolled in as a tester. */
  tests: Set<string>;
}

/** Keep an open stream's campaigns current: one created or joined after it opened counts from then on. */
export function follow(e: ProbaEvent, viewer: StreamViewer): void {
  if (e.type === "campaign.joined" && e.accountId === viewer.accountId) (e.as === "builder" ? viewer.builds : viewer.tests).add(e.campaignId);
}

/**
 * Whether `viewer` may receive `e`. A tester gets its own payouts and submissions only, never another tester's in
 * the same campaign; a campaign's builder, and operators, get every event of the campaign; enrolled testers also
 * get campaign changes. Presence stays with its own account.
 */
export function relevant(e: ProbaEvent, viewer: StreamViewer): boolean {
  const oversees = (campaignId: string | null) => viewer.role === "operator" || (campaignId !== null && viewer.builds.has(campaignId));
  switch (e.type) {
    case "node.presence":
    case "wallet.channel_closed":
      return e.accountId === viewer.accountId;
    case "payout.paid":
    case "payout.waiting":
    case "payout.updated":
    case "payout.invoice_needed":
      return e.payeeAccountId === viewer.accountId || oversees(e.campaignId);
    case "submission.created":
    case "submission.decided":
    case "claim.confirmed":
    case "campaign.problem":
      return e.testerId === viewer.accountId || oversees(e.campaignId);
    case "tranche.received":
    case "tranche.settled":
    case "tranche.cancelled":
    case "tranche.requested":
    case "campaign.app_called":
      return oversees(e.campaignId);
    case "campaign.updated":
    case "campaign.closed":
      return oversees(e.campaignId) || viewer.tests.has(e.campaignId);
    case "campaign.joined":
      return false;
  }
}

export class EventBus {
  private readonly emitter = new EventEmitter();
  constructor() {
    this.emitter.setMaxListeners(0);
  }
  publish(event: ProbaEvent): void {
    this.emitter.emit("event", event);
  }
  subscribe(fn: (e: ProbaEvent) => void): () => void {
    this.emitter.on("event", fn);
    return () => this.emitter.off("event", fn);
  }
  /** Open subscriptions (one per connected stream, plus internal listeners). */
  listenerCount(): number {
    return this.emitter.listenerCount("event");
  }
}
