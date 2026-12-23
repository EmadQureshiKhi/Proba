/**
 * FakeWalletController: the WalletController contract without a Fiber node. Setup phases advance on timers,
 * invoices are fake strings and payInvoice resolves Success with a random preimage (or Inflight for tranche
 * hold invoices, which the mock hub then reports as Received).
 */
import type { MeDto } from "@proba/shared";
import type { NodeKeys } from "../wallet/node";
import { LOCKED_STATE, type ComingBack, type PayResult, type WalletController, type WalletPhase, type WalletState } from "../wallet/controller";
import type { WalletBinding } from "../wallet/create";
import { onInvoicePaid } from "./server";
import { settings } from "./settings";
import { fakeCkbAddress, fakeInvoice, liveRandomHex, sleep } from "./util";

const READY_KEY = "proba-mock-wallet-ready:";

const MOCK_RESTORING = (part: Partial<ComingBack> = {}, minutes = 95): NonNullable<WalletState["restoring"]> => ({
  since: new Date(Date.now() - minutes * 60_000),
  channels: [{ channelId: `0x${"aa".repeat(32)}`, shannons: 50_000_000_000n, heldShannons: 0n, heldUntil: null, closeTxHash: `0x${"d8".repeat(32)}`, claimTxHash: null, waiting: "settlement", problem: null, ...part }],
});
/** A builder's channel that closed with two tranches in it. */
const MOCK_WITH_TRANCHES = () => MOCK_RESTORING({ shannons: 10_400_000_000n, heldShannons: 651_600_000_000n, heldUntil: new Date(Date.now() + 5 * 24 * 3_600_000) });
/** Wallets with a channel, and one that closed: what its balance is doing. */
const COMING_BACK: Record<string, () => WalletState["restoring"]> = {
  coming_back: () => MOCK_RESTORING(),
  back_with_tranches: MOCK_WITH_TRANCHES,
  came_back: () => MOCK_RESTORING({ claimTxHash: `0x${"e3".repeat(32)}`, waiting: null }, 290),
  back_elsewhere: () => MOCK_RESTORING({ waiting: "key", problem: "This browser has no key for this channel. Open Proba in the browser that opened it." }),
};

export class FakeWalletController implements WalletController {
  private state: WalletState = { ...LOCKED_STATE };
  private listeners = new Set<(s: WalletState) => void>();
  private run = 0;

  constructor(private readonly binding: WalletBinding) {}

  getState(): WalletState {
    return this.state;
  }

