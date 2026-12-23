/**
 * The UI's view of the user's own Fiber wallet. Screens depend on this interface only;
 * the real implementation runs the browser node (wallet/node.ts), a fake backs mock mode.
 */
import type { NodeKeys } from "./node";

export type WalletPhase =
  | "locked" // no keys yet (signed out, or passkey not unlocked)
  | "starting" // fiber-js booting
  | "connecting" // dialling the Proba hub
  | "registering" // telling Proba this node's pubkey
  | "funding" // waiting for Proba's deposit (testnet: a free top-up) to confirm
  | "awaiting_approval" // mainnet rules: the node runs and earns; its channel opens with the deposit paid from its first earnings
  | "awaiting_deposit" // mainnet rules: waiting for CKB at the wallet's own address (builders, and anyone who cashed out)
  | "lost_channel" // mainnet rules: the hub has an open channel with this wallet that this browser has no data for
  | "restoring" // no channel, and nothing to open one with until a closed channel's balance is back
  | "opening_channel" // channel to the hub is being opened and confirmed (about 2 minutes)
  | "ready" // can receive payouts and pay invoices
  | "other_tab" // another tab holds this profile's node
  | "other_device" // mainnet rules: this wallet is running on another device right now
  | "error";

export interface WalletChannel {
  state: string;
  /** What this wallet can still receive over its channel (the hub's side). */
  receivableShannons: bigint;
  /** What this wallet can spend (its own side). */
  spendableShannons: bigint;
  /** Each ready channel's own side: one payment (a tranche hold) must fit inside a single channel. */
  spendableEach?: bigint[];
}

/** The balance of a channel that one side closed alone. */
export interface ComingBack {
  channelId: string;
  /** What this wallet had in it, reserve included; once claimed, what came back. */
  shannons: bigint;
  /** Also this wallet's, but locked in tranches when the channel closed: what testers do not use comes back too. */
  heldShannons: bigint;
  /** Fiber keeps the balance until the last payment that was under way ends; null when there was none. */
  heldUntil: Date | null;
  closeTxHash: string | null;
  claimTxHash: string | null;
  /** "close": the closing transaction. "settlement": Fiber's delay. "claim": the claim is sent. "key": another browser has it. */
  waiting: "close" | "settlement" | "claim" | "key" | null;
  /** Why it cannot be collected here and now, for the person. */
  problem: string | null;
}

export interface WalletState {
  phase: WalletPhase;
  pubkey: string | null;
  ckbAddress: string | null;
  channel: WalletChannel | null;
  /** Connected to the hub right now. */
  online: boolean;
  sponsorTxHash: string | null;
  error: string | null;
  /** Human progress line for the setup indicator, e.g. "Waiting for the channel to confirm". */
  detail: string | null;
  /** True when keys came from a device-local key rather than the passkey (PRF unsupported). */
  deviceKey: boolean;
  /** CKB held at the wallet's own address on chain (deposits, closed channels); null when unknown. */
  onChainShannons: bigint | null;
  /** awaiting_deposit: how much to send to the wallet address before its channel can open. */
  depositNeededShannons: bigint | null;
  /** Mainnet rules, builders: a further channel opening from a new deposit (its funding), while the first works on. */
  toppingUpShannons: bigint | null;
  /**
   * lost_channel: the wallet's side of the channel this browser has no data for (reserve included). Fiber keeps a
   * channel's signing keys only in the browser that opened it, so this cannot move without that browser's data.
   */
  lostShannons: bigint | null;
  /** A channel closed because this browser lost its data (past 30 days), and the wallet's side left in it. */
  abandoned: { since: Date; strandedShannons: bigint } | null;
  /** lost_channel: every lost channel has an encrypted key backup, so its balance can be claimed back. */
  lostRecoverable: boolean;
  /** Closed channels whose balance is on its way back, or came back in the past day. In any phase. */
  restoring: { since: Date; channels: ComingBack[] } | null;
  /** The wallet's channel closed without its owner's doing, and a new one is on its way. */
  reopening: boolean;
  /** The wallet's own node has not seen yet that an old channel closed. Payments from this wallet wait for that. */
  oldChannelClosing: boolean;
  /** Every open channel's keys are backed up (encrypted); null while unknown. */
  backedUp: boolean | null;
  /** The last cash-out (in the past 30 days): what left the channel, reserve included, and where it went. */
  cashOut: { at: Date; to: string; shannons: bigint } | null;
}

export interface PayResult {
  paymentHash: string;
  status: "Created" | "Inflight" | "Success" | "Failed";
  preimage: string | null;
  failedError: string | null;
}

export interface WalletController {
  getState(): WalletState;
  subscribe(listener: (s: WalletState) => void): () => void;
  /** Boot the node with these keys, register it, connect to the hub and make sure a channel exists (opened in the background). */
  start(keys: NodeKeys, opts?: { deviceKey?: boolean }): Promise<void>;
  stop(): Promise<void>;
  /** Issue an invoice from this wallet; the preimage never leaves the browser until the invoice is paid. */
  issueInvoice(amountShannons: bigint, description: string): Promise<{ invoice: string; paymentHash: string }>;
  /** Pay an invoice from this wallet and wait (up to timeoutMs) for a terminal state. */
  payInvoice(invoice: string, opts?: { tlcExpiryLimitMs?: bigint; timeoutMs?: number }): Promise<PayResult>;
  /** Issue invoices for any payouts the server is waiting on (approved while offline, expired invoice, refunds). */
  fulfilInvoiceRequests(): Promise<number>;
  /**
   * Cash out: close the channel and send this wallet's whole side, and what lies at its own address, to an outside CKB
   * address. Optional: the custodial wallet does not offer it.
   */
  cashOut?(address: string): Promise<void>;
  /** lost_channel: close the channel this browser lost (its balance stays locked) and open a new one. */
  startNewChannel?(): Promise<void>;
  /** lost_channel with a key backup: close the lost channel and claim its balance back to the wallet. */
  restoreChannel?(): Promise<void>;
  /** Mainnet rules, builders: whether a screen is asking for a top-up (only then does new CKB open a further channel). */
  wantTopUp?(on: boolean): void;
}

export const LOCKED_STATE: WalletState = {
  phase: "locked",
  pubkey: null,
  ckbAddress: null,
  channel: null,
  online: false,
  sponsorTxHash: null,
  error: null,
  detail: null,
  deviceKey: false,
  onChainShannons: null,
  depositNeededShannons: null,
  toppingUpShannons: null,
  lostShannons: null,
  abandoned: null,
  lostRecoverable: false,
  restoring: null,
  reopening: false,
  oldChannelClosing: false,
  backedUp: null,
  cashOut: null,
};
