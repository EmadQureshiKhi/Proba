import type { WalletPhase, WalletState } from "./controller";
import { NET, RULES } from "../lib/network";

/** The setup indicator's rows, in order. Mainnet rules: the deposit is paid from the tester's first earnings. */
export const SETUP_STEPS = [
  { key: "start", title: "Start your wallet", short: "starting", detail: "Your Fiber node boots in this tab." },
  { key: "connect", title: "Connect to Proba", short: "connecting to Proba", detail: "Your node dials Proba's hub and registers its public key." },
  RULES === "mainnet"
    ? { key: "fund", title: "Receive your wallet deposit", short: "receiving your deposit", detail: "Your first 262 CKB of approved earnings are paid on chain as your deposit and open your channel." }
    : { key: "fund", title: "Receive sponsored testnet CKB", short: "getting testnet CKB", detail: "Proba sends free testnet CKB so your node can open a channel." },
  { key: "channel", title: "Open a payment channel", short: "opening a payment channel", detail: `A private channel to Proba's hub confirms on ${NET.label.toLowerCase()}. About 2 minutes.` },
  { key: "ready", title: "Ready to receive payouts", short: "ready", detail: "Approved steps land here in about a second." },
] as const;

/** Index into SETUP_STEPS of the row in progress; -1 before setup, SETUP_STEPS.length when done. */
export function setupIndex(phase: WalletPhase): number {
  switch (phase) {
    case "starting":
      return 0;
    case "connecting":
    case "registering":
      return 1;
    case "funding":
    case "awaiting_approval":
    case "awaiting_deposit":
      return 2;
    case "opening_channel":
      return 3;
    case "ready":
      return SETUP_STEPS.length;
    default:
      return -1;
  }
}

/** The node is running and can sign invoices (payout invoices can be issued before the channel is ready). */
export function canIssueInvoices(phase: WalletPhase): boolean {
  return phase === "connecting" || phase === "registering" || phase === "funding" || phase === "awaiting_approval" || phase === "awaiting_deposit" || phase === "restoring" || phase === "opening_channel" || phase === "ready";
}

export function isSettingUp(phase: WalletPhase): boolean {
  return phase === "starting" || phase === "connecting" || phase === "registering" || phase === "funding" || phase === "opening_channel";
}

export type ChipTone = "ready" | "busy" | "problem" | "locked";

export function chipFor(state: WalletState): { tone: ChipTone; short: string; long: string } {
  switch (state.phase) {
    case "ready":
      return state.online ? { tone: "ready", short: "Wallet", long: "Wallet ready" } : { tone: "busy", short: "Wallet", long: "Reconnecting wallet" };
    case "starting":
      return { tone: "busy", short: "Wallet", long: "Starting wallet" };
    case "connecting":
    case "registering":
      return { tone: "busy", short: "Wallet", long: "Connecting" };
    case "funding":
      return { tone: "busy", short: "Wallet", long: state.reopening ? "Opening a new channel" : "Funding wallet" };
    case "awaiting_approval":
      return { tone: "ready", short: "Wallet", long: "Ready to earn" };
    case "awaiting_deposit":
      return { tone: "busy", short: "Deposit", long: "Waiting for your deposit" };
    case "opening_channel":
      return { tone: "busy", short: "Wallet", long: state.reopening ? "Opening a new channel" : "Opening channel" };
    case "other_tab":
      return { tone: "problem", short: "Other tab", long: "Open in another tab" };
    case "other_device":
      return { tone: "problem", short: "Other device", long: "Open on another device" };
    case "restoring":
      return { tone: "busy", short: "Wallet", long: "Balance on its way back" };
    case "lost_channel":
      return { tone: "problem", short: "Channel", long: "This browser has no data for your channel" };
    case "error":
      return { tone: "problem", short: "Wallet", long: "Wallet problem" };
    case "locked":
    default:
      return { tone: "locked", short: "Wallet", long: "Wallet locked" };
  }
}