  subscribe(listener: (s: WalletState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private set(patch: Partial<WalletState>) {
    this.state = { ...this.state, ...patch };
    for (const l of [...this.listeners]) l(this.state);
  }

  async start(_keys: NodeKeys, opts?: { deviceKey?: boolean }): Promise<void> {
    if (this.state.phase !== "locked" && this.state.phase !== "error") return;
    const my = ++this.run;
    const alive = () => my === this.run;
    const override = settings.wallet;
    const deviceKey = Boolean(opts?.deviceKey);
    if (override === "locked") return;
    if (this.binding.mode === "custodial") {
      this.set({ ...LOCKED_STATE, phase: "starting", detail: "Opening your custodial wallet" });
      await sleep(900);
      if (!alive()) return;
      this.set({ phase: "ready", online: true, detail: "Custodial wallet: Proba holds this balance for you", channel: { state: "Custodial", spendableShannons: 12_400_000_000n, receivableShannons: 0n } });
      return;
    }
    if (override === "retired") {
      this.set({ ...LOCKED_STATE, phase: "error", error: "This browser's wallet was replaced by a newer one on your account." });
      const err = new Error("This browser's wallet was replaced by a newer one on your account.");
      err.name = "WalletRetiredError";
      throw err;
    }
    if (override === "other_tab") {
      this.set({ ...LOCKED_STATE, phase: "other_tab", deviceKey, detail: "Another Proba tab is running this wallet." });
      return;
    }
    if (override === "other_device") {
      this.set({ ...LOCKED_STATE, phase: "other_device", detail: "Your wallet is open on another device" });
      return;
    }
    if (override === "lost_channel") {
      this.set({ ...LOCKED_STATE, phase: "lost_channel", online: true, pubkey: `02${"5d".repeat(32)}`, ckbAddress: fakeCkbAddress(), detail: "This browser has no data for your wallet's channel", lostShannons: 28_100_000_000n, lostRecoverable: true });
      return;
    }
    if (override === "lost_channel_old") {
      this.set({ ...LOCKED_STATE, phase: "lost_channel", online: true, pubkey: `02${"5d".repeat(32)}`, ckbAddress: fakeCkbAddress(), detail: "This browser has no data for your wallet's channel", lostShannons: 28_100_000_000n, lostRecoverable: false });
      return;
    }
    if (override === "restoring") {
      this.set({ ...LOCKED_STATE, phase: "restoring", online: true, pubkey: `02${"5d".repeat(32)}`, ckbAddress: fakeCkbAddress(), detail: "Claiming your channel's balance back", restoring: MOCK_RESTORING() });
      return;
    }
    if (override === "awaiting_approval" || override === "awaiting_deposit") {
      // Mainnet rules: a tester earns before any deposit; a builder (or a tester short of funds) sends their own CKB.
      this.set({
        ...LOCKED_STATE,
        phase: override,
        online: true,
        pubkey: `02${"5d".repeat(32)}`,
        ckbAddress: fakeCkbAddress(),
        detail: override === "awaiting_approval" ? "Your deposit arrives with your first approved step" : "Waiting for your deposit",
        onChainShannons: override === "awaiting_deposit" ? 25_000_000_000n : 0n,
        depositNeededShannons: override === "awaiting_deposit" ? (this.binding.role === "builder" ? 106_300_000_000n : 26_300_000_000n) : null,
      });
      return;
    }

    const me = (await fetch("/api/me").then((r) => (r.ok ? r.json() : null))) as MeDto | null;
    if (!alive() || !me) return;
    const pubkey = override === "new" || !me.node ? `02${liveRandomHex(32)}` : me.node.pubkey;
    const ckbAddress = override === "new" || !me.node ? fakeCkbAddress() : me.node.ckbAddress;
    // Returning users (seeded personas, or anyone whose setup finished before) already have a channel.
    const setUpBefore = (me.node !== null || localStorage.getItem(READY_KEY + me.account.id) === "1") && override !== "new";
    const scale = settings.speed === "fast" ? 0.25 : settings.speed === "slow" ? 4 : 1;
    const wait = (ms: number) => sleep(ms * scale);

    const step = async (phase: WalletPhase, detail: string, ms: number, extra: Partial<WalletState> = {}) => {
      if (!alive()) return false;
      this.set({ phase, detail, ...extra });
      if (override === phase) return false; // freeze here for screenshots
      await wait(ms);
      return alive();
    };

    this.set({ ...LOCKED_STATE, deviceKey });
    if (!(await step("starting", "Booting your Fiber node in this tab", 1100))) return;
    if (!(await step("connecting", "Dialling Proba's hub over a secure WebSocket", 900, { pubkey, ckbAddress, online: true }))) return;
    if (!(await step("registering", "Telling Proba your node's public key", 500))) return;
    await fetch("/api/me/node", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pubkey, ckbAddress }) });
    if (!alive()) return;

    if (!setUpBefore || override === "funding" || override === "opening_channel") {
      const sponsor = (await fetch("/api/me/sponsor", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).then((r) => r.json())) as { txHash: string | null };
      if (!(await step("funding", "Waiting for 600 testnet CKB from Proba's sponsor to confirm", 6000, { sponsorTxHash: sponsor.txHash }))) return;
      if (!(await step("opening_channel", "Opening a private channel to Proba's hub. This takes about 2 minutes on testnet.", 16000, { channel: { state: "AwaitingChannelReady", receivableShannons: 0n, spendableShannons: 0n } }))) return;
    } else {
      this.set({ sponsorTxHash: `0x${"7b2f".repeat(16)}` });
    }
    if (override === "error") {
      this.set({ phase: "error", error: "The channel did not confirm in time.", detail: "The channel did not confirm in time. Retrying opens a new one." });
      return;
    }
    localStorage.setItem(READY_KEY + me.account.id, "1");
    this.set({
      phase: "ready",
      detail: null,
      online: true,
      // Testers fund a small channel and mostly receive; builders fund one big enough to lock their budget.
      channel:
        this.binding.role === "builder"
          ? { state: "ChannelReady", receivableShannons: 600_000_000_000n, spendableShannons: 16_000_000_000_000n }
          : { state: "ChannelReady", receivableShannons: 590_000_000_000n, spendableShannons: 40_000_000_000n },
      backedUp: true,
      ...(override && COMING_BACK[override] ? { restoring: COMING_BACK[override](), ...(override === "came_back" ? { onChainShannons: 56_200_000_000n } : {}) } : {}),
    });
    if (override === "reopening") {
      // The hub closed the channel while the page is open.
      await wait(1500);
      if (!alive()) return;
      this.set({ reopening: true, channel: null, restoring: MOCK_RESTORING({ closeTxHash: null, waiting: "close" }, 0) });
      if (!(await step("opening_channel", "Channel: waiting for the blockchain to confirm", 0))) return;
      await sleep(settings.speed === "slow" ? 3_600_000 : 5000 * scale);
      if (!alive()) return;
      this.set({ phase: "ready", detail: null, reopening: false, channel: { state: "ChannelReady", receivableShannons: 590_000_000_000n, spendableShannons: 40_000_000_000n }, restoring: MOCK_RESTORING({}, 2) });
    }
    void fetch("/api/me/presence", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  }

