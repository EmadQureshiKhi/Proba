/**
 * The real WalletController: runs the user's Fiber node in this tab and keeps it useful.
 *
 * start(keys): boot fiber-js -> connect to the hub -> register the pubkey -> make sure a channel exists
 * (a deposit from Proba, then a private channel to the hub, about 2 minutes, in the background) -> ready.
 * Testnet rules: the deposit is a free top-up at sign-up. Mainnet rules: real money, so a tester's deposit comes
 * from their own first earnings (they earn before it, "awaiting_approval"), and builders deposit their own CKB
 * ("awaiting_deposit").
 * While ready it sends presence (which wakes payouts queued while this tab was closed), issues invoices for
 * payouts the server is waiting on, refreshes the channel view, and reconnects if the hub drops.
 *
 * The hub closes a channel alone when its wallet leaves a payment unanswered for 30 seconds, such as a laptop that fell
 * asleep at the wrong moment. This node would only see that when it next looks at the chain, up to five minutes later,
 * so Proba's server tells the wallet. It then opens a new channel by itself, and collects the old one's balance from
 * the chain once Fiber's delay (about four hours) is over.
 */
import { ApiCallError, api, type HubInfo } from "../api/client";
import { setDisplayRate } from "../lib/rate";
import { ChainAwayError, pickChainNode } from "./chain-node";
import { backUpChannels, listBackups, openChannelKeys } from "./channel-backup";
import { claimChannel } from "./channel-restore";
import { sendAll } from "./send-all";
import type { ChannelDto, InvoiceRequestDto } from "@proba/shared";
import { ChannelGaveUpError, ChannelNotFundedError, NEGOTIATING, WalletNode, reopenDelayMs, sleep, type ChannelView, type HubSide, type NodeKeys } from "./node";
import { acquireNodeLock, nodeLockFree } from "./leader";
import { LOCKED_STATE, type ComingBack, type PayResult, type WalletController, type WalletState } from "./controller";
import { NETWORK } from "../lib/network";
import { deviceId } from "../lib/device";

const CKB = 100_000_000n;
const CHANNEL_FUNDING = { tester: 500n * CKB, builder: 4800n * CKB } as const;
/** A leftover cell on chain needs 61 CKB; opening a channel from a deposit keeps 62 (plus fee room) behind. */
const KEEP_ON_CHAIN = 62n * CKB;
/** Mainnet rules: the smallest deposit a builder can open a channel with (it funds their tranches). */
const MIN_BUILDER_DEPOSIT = 1_000n * CKB;
/** Mainnet rules: a builder's further deposit opens another channel once at least this much has arrived. */
const MIN_BUILDER_TOP_UP = 200n * CKB;
/** A closing channel also returns each side's 100 CKB reserve, which its balance does not count. */
const CASH_OUT_RESERVE = 100n * CKB;
/** The smallest cell a CKB address can hold, with room for the fee of sending it. */
const MIN_ON_CHAIN = 62n * CKB;
/** A balance back from a closed channel is a network fee or two short of what went in. A leftover cell needs only 61 CKB, so that much may be missing. */
const FEES_SHORT = (9n * CKB) / 10n;
/** A deposit that is not to be had now. A wallet whose old balance is on its way waits for that instead. */
const NO_DEPOSIT_NOW: ReadonlySet<string> = new Set(["deposit_after_earnings", "deposit_after_first_approval", "limit_reached", "sponsor_pool_empty", "hub_out_of_funds"]);
/** How often the wallet looks whether a closed channel's balance can be collected. */
const COLLECT_MS = 60_000;
/** A cash-out is in a block after half a minute; one that is not there after this long was dropped by the network. */
const SWEEP_MS = 10 * 60_000;
/** Openings the hub turned down before the wallet stops and says so: about three and a half minutes of trying. */
const OPEN_ATTEMPTS = 8;
/** Starts of the wallet's node, each on a public CKB node that answers, before the wallet says that none does. */
const START_ATTEMPTS = 3;

export class WalletRetiredError extends Error {
  constructor() {
    super("This browser's wallet was replaced by a newer one on your account.");
    this.name = "WalletRetiredError";
  }
}

/** Mainnet rules: the passkey answered with another key, so this is not the wallet on the account. */
export class WalletMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WalletMismatchError";
  }
}

/** The phases in which the wallet waits for something and tries again by itself. */
const WAITING: ReadonlySet<WalletState["phase"]> = new Set(["awaiting_approval", "awaiting_deposit", "restoring"]);

/** An answer that asking again in a minute would not change. Anything else is a network or a server that was away for a moment. */
function isFinal(err: unknown): boolean {
  if (err instanceof ApiCallError) return err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429 && err.code !== "sponsorship_busy";
  return err instanceof ChannelNotFundedError || err instanceof ChannelGaveUpError;
}

/** What the wallet knows between a start and a stop. */
class Session {
  /** Channels one side closed alone, from Proba's server. This node's own list can show them as open for minutes more. */
  readonly gone = new Set<string>();
  /** Those of them that the server has written down: from then on it gives a deposit for the next channel. */
  readonly reported = new Set<string>();
  /** The channels that were open at the last look, so that one missing at the next is noticed. */
  open: ReadonlySet<string> = new Set();
  /** Channels the owner is cashing out. */
  readonly leaving = new Set<string>();
  /** Approved pay is waiting for this wallet, from the last presence. */
  payoutsWaiting = false;
  ensuring: Promise<"ready" | "waiting"> | null = null;
  reopening = false;
  collecting = false;
  /** What a closed channel's balance waits for, and why it cannot be collected, by channel. */
  readonly waits = new Map<string, Pick<ComingBack, "waiting" | "problem">>();
  readonly failures = new Map<string, number>();
  /** The last cash-out from the wallet's own address, until the network shows that it has gone. */
  swept: { before: bigint; sent: bigint; until: number } | null = null;
}