  async restoreChannel(): Promise<void> {
    await sleep(700);
    this.set({ phase: "restoring", lostShannons: null, restoring: MOCK_RESTORING(), detail: "Claiming your channel's balance back" });
  }

  async startNewChannel(): Promise<void> {
    await sleep(700);
    this.set({ phase: "awaiting_approval", lostShannons: null, abandoned: { since: new Date(), strandedShannons: 28_100_000_000n }, detail: "Your new channel opens once your approved earnings cover its deposit" });
  }

  async cashOut(address: string): Promise<void> {
    const { channel } = this.state;
    const onChain = this.state.onChainShannons ?? 0n;
    if (!channel && onChain === 0n) throw new Error("This wallet has nothing to cash out.");
    await sleep(900);
    if (channel) this.set({ channel: { ...channel, state: "ShuttingDown" } });
    await sleep(1500);
    this.set({ channel: null, onChainShannons: 0n, cashOut: { at: new Date(), to: address, shannons: (channel ? channel.spendableShannons + 10_000_000_000n : 0n) + onChain } });
  }

  async stop(): Promise<void> {
    this.run++;
    this.set({ ...LOCKED_STATE });
  }

  async issueInvoice(amountShannons: bigint, description: string): Promise<{ invoice: string; paymentHash: string }> {
    if (this.state.phase === "locked" || this.state.phase === "starting" || this.state.phase === "other_tab" || this.state.phase === "error") {
      throw new Error("Your wallet is not running yet.");
    }
    await sleep(250);
    void amountShannons;
    void description;
    return { invoice: fakeInvoice("fibt"), paymentHash: `0x${liveRandomHex(32)}` };
  }

  async payInvoice(invoice: string, _opts?: { tlcExpiryLimitMs?: bigint; timeoutMs?: number }): Promise<PayResult> {
    if (this.state.phase !== "ready") return { paymentHash: "", status: "Failed", preimage: null, failedError: "Your wallet is still setting up." };
    if (invoice.startsWith("fibb")) return { paymentHash: "", status: "Failed", preimage: null, failedError: "This invoice is for another network." };
    const r = await onInvoicePaid(invoice);
    await sleep(700 + Math.random() * 600);
    if (r.kind === "tranche") return { paymentHash: r.paymentHash ?? "", status: "Inflight", preimage: null, failedError: null };
    const ch = this.state.channel;
    if (ch) this.set({ channel: { ...ch, spendableShannons: ch.spendableShannons - 4_000_000_000n } });
    if (r.kind === "app") return { paymentHash: r.paymentHash ?? "", status: "Success", preimage: r.preimage ?? null, failedError: null };
    return { paymentHash: `0x${liveRandomHex(32)}`, status: "Success", preimage: `0x${liveRandomHex(32)}`, failedError: null };
  }

  async fulfilInvoiceRequests(): Promise<number> {
    const res = await fetch("/api/me/invoice-requests");
    if (!res.ok) return 0;
    const { requests } = (await res.json()) as { requests: Array<{ payoutId: string; amountShannons: string; description: string }> };
    for (const req of requests) {
      const { invoice } = await this.issueInvoice(BigInt(req.amountShannons), req.description);
      await fetch(`/api/payouts/${req.payoutId}/invoice`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ invoice }) });
    }
    return requests.length;
  }
}