async function fingerprint(keys: NodeKeys): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", keys.fiberKey as unknown as ArrayBuffer);
  return [...new Uint8Array(d).slice(0, 6)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export class BrowserWalletController implements WalletController {
  private state: WalletState = { ...LOCKED_STATE };
  private readonly listeners = new Set<(s: WalletState) => void>();
  private node: WalletNode | null = null;
  private release: (() => void) | null = null;
  private timers: ReturnType<typeof setInterval>[] = [];
  private events: EventSource | null = null;
  private fulfilling = false;
  private hub: HubInfo | null = null;
  /** awaiting_approval / awaiting_deposit / restoring: the last time we tried again, so loops do not hammer. */
  private lastRetry = 0;
  private session = new Session();

  constructor(private readonly opts: { accountId: string; role: "builder" | "tester" | "operator" }) {}

  getState(): WalletState {
    return this.state;
  }

  subscribe(listener: (s: WalletState) => void): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => this.listeners.delete(listener);
  }

  private set(patch: Partial<WalletState>): void {
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l(this.state);
  }

  /** From something that takes a while for `node`: it has nothing more to say once that wallet was stopped. */
  private say(node: WalletNode, patch: Partial<WalletState>): void {
    if (this.node === node) this.set(patch);
  }

  /** CKB at the wallet's own address. What was just sent away still counts there until it is in a block: not to be offered, or put into a channel, twice. */
  private async atAddress(node: WalletNode): Promise<bigint> {
    const seen = await node.onChainShannons();
    const { swept } = this.session;
    if (!swept) return seen;
    if (seen >= swept.before && Date.now() < swept.until) return seen - swept.sent;
    this.session.swept = null;
    return seen;
  }

  private starting: Promise<void> | null = null;
  /** Goes up whenever the wallet stops: a start that was still on its way then ends by itself. */
  private stops = 0;

  /**
   * One start at a time. Unlock pressed while sign-in is still starting the wallet joins that start: a second one
   * would find this wallet's lock taken (by the first), and say that Proba is open in another tab.
   */
  start(keys: NodeKeys, opts: { deviceKey?: boolean } = {}): Promise<void> {
    if (this.starting) return this.starting;
    const run = this.run(keys, opts).finally(() => {
      if (this.starting === run) this.starting = null;
    });
    return (this.starting = run);
  }

  private async run(keys: NodeKeys, opts: { deviceKey?: boolean }): Promise<void> {
    if (this.node) {
      // Trying again after setup stopped: begin from a clean node, or the retry would do nothing.
      if (this.state.phase !== "error") return;
      await this.shutDown();
    }
    this.keys = { keys, opts };
    this.stopTakeover();
    const stops = this.stops;
    const left = () => this.stops !== stops;
    this.set({ ...LOCKED_STATE, phase: "starting", detail: "Starting your wallet", deviceKey: Boolean(opts.deviceKey) });
    try {
      const boot = this.boot(keys, left);
      this.booting = boot;
      const node = await boot.finally(() => (this.booting = null));
      if (!node) return;
      this.set({ phase: "connecting", pubkey: node.pubkey, ckbAddress: node.ckbAddress, detail: "Connecting to the Proba hub" });
      await node.ensureConnected();
      if (left()) return;
      this.set({ online: true, phase: "registering", detail: "Registering your wallet" });
      try {
        const reg = await api<{ replaced: boolean }>("/api/me/node", { body: { pubkey: node.pubkey, ckbAddress: node.ckbAddress, deviceId: deviceId() } });
        if (reg.replaced) this.set({ detail: "New wallet set up" });
      } catch (err) {
        if (err instanceof ApiCallError && err.code === "node_retired") throw new WalletRetiredError();
        if (err instanceof ApiCallError && err.code === "wallet_open_elsewhere") return this.yieldToOtherDevice();
        if (err instanceof ApiCallError && err.code === "other_wallet") {
          // Stop it: a wallet that is not the account's must not run, and the next unlock starts the right one.
          await this.shutDown();
          this.set({ ...LOCKED_STATE });
          throw new WalletMismatchError(err.message);
        }
        throw err;
      }
      // One may have closed while Proba was shut, and this node would still take it for open.
      await this.lookAtClosed();
      const channel = await this.ensureChannel(node);
      if (left()) return;
      if (channel === "ready") this.set({ phase: "ready", detail: null, error: null, reopening: false });
      await this.refreshChannel();
      if (left()) return;
      this.startLoops();
      await this.presence().catch(() => undefined);
      await this.fulfilInvoiceRequests().catch(() => undefined);
    } catch (err) {
      // Signed out or locked meanwhile: what the stopped node complains about is nobody's problem.
      if (left() && !(err instanceof WalletMismatchError)) return;
      if (!(err instanceof WalletMismatchError)) this.set({ phase: "error", error: (err as Error).message, detail: null });
      throw err;
    }
  }

  private booting: Promise<WalletNode | null> | null = null;

  /**
   * Take this wallet's lock and start its node. Only a wallet that runs keeps the lock: when the start fails, or the
   * wallet was stopped meanwhile, it goes back at once, or the next try would find it taken by nobody. Null: not started.
   */
  private async boot(keys: NodeKeys, left: () => boolean): Promise<WalletNode | null> {
    const release = await acquireNodeLock(this.opts.accountId);
    if (!release) {
      if (!left()) this.waitForOtherTab();
      return null;
    }
    try {
      const hub = await api<HubInfo>("/api/hub");
      if (left()) return null;
      if (hub.network !== NETWORK) throw new Error(`This page is built for ${NETWORK} but the server runs ${hub.network}. Reload Proba.`);
      this.hub = hub;
      setDisplayRate(hub.ckbUsdRate);
      // The channel's keys live only in this browser's storage: ask the browser not to evict it under pressure.
      void navigator.storage?.persist?.().catch(() => false);
      this.dbPrefix = `/proba-${await fingerprint(keys)}`;
      const node = await this.startNode(hub, keys, left);
      if (left()) {
        await node.stop();
        return null;
      }
      this.node = node;
      this.release = release;
      return node;
    } finally {
      if (this.release !== release) release();
    }
  }

  /** Start the wallet's node on a public CKB node that answers, and on another one when it stops answering meanwhile. */
  private async startNode(hub: HubInfo, keys: NodeKeys, left: () => boolean): Promise<WalletNode> {
    const all = hub.ckbRpcUrls ?? [hub.ckbRpcUrl];
    for (let attempt = 1; ; attempt++) {
      const others = all.filter((url) => attempt === 1 || url !== hub.ckbRpcUrl);
      hub.ckbRpcUrl = await pickChainNode(others.length ? others : all);
      const node = new WalletNode(hub, this.dbPrefix);
      try {
        await node.start(keys);
        return node;
      } catch (err) {
        if (!(err instanceof ChainAwayError) || attempt >= START_ATTEMPTS || left()) throw err;
      }
    }
  }

  private otherTab: AbortController | null = null;

  /** Another tab runs this wallet: say so, and start here as soon as that tab closes or signs out. */
  private waitForOtherTab(): void {
    this.set({ phase: "other_tab", detail: "Proba is open in another tab" });
    const waiting = new AbortController();
    this.otherTab = waiting;
    void nodeLockFree(this.opts.accountId, waiting.signal).then(
      () => {
        if (!waiting.signal.aborted && this.keys && this.state.phase === "other_tab") void this.start(this.keys.keys, this.keys.opts).catch(() => undefined);
      },
      () => undefined,
    );
  }

  private lastPresence = 0;

  /** Presence heartbeat; under mainnet rules it also keeps this device the wallet's holder. */
  private async presence(): Promise<void> {
    const session = this.session;
    this.lastPresence = Date.now();
    try {
      const r = await api<{ closedChannels?: string[]; payoutsWaiting?: boolean }>("/api/me/presence", { body: { deviceId: deviceId() } });
      session.payoutsWaiting = r.payoutsWaiting ?? false;
      // The live event may have been missed: a sleeping computer hears nothing.
      if (r.closedChannels?.some((id) => !session.reported.has(id))) await this.lookAtClosed();
    } catch (err) {
      if (err instanceof ApiCallError && err.code === "wallet_open_elsewhere") await this.yieldToOtherDevice();
    }
  }

  /** Stop the node and everything around it, and let go of this wallet's lock. */
  private async shutDown(): Promise<void> {
    this.stops++;
    this.otherTab?.abort();
    // A node that is just booting stops itself and gives the lock back; the next wallet has to wait for that.
    await Promise.race([this.booting?.catch(() => undefined), sleep(this.booting ? 15_000 : 0)]);
    this.watchPage(false);
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.events?.close();
    this.events = null;
    const node = this.node;
    this.node = null;
    this.session = new Session();
    await node?.stop().catch(() => undefined);
    this.release?.();
    this.release = null;
  }

  /** Mainnet rules: the wallet runs on another device; stop here so two copies never diverge. */
  private async yieldToOtherDevice(): Promise<void> {
    await this.shutDown();
    this.set({ ...LOCKED_STATE, phase: "other_device", detail: "Your wallet is open on another device" });
    // Take over by itself once the other device has been quiet long enough: the server says so by accepting this
    // device's presence. While the other device keeps reporting, this one keeps waiting.
    this.stopTakeover();
    this.takeover = setInterval(() => {
      void api("/api/me/presence", { body: { deviceId: deviceId() } }).then(
        () => {
          this.stopTakeover();
          if (this.keys && this.state.phase === "other_device") void this.start(this.keys.keys, this.keys.opts);
        },
        () => undefined,
      );
    }, 20_000);
  }

  private keys: { keys: NodeKeys; opts: { deviceKey?: boolean } } | null = null;
  private dbPrefix = "";
  private backedUpIds = new Set<string>();
  private takeover: ReturnType<typeof setInterval> | null = null;
  private stopTakeover(): void {
    if (this.takeover) clearInterval(this.takeover);
    this.takeover = null;
  }

  private get mainnetRules(): boolean {
    return this.hub?.rules === "mainnet";
  }

  /** The opener's side of a new channel for this role; null: a mainnet-rules builder funds from their deposit. */
  private channelFunding(): bigint | null {
    const role = this.opts.role === "builder" ? "builder" : "tester";
    const configured = this.hub?.channelFunding?.[role];
    if (configured === null) return null;
    return configured !== undefined ? BigInt(configured) : CHANNEL_FUNDING[role];
  }

  /** This node's channels that work or will: none that is closed or closing, also when only the hub knows it yet. */
  private usable(all: ChannelView[]): ChannelView[] {
    const { gone, leaving } = this.session;
    return all.filter((c) => c.stateName !== "Closed" && c.stateName !== "ShuttingDown" && !gone.has(c.channelId) && !leaving.has(c.channelId));
  }

  /**
   * Make sure a channel to the hub exists or is opening. Returns "waiting" when it cannot open yet: under mainnet rules
   * the tester has no approved step or the wallet needs a deposit at its own address, or a closed channel's balance has
   * to come back first. One at a time: a second call joins the first, or the wallet would open two.
   */
  private ensureChannel(node: WalletNode): Promise<"ready" | "waiting"> {
    const session = this.session;
    session.ensuring ??= this.openOrWait(node).finally(() => (session.ensuring = null));
    return session.ensuring;
  }

  private async openOrWait(node: WalletNode, attempt = 1): Promise<"ready" | "waiting"> {
    const existing = await node.channels();
    const usable = this.usable(existing);
    if (usable.some((c) => c.stateName === "ChannelReady")) return "ready";
    const opening = usable.length > 0;
    if (this.unclaimed().length > 0) this.say(node, { reopening: true });
    if (!opening && this.mainnetRules && existing.length === 0) {
      // The same passkey restored this wallet in a browser without its channel data. Fiber keeps a channel's
      // signing keys only in the browser that opened it, so that channel's balance cannot move from here; the same
      // wallet may simply be running on another device that still has it. The owner decides (startNewChannel).
      const server = await api<ChannelDto>("/api/me/channel").catch(() => null);
      // One the hub was still agreeing on when a page went away never had money in it; a closing one is no longer lost.
      const lost = server?.channels.filter((c) => c.state !== "Closed" && c.state !== "ShuttingDown" && !NEGOTIATING.has(c.state) && !this.session.gone.has(c.channelId)) ?? [];
      if (lost.length > 0) {
        const reserves = BigInt(lost.length) * CASH_OUT_RESERVE;
        const backups = new Set((await listBackups().catch(() => [])).map((b) => b.channelId));
        this.say(node, {
          phase: "lost_channel",
          detail: "This browser has no data for your wallet's channel",
          error: null,
          lostShannons: lost.reduce((a, c) => a + BigInt(c.spendableShannons), 0n) + reserves,
          lostRecoverable: lost.every((c) => backups.has(c.channelId)),
        });
        return "waiting";
      }
    }
    // The new channel is any but these: this node may still list a closed one as ready.
    const before = new Set(existing.filter((c) => !usable.includes(c)).map((c) => c.channelId));
    if (!opening) {
      const wanted = this.channelFunding();
      // A mainnet-rules builder brings their own CKB; everybody else gets a deposit.
      const needed = wanted === null ? MIN_BUILDER_DEPOSIT : wanted + KEEP_ON_CHAIN;
      let onChain = await this.atAddress(node).catch(() => 0n);
      this.say(node, { onChainShannons: onChain });
      const enough = needed - FEES_SHORT;
      if (wanted !== null && onChain < enough) {
        if ((await this.askForDeposit(node)) === "later") return "waiting";
        // The deposit may already have been used (a cash-out took it): then the wallet needs CKB of its own.
        for (let i = 0; i < 10 && onChain < enough && this.node === node; i++) {
          onChain = await this.atAddress(node).catch(() => onChain);
          if (onChain < enough) await sleep(3000);
        }
        this.say(node, { onChainShannons: onChain });
      }
      if (this.node !== node) return "waiting";
      if (onChain < enough) return this.waitForDeposit(node, needed, onChain);
      // All of it goes into the channel but what a leftover cell keeps, unless that is only small change.
      const funding = wanted !== null && onChain - needed < KEEP_ON_CHAIN ? wanted : onChain - KEEP_ON_CHAIN;
      this.say(node, { phase: "opening_channel", detail: "Opening your payment channel (about 2 minutes)", depositNeededShannons: null });
      for (const c of [...existing, ...(await node.openings())]) before.add(c.channelId);
      for (let i = 0; ; i++) {
        try {
          await node.openChannelToHub(funding);
          break;
        } catch (err) {
          // The node's wallet can lag the chain by a block or two after a deposit confirms.
          if (i >= 20 || this.node !== node) throw err;
          await sleep(3000);
        }
      }
    } else {
      this.say(node, { phase: "opening_channel", detail: "Opening your payment channel (about 2 minutes)" });
    }
    try {
      await node.waitChannelReady(6 * 60_000, (s) => this.say(node, { detail: `Channel: ${humanState(s)}` }), { before, askHub });
    } catch (err) {
      if (!(err instanceof ChannelGaveUpError) || attempt >= OPEN_ATTEMPTS || this.node !== node) throw err;
      if ((await askHub().catch(() => null))?.fundsNewChannels === false) throw new ChannelNotFundedError();
      this.say(node, { detail: "Other wallets are opening right now. Yours tries again by itself in a few seconds" });
      await sleep(reopenDelayMs(attempt));
      // The page may have locked the wallet, or another device may have taken it over, while this waited.
      if (this.node !== node) throw err;
      return this.openOrWait(node, attempt + 1);
    }
    // The deposit now sits in the channel; what stays at the address is the leftover cell.
    this.say(node, { onChainShannons: await this.atAddress(node).catch(() => null) });
    return "ready";
  }

  /** Ask Proba for the deposit (testnet: a free top-up; mainnet rules: paid from the tester's approved earnings). */
  private async askForDeposit(node: WalletNode): Promise<"sent" | "later"> {
    const funding = () => this.say(node, { phase: "funding", detail: this.mainnetRules ? "Receiving your wallet deposit" : "Getting free testnet CKB for your wallet" });
    // A wallet that waits asks again every now and then: its screen changes only once there is a deposit.
    if (this.state.phase !== "awaiting_approval" && this.state.phase !== "restoring") funding();
    try {
      const s = await api<{ txHash: string | null }>("/api/me/sponsor", { method: "POST" });
      funding();
      this.say(node, { sponsorTxHash: s.txHash });
    } catch (err) {
      if (!(err instanceof ApiCallError) || !NO_DEPOSIT_NOW.has(err.code)) throw err;
      if (this.balanceComesBack()) {
        this.waitForBalance(node);
        return "later";
      }
      if (err.code !== "deposit_after_earnings" && err.code !== "deposit_after_first_approval") throw err;
      this.say(node, { phase: "awaiting_approval", detail: "Your wallet's channel opens once your approved earnings cover its deposit", error: null });
      return "later";
    }
    const deadline = Date.now() + 5 * 60_000;
    for (;;) {
      const st = await api<{ sponsorship: { status: string; txHash: string | null } | null }>("/api/me/sponsor");
      if (st.sponsorship?.status === "committed") return "sent";
      if (st.sponsorship?.status === "failed") throw new Error("The deposit failed. Try again in a minute.");
      // It went with an earlier channel after all: this wallet needs another one.
      if (st.sponsorship?.status === "closed") throw new Error("The deposit was used by an earlier channel. Try again in a minute.");
      if (this.node !== node) return "later";
      if (Date.now() > deadline) throw new Error("The deposit is taking too long.");
      await sleep(2000);
    }
  }

  private waitForDeposit(node: WalletNode, needed: bigint, onChain: bigint): "waiting" {
    if (this.balanceComesBack()) return this.waitForBalance(node);
    this.say(node, {
      phase: "awaiting_deposit",
      depositNeededShannons: needed,
      onChainShannons: onChain,
      detail: "Send CKB to your wallet address to open its channel",
      error: null,
    });
    return "waiting";
  }

  /** Nothing to open a channel with until the closed one's balance is back. */
  private waitForBalance(node: WalletNode): "waiting" {
    this.say(node, { phase: "restoring", detail: "Your closed channel's balance is on its way back", channel: null, lostShannons: null, depositNeededShannons: null, error: null });
    return "waiting";
  }

  /** Closed channels whose balance is still on chain. */
  private unclaimed(): ComingBack[] {
    return this.state.restoring?.channels.filter((c) => !c.claimTxHash) ?? [];
  }

  /** Whether this browser will get any of it. */
  private balanceComesBack(): boolean {
    return this.unclaimed().some((c) => c.waiting !== "key");
  }

  /**
   * Open a channel, or go on opening it, and show how that went. A wallet that was waiting, maybe for hours with nobody
   * looking, goes on waiting when the network or Proba was away for a moment. Returns whether trying again can help.
   */
  private async getReady(node: WalletNode): Promise<"done" | "again" | "failed"> {
    const { phase, detail, depositNeededShannons } = this.state;
    try {
      const r = await this.ensureChannel(node);
      if (this.node !== node || r !== "ready") return "done";
      this.set({ phase: "ready", detail: null, error: null, lostShannons: null, reopening: false });
    } catch (err) {
      if (this.node !== node) return "done";
      const final = isFinal(err);
      if (!final && WAITING.has(phase)) {
        console.warn("getting the next channel, trying again soon", err);
        this.set({ phase, detail, depositNeededShannons, error: null });
      } else this.set({ phase: "error", error: (err as Error).message, detail: null });
      return final ? "failed" : "again";
    }
    await this.refreshChannel().catch(() => undefined);
    // Wakes the payouts that waited for this channel.
    await this.presence().catch(() => undefined);
    return "done";
  }

  /** While waiting for an approval, a deposit or an old balance, try again now and then, sooner after a relevant event. */
  private async retryWaiting(force = false): Promise<void> {
    const node = this.node;
    const { phase } = this.state;
    if (!node || !WAITING.has(phase)) return;
    if (!force && Date.now() - this.lastRetry < (phase === "restoring" ? COLLECT_MS : 20_000)) return;
    this.lastRetry = Date.now();
    if (phase === "awaiting_deposit") {
      const onChain = await this.atAddress(node).catch(() => null);
      if (onChain === null) return;
      this.set({ onChainShannons: onChain });
      if (onChain < (this.state.depositNeededShannons ?? 0n) - FEES_SHORT) return;
    }
    await this.getReady(node);
  }

  /**
   * The wallet has no channel left while Proba is open: get the next one, with nothing to press. `lost`: channels that
   * closed without the owner's doing (none after a cash-out, when approved pay asks for the next channel).
   */
  private async reopen(node: WalletNode, lost: string[]): Promise<void> {
    const session = this.session;
    if (session.reopening) return;
    session.reopening = true;
    const detail = "Getting your next payment channel ready";
    this.set({ phase: "opening_channel", detail, channel: null, reopening: lost.length > 0 });
    try {
      // Only this node knows yet: it closed the channel itself, and the hub sees that on chain a few minutes later.
      // Until then the server keeps the deposit for the old channel.
      for (let i = 0; i < 60 && this.node === node && lost.some((id) => !session.reported.has(id)); i++) {
        await sleep(10_000);
        await this.lookAtClosed();
      }
      for (const id of lost) session.gone.add(id);
      for (let attempt = 1; this.node === node; attempt++) {
        const r = await this.getReady(node);
        // A computer that just woke up has no network for a moment, or for as long as its owner is on a train.
        if (this.state.phase !== "error" || (attempt >= 4 && r !== "again") || this.node !== node) return;
        this.set({ phase: "opening_channel", error: null, detail: `That did not work just now. Trying again in ${attempt < 6 ? "a few seconds" : "a minute"}` });
        await sleep(Math.min(attempt * 10_000, 60_000));
      }
    } finally {
      session.reopening = false;
    }
  }

  /**
   * Back up every ready channel's keys (encrypted with a key from the wallet's own secret, so from its passkey).
   * Runs as soon as a channel is ready and again on each start for any channel without a backup.
   */
  private async backUp(channelIds: string[]): Promise<void> {
    const { node } = this;
    const keys = this.keys?.keys;
    if (!keys || !node || !this.dbPrefix) return;
    try {
      const { done, missing } = await backUpChannels(this.dbPrefix, keys.fiberKey, channelIds);
      for (const id of channelIds) if (!missing.includes(id)) this.backedUpIds.add(id);
      void done;
      this.say(node, { backedUp: missing.length === 0 });
    } catch {
      this.say(node, { backedUp: false });
    }
  }

  /** Show the closed channels whose balance is on its way (or came back in the past day). */
  private showComingBack(r: ChannelDto["restoring"]): void {
    const { waits } = this.session;
    this.set({
      restoring: r
        ? {
            since: new Date(r.since),
            channels: r.channels.map((c) => ({
              channelId: c.channelId,
              shannons: BigInt(c.shannons),
              heldShannons: BigInt(c.heldShannons),
              heldUntil: c.heldUntil ? new Date(c.heldUntil) : null,
              closeTxHash: c.closeTxHash,
              claimTxHash: c.claimTxHash,
              ...(c.claimTxHash ? { waiting: null, problem: null } : (waits.get(c.channelId) ?? { waiting: c.closeTxHash ? "settlement" : "close", problem: null })),
            })),
          }
        : null,
    });
  }

  /** Ask the server which channels closed: stop using them, say what comes back, and collect what can be collected. */
  private async lookAtClosed(): Promise<void> {
    const session = this.session;
    const server = await api<ChannelDto>("/api/me/channel").catch(() => null);
    if (!server || this.session !== session || !this.node) return;
    const restoring = server.restoring ?? null;
    this.showComingBack(restoring);
    const fresh = restoring?.channels.filter((c) => !session.reported.has(c.channelId)) ?? [];
    for (const c of fresh) {
      session.gone.add(c.channelId);
      session.reported.add(c.channelId);
    }
    if (restoring?.channels.some((c) => !c.claimTxHash)) void this.collect(restoring).catch((err: unknown) => console.warn("collecting a closed channel's balance", err));
    if (fresh.length === 0) return;
    await this.refreshChannel();
    // It had asked for CKB because the server still counted the old channel's deposit as in use, or had taken the closed
    // channel for one that only another browser has. Both are over.
    if (this.session === session && this.node && ["awaiting_deposit", "lost_channel"].includes(this.state.phase)) void this.getReady(this.node);
  }

  /**
   * Bring the balance of closed channels back to the wallet's own address: wait for the close to confirm, for Fiber's
   * delay and for the hub to take its side, then sign the claim with the channel's key from its backup. Runs every
   * minute while Proba is open and again on each start, whatever else the wallet is doing.
   */
  private async collect(restoring: NonNullable<ChannelDto["restoring"]>): Promise<void> {
    const { session, node, hub, dbPrefix } = this;
    const fiberKey = this.keys?.keys.fiberKey;
    if (session.collecting || !node || !hub || !fiberKey || !node.fundingLock) return;
    session.collecting = true;
    const open = restoring.channels.filter((c) => !c.claimTxHash);
    let claimed = 0n;
    let soon = false;
    try {
      // One that closed before its keys were backed up: they are still in this browser, if it is the one that opened it.
      await backUpChannels(dbPrefix, fiberKey, open.map((c) => c.channelId));
      const backups = await listBackups();
      for (const c of open) {
        const wait = (waiting: ComingBack["waiting"], problem: string | null = null) => session.waits.set(c.channelId, { waiting, problem });
        const backup = backups.find((b) => b.channelId === c.channelId);
        if (!backup) {
          wait("key", "This browser has no key for this channel. Open Proba in the browser that opened it.");
          continue;
        }
        if (!c.closeTxHash) {
          wait("close");
          continue;
        }
        try {
          const { tlcBaseKey } = await openChannelKeys(fiberKey, c.channelId, backup);
          const res = await claimChannel({ network: NETWORK, rpcUrl: hub.ckbRpcUrl, tlcBaseKey, closeTxHash: c.closeTxHash, toLock: node.fundingLock });
          if (this.session !== session) return;
          if (res.status === "claimed") {
            await api("/api/me/channel-restored", { body: { channelId: c.channelId, txHash: res.txHash, shannons: res.shannons.toString() } });
            Object.assign(c, { claimTxHash: res.txHash, shannons: res.shannons.toString(), heldShannons: "0" });
            claimed += res.shannons;
          } else if (res.status === "claiming") {
            wait("claim");
            soon = true;
          } else if (res.status === "waiting_close") wait("close");
          else if (res.status === "waiting_delay") wait("settlement");
          else wait("settlement", `It could not be collected: ${res.reason}.`);
          session.failures.delete(c.channelId);
        } catch (err) {
          // The chain's public node says no now and then; only a claim that keeps failing is worth a word.
          const n = (session.failures.get(c.channelId) ?? 0) + 1;
          session.failures.set(c.channelId, n);
          console.warn("claiming a closed channel", err);
          if (n >= 5) wait("settlement", `Collecting it did not work the last ${n} times. Your wallet keeps trying every minute.`);
        }
      }
      if (this.session !== session) return;
      this.showComingBack(restoring);
      if (claimed > 0n) {
        // What counts the wallet's CKB can be a block behind; asking for the next channel before that would find nothing.
        for (let i = 0; i < 20 && this.session === session; i++) {
          const onChain = await this.atAddress(node).catch(() => null);
          if (onChain !== null) this.say(node, { onChainShannons: onChain });
          if (onChain !== null && onChain >= claimed) break;
          await sleep(3000);
        }
        if (this.session === session) void this.retryWaiting(true);
      }
    } finally {
      session.collecting = false;
      if (soon) setTimeout(() => this.session === session && void this.lookAtClosed(), 15_000);
    }
  }

  /** lost_channel with a key backup: the hub closes the channel; the wallet then claims its side back on chain. */
  async restoreChannel(): Promise<void> {
    const node = this.node;
    if (!node || this.state.phase !== "lost_channel") throw new Error("Your wallet's channel is not missing.");
    await api("/api/me/channel/recover", { body: { confirm: true, restore: true } }).catch((err: unknown) => {
      if (!(err instanceof ApiCallError && err.code === "recovery_in_progress")) throw err;
    });
    await this.lookAtClosed();
    this.waitForBalance(node);
    void this.getReady(node);
  }

  async startNewChannel(): Promise<void> {
    const node = this.node;
    if (!node || this.state.phase !== "lost_channel") throw new Error("Your wallet's channel is not missing.");
    const r = await api<{ strandedShannons?: string }>("/api/me/channel/recover", { body: { confirm: true, forfeit: true } }).catch((err: unknown) => {
      if (!(err instanceof ApiCallError && err.code === "recovery_in_progress")) throw err;
      return {} as { strandedShannons?: string };
    });
    this.set({ channel: null, lostShannons: null, abandoned: { since: new Date(), strandedShannons: BigInt(r.strandedShannons ?? "0") }, phase: "funding", detail: "Opening a new channel" });
    // The old channel is closing: the hub may list it for a few seconds more.
    await sleep(3000);
    await this.getReady(node);
  }

  private topUpWanted = false;
  wantTopUp(on: boolean): void {
    this.topUpWanted = on;
    if (on) this.lastTopUpCheck = 0;
  }

  async cashOut(address: string): Promise<void> {
    const { node, hub, session } = this;
    const ckbKey = this.keys?.keys.ckbKey;
    if (!node || !hub || !ckbKey) throw new Error("Unlock your wallet first.");
    if (session.ensuring) throw new Error("Your payment channel is still opening. Cash out once it is open.");
    const ready = this.usable(await node.channels()).filter((c) => c.stateName === "ChannelReady");
    const onChain = await this.atAddress(node).catch(() => 0n);
    if (ready.length === 0 && onChain < MIN_ON_CHAIN) throw new Error("This wallet has nothing to cash out.");
    const ask = (part: { channelId: string } | { onChain: true; txHash?: string; askedAt?: string }) =>
      api<{ script: { code_hash: string; hash_type: string; args: string }; askedAt?: string }>("/api/me/cashout", { body: { address, ...part } });
    // Every channel closes to the same outside address (a mainnet builder may hold more than one).
    let sent = 0n;
    for (const channel of ready) {
      const { script } = await ask({ channelId: channel.channelId });
      // Before it goes, or a look at the channels in between would take it for one that closed by itself.
      session.leaving.add(channel.channelId);
      session.open = new Set([...session.open].filter((id) => id !== channel.channelId));
      try {
        await node.cashOut(channel.channelId, script);
      } catch (err) {
        session.leaving.delete(channel.channelId);
        session.open = new Set([...session.open, channel.channelId]);
        throw err;
      }
      sent += channel.localBalance + CASH_OUT_RESERVE;
    }
    // What lies at the wallet's own address goes too: an earlier channel's balance, or what its channel left over.
    if (onChain >= MIN_ON_CHAIN && node.fundingLock) {
      try {
        const { script, askedAt } = await ask({ onChain: true });
        const r = await sendAll({ network: NETWORK, rpcUrl: hub.ckbRpcUrl, ckbKey, from: node.fundingLock, to: script });
        if (r) {
          sent += r.shannons;
          // The network's fee, or more than fits into one transaction.
          const left = onChain - r.shannons >= CKB ? onChain - r.shannons : 0n;
          session.swept = { before: onChain, sent: onChain - left, until: Date.now() + SWEEP_MS };
          this.say(node, { onChainShannons: left });
          void this.reportSent(() => ask({ onChain: true, txHash: r.txHash, askedAt }));
        } else if (ready.length === 0) throw new Error("What lies at your wallet's address is not enough to send to that address.");
      } catch (err) {
        // The channel is already on its way out; this part stays where it is and goes with the next cash-out.
        if (ready.length === 0) throw err;
        console.warn("sending what lies on chain", err);
      }
    }
    this.say(node, { detail: "Cashing out: your channel is closing", cashOut: { at: new Date(), to: address, shannons: sent } });
  }

  /** Tell the server about a transaction once its own look at the chain can find it: seconds after it was sent. */
  private async reportSent(report: () => Promise<unknown>): Promise<void> {
    for (let i = 0; i < 12; i++) {
      await sleep(i === 0 ? 1000 : 5000);
      const err = await report().then(
        () => null,
        (e: unknown) => e,
      );
      if (err === null || (err instanceof ApiCallError && err.code !== "not_on_chain")) return;
    }
  }

  /**
   * The page is going (closed, reloaded, navigated off): tell Proba before the node stops, so no payout starts to a
   * wallet about to vanish. fnn force-closes a channel whose peer leaves a payment unacknowledged for 30 s.
   */
  private readonly onPageHide = (): void => {
    if (this.node) this.goodbye();
  };

  /** Back from the back-forward cache: report presence again, which also wakes payouts that waited meanwhile. */
  private readonly onPageShow = (e: PageTransitionEvent): void => {
    if (e.persisted && this.node) void this.presence().catch(() => undefined);
  };

  private goodbye(): void {
    // keepalive lets the request outlive the page; the next presence (after unlock) clears it.
    void fetch("/api/me/presence", {
      method: "POST",
      keepalive: true,
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ deviceId: deviceId(), away: true }),
    }).catch(() => undefined);
  }

  /** Chrome froze this page (a background tab or the back-forward cache): its node cannot answer while frozen. */
  private readonly onFreeze = (): void => {
    if (this.node) this.goodbye();
  };

  private readonly onResume = (): void => {
    if (this.node) void this.presence().catch(() => undefined);
  };

  /** Back on this tab, maybe after a night's sleep: what happened meanwhile should show now, not in half a minute. */
  private readonly onVisible = (): void => {
    if (this.node && document.visibilityState === "visible" && Date.now() - this.lastPresence > 5_000) void this.presence().catch(() => undefined);
  };

  private watchPage(on: boolean): void {
    if (typeof window === "undefined") return;
    const method = on ? "addEventListener" : "removeEventListener";
    window[method]("pagehide", this.onPageHide);
    window[method]("pageshow", this.onPageShow as EventListener);
    document[method]("freeze", this.onFreeze);
    document[method]("resume", this.onResume);
    document[method]("visibilitychange", this.onVisible);
  }

  private startLoops(): void {
    this.watchPage(true);
    this.timers.push(setInterval(() => void this.presence().catch(() => undefined), 30_000));
    this.timers.push(setInterval(() => void this.fulfilInvoiceRequests().catch(() => undefined), 15_000));
    this.timers.push(setInterval(() => void this.refreshChannel().catch(() => undefined), 10_000));
    this.timers.push(setInterval(() => void this.checkConnection(), 10_000));
    this.timers.push(setInterval(() => void (this.unclaimed().length > 0 && this.lookAtClosed().catch(() => undefined)), COLLECT_MS));
    if (typeof EventSource !== "undefined") {
      this.events = new EventSource("/api/stream");
      this.events.addEventListener("payout.invoice_needed", () => void this.fulfilInvoiceRequests().catch(() => undefined));
      this.events.addEventListener("payout.paid", () => void this.refreshChannel().catch(() => undefined));
      this.events.addEventListener("wallet.channel_closed", () => void this.lookAtClosed().catch(() => undefined));
      // Mainnet rules: an approval is what unlocks a tester's deposit.
      for (const t of ["submission.decided", "payout.updated", "payout.waiting"]) this.events.addEventListener(t, () => void this.retryWaiting(true));
      // After a cash-out, approved pay is what asks for the next channel.
      for (const t of ["payout.invoice_needed", "payout.waiting"]) {
        this.events.addEventListener(t, () => {
          this.session.payoutsWaiting = true;
          if (this.state.phase === "ready" && this.session.open.size === 0) void this.refreshChannel().catch(() => undefined);
        });
      }
    }
  }

  private async checkConnection(): Promise<void> {
    const node = this.node;
    if (!node) return;
    const online = await node.connectedToHub().catch(() => false);
    if (online !== this.state.online) this.set({ online });
    if (!online) {
      await node.ensureConnected(10_000).then(
        () => {
          this.set({ online: true });
          void this.presence().catch(() => undefined);
        },
        () => undefined,
      );
    }
  }

  private lastTopUpCheck = 0;

  /**
   * Mainnet rules, builders: Fiber channels cannot grow, so CKB sent to the wallet's address after its first
   * channel opens a further channel to the hub (everything but the leftover cell's 62 CKB). Checked every 20 s.
   */
  private async topUp(node: WalletNode, all: ChannelView[]): Promise<void> {
    const { session } = this;
    if (!this.mainnetRules || this.channelFunding() !== null || this.state.phase !== "ready" || !this.topUpWanted) return;
    if (session.ensuring || this.usable(all).some((c) => c.stateName !== "ChannelReady")) return;
    if (Date.now() - this.lastTopUpCheck < 20_000) return;
    this.lastTopUpCheck = Date.now();
    const onChain = await this.atAddress(node).catch(() => null);
    if (onChain === null) return;
    this.say(node, { onChainShannons: onChain });
    if (onChain < MIN_BUILDER_TOP_UP + KEEP_ON_CHAIN) return;
    const funding = onChain - KEEP_ON_CHAIN;
    this.say(node, { toppingUpShannons: funding });
    try {
      const before = new Set([...all, ...(await node.openings())].map((c) => c.channelId));
      await node.openChannelToHub(funding);
      // The first channel is already ready: this waits for the new one.
      await node.waitChannelReady(6 * 60_000, undefined, { before, askHub });
      this.say(node, { onChainShannons: await this.atAddress(node).catch(() => null) });
      this.lastTopUpCheck = 0;
      await this.refreshChannel();
    } catch (err) {
      // The hub was busy: the CKB is still at the wallet's address, and the next look (in 20 s) opens it.
      if (!(err instanceof ChannelGaveUpError)) throw err;
      this.lastTopUpCheck = Date.now();
    } finally {
      this.say(node, { toppingUpShannons: null });
    }
  }

  private async refreshChannel(): Promise<void> {
    const node = this.node;
    if (!node) return;
    await this.retryWaiting();
    const session = this.session;
    const all = await node.channels();
    if (this.session !== session) return;
    const readyAll = this.usable(all).filter((c) => c.stateName === "ChannelReady");
    const oldChannelClosing = all.some((c) => c.stateName === "ChannelReady" && session.gone.has(c.channelId));
    if (oldChannelClosing !== this.state.oldChannelClosing) this.say(node, { oldChannelClosing });
    if (this.state.phase === "ready" && readyAll.length === 0 && !session.reopening) {
      const lost = [...session.open];
      session.open = new Set();
      // After a cash-out the wallet needs no channel until there is something to be paid; ask again, for that may have
      // been the pay that just left.
      if (lost.length === 0 && session.payoutsWaiting) await this.presence();
      if (this.session !== session) return;
      if (lost.length > 0 || session.payoutsWaiting) return void this.reopen(node, lost);
    }
    if (readyAll.length > 0) session.open = new Set(readyAll.map((c) => c.channelId));
    if (readyAll.some((c) => !this.backedUpIds.has(c.channelId))) void this.backUp(readyAll.map((c) => c.channelId));
    if (readyAll.length > 0) {
      // From this wallet's side: local is spendable; the hub's side is what it can still receive. Summed over every
      // ready channel (a mainnet builder's top-ups open further channels).
      const sum = (f: (c: ChannelView) => bigint) => readyAll.reduce((a, c) => a + f(c), 0n);
      this.say(node, { channel: { state: "ChannelReady", spendableShannons: sum((c) => c.localBalance), receivableShannons: sum((c) => c.remoteBalance), spendableEach: readyAll.map((c) => c.localBalance) } });
      void this.topUp(node, all).catch((err: unknown) => this.say(node, { detail: `Your new deposit did not open a channel: ${(err as Error).message}` }));
    } else {
      const server = await api<ChannelDto>("/api/me/channel").catch(() => null);
      const c = server?.channels.find((x) => x.state !== "Closed" && !session.gone.has(x.channelId));
      const cashOut = server?.cashOut ? { at: new Date(server.cashOut.at), to: server.cashOut.to, shannons: BigInt(server.cashOut.shannons) } : null;
      const abandoned = server?.abandoned ? { since: new Date(server.abandoned.since), strandedShannons: BigInt(server.abandoned.strandedShannons) } : null;
      this.say(node, { channel: c ? { state: c.state, spendableShannons: BigInt(c.spendableShannons), receivableShannons: BigInt(c.receivableShannons) } : null, cashOut, abandoned });
    }
  }

  async stop(): Promise<void> {
    // Signing out or locking stops the node: say goodbye first, as a closing page does.
    if (this.node) this.goodbye();
    this.stopTakeover();
    this.keys = null;
    await this.shutDown();
    this.set({ ...LOCKED_STATE });
  }

  private requireNode(): WalletNode {
    if (!this.node) throw new Error("Your wallet is not running.");
    return this.node;
  }

  async issueInvoice(amountShannons: bigint, description: string): Promise<{ invoice: string; paymentHash: string }> {
    return this.requireNode().newInvoice(amountShannons, description);
  }

  async payInvoice(invoice: string, opts: { tlcExpiryLimitMs?: bigint; timeoutMs?: number } = {}): Promise<PayResult> {
    const node = this.requireNode();
    await this.oldChannelLetGo(node);
    // A browser node has no network graph: anything not payable to the hub itself goes through the hub as a
    // trampoline, which knows its own private channel to the payee (e.g. the app under test).
    const target = await node.invoiceTarget(invoice).catch(() => null);
    const payee = target?.payee ?? null;
    const hub = await api<HubInfo>("/api/hub");
    const viaHub = payee && payee !== hub.pubkey.replace(/^0x/, "").toLowerCase() ? { trampolineHops: [hub.pubkey], maxFeeShannons: 10_000_000n } : {};
    // Already paid, or on its way (the page was reloaded, or the button pressed twice): follow that payment instead.
    const before = target ? await node.payment(target.paymentHash) : null;
    const sent =
      target && before && before.status !== "Failed"
        ? { paymentHash: target.paymentHash, status: before.status }
        : await node.payInvoice(invoice, { tlcExpiryLimitMs: opts.tlcExpiryLimitMs, ...viaHub });
    const deadline = Date.now() + (opts.timeoutMs ?? 20_000);
    let last: PayResult = { paymentHash: sent.paymentHash, status: sent.status as PayResult["status"], preimage: null, failedError: null };
    while (Date.now() < deadline) {
      const p = await node.payment(sent.paymentHash);
      if (p) last = { paymentHash: sent.paymentHash, status: p.status as PayResult["status"], preimage: p.preimage, failedError: p.failedError };
      if (last.status === "Success" || last.status === "Failed") break;
      await sleep(300);
    }
    // Balances on screen follow the payment at once (a builder's funding page sizes top-ups from them).
    await this.refreshChannel().catch(() => undefined);
    return last;
  }

  /** This node could still send a payment into a channel that the hub has closed, where it would hang for hours. */
  private async oldChannelLetGo(node: WalletNode): Promise<void> {
    const deadline = Date.now() + 10 * 60_000;
    while ((await node.channels()).some((c) => c.stateName === "ChannelReady" && this.session.gone.has(c.channelId))) {
      if (Date.now() > deadline) throw new Error("Your old payment channel is still closing. Try again in a few minutes.");
      await sleep(3000);
    }
  }

  async fulfilInvoiceRequests(): Promise<number> {
    if (!this.node || this.fulfilling) return 0;
    this.fulfilling = true;
    try {
      const { requests } = await api<{ requests: InvoiceRequestDto[] }>("/api/me/invoice-requests");
      let n = 0;
      for (const r of requests) {
        const inv = await this.issueInvoice(BigInt(r.amountShannons), r.description);
        await api(`/api/payouts/${r.payoutId}/invoice`, { body: { invoice: inv.invoice } });
        n++;
      }
      return n;
    } finally {
      this.fulfilling = false;
    }
  }
}

/** The hub's side of an opening channel, from Proba's server. */
async function askHub(): Promise<HubSide> {
  const [hub, mine] = await Promise.all([api<HubInfo>("/api/hub"), api<ChannelDto>("/api/me/channel")]);
  return { fundsNewChannels: hub.fundsNewChannels !== false, channelIds: new Set(mine.channels.filter((c) => c.state !== "Closed").map((c) => c.channelId)) };
}

function humanState(s: string): string {
  const map: Record<string, string> = {
    NegotiatingFunding: "agreeing terms with the hub",
    CollaboratingFundingTx: "building the funding transaction",
    SigningCommitment: "signing",
    AwaitingTxSignatures: "signing the funding transaction",
    AwaitingChannelReady: "waiting for the blockchain to confirm",
    ChannelReady: "ready",
  };
  return map[s] ?? s;
}
