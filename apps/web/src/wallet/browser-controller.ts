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
 */
import { ApiCallError, api, type HubInfo } from "../api/client";
import { setDisplayRate } from "../lib/rate";
import { backUpChannels, listBackups } from "./channel-backup";
import { claimChannel } from "./channel-restore";
import type { ChannelDto, InvoiceRequestDto } from "@proba/shared";
import { ChannelGaveUpError, ChannelNotFundedError, NEGOTIATING, WalletNode, reopenDelayMs, sleep, type ChannelView, type HubSide, type NodeKeys } from "./node";
import { acquireNodeLock, nodeLockFree } from "./leader";
import { LOCKED_STATE, type PayResult, type WalletController, type WalletState } from "./controller";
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
/** Openings the hub turned down before the wallet stops and says so: about three and a half minutes of trying. */
const OPEN_ATTEMPTS = 8;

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
  /** awaiting_approval / awaiting_deposit: the last time we tried again, so loops and events do not hammer. */
  private lastRetry = 0;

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
      const channel = await this.ensureChannel(node);
      if (left()) return;
      if (channel === "ready") this.set({ phase: "ready", detail: null, error: null });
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
      const node = new WalletNode(hub, this.dbPrefix);
      await node.start(keys);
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

  /** Presence heartbeat; under mainnet rules it also keeps this device the wallet's holder. */
  private async presence(): Promise<void> {
    try {
      await api("/api/me/presence", { body: { deviceId: deviceId() } });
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
  private claiming = false;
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

  /**
   * Make sure a channel to the hub exists or is opening. Returns "waiting" when, under mainnet rules, it cannot
   * open yet: the tester has no approved step, or the wallet needs a deposit at its own address.
   */
  private async ensureChannel(node: WalletNode, attempt = 1): Promise<"ready" | "waiting"> {
    const existing = await node.channels();
    if (existing.some((c) => c.stateName === "ChannelReady")) return "ready";
    const opening = existing.some((c) => c.stateName !== "Closed" && c.stateName !== "ChannelReady");
    if (!opening && this.mainnetRules && existing.length === 0) {
      // The same passkey restored this wallet in a browser without its channel data. Fiber keeps a channel's
      // signing keys only in the browser that opened it, so that channel's balance cannot move from here; the same
      // wallet may simply be running on another device that still has it. The owner decides (startNewChannel).
      const server = await api<ChannelDto>("/api/me/channel").catch(() => null);
      // A restore in progress: claim the closed channel's balance back before anything else.
      if (server?.restoring?.channels.some((c) => !c.claimTxHash)) {
        this.setRestoring(server.restoring);
        void this.claimRestored();
        return "waiting";
      }
      // One the hub was still agreeing on when a page went away never had money in it.
      const lost = server?.channels.filter((c) => c.state !== "Closed" && !NEGOTIATING.has(c.state)) ?? [];
      if (lost.length > 0) {
        const reserves = BigInt(lost.length) * CASH_OUT_RESERVE;
        const backups = new Set((await listBackups().catch(() => [])).map((b) => b.channelId));
        this.set({
          phase: "lost_channel",
          detail: "This browser has no data for your wallet's channel",
          error: null,
          lostShannons: lost.reduce((a, c) => a + BigInt(c.spendableShannons), 0n) + reserves,
          lostRecoverable: lost.every((c) => backups.has(c.channelId)),
        });
        return "waiting";
      }
    }
    let before: ReadonlySet<string> | undefined;
    if (!opening) {
      let funding = this.channelFunding();
      let onChain = await node.onChainShannons().catch(() => 0n);
      this.set({ onChainShannons: onChain });
      if (this.mainnetRules && funding === null) {
        // A builder brings their own CKB: everything at their address except what a leftover cell keeps.
        if (onChain < MIN_BUILDER_DEPOSIT) return this.waitForDeposit(MIN_BUILDER_DEPOSIT, onChain);
        funding = onChain - KEEP_ON_CHAIN;
      } else if (funding !== null && onChain < funding + KEEP_ON_CHAIN) {
        // Ask Proba for the deposit (testnet: a free top-up; mainnet rules: paid from the tester's approved earnings).
        this.set({ phase: "funding", detail: this.mainnetRules ? "Receiving your wallet deposit" : "Getting free testnet CKB for your wallet" });
        let s: { txHash: string | null };
        try {
          s = await api<{ txHash: string | null }>("/api/me/sponsor", { method: "POST" });
        } catch (err) {
          if (err instanceof ApiCallError && (err.code === "deposit_after_earnings" || err.code === "deposit_after_first_approval")) {
            this.set({ phase: "awaiting_approval", detail: "Your wallet's channel opens once your approved earnings cover its deposit", error: null });
            return "waiting";
          }
          throw err;
        }
        this.set({ sponsorTxHash: s.txHash });
        const deadline = Date.now() + 5 * 60_000;
        for (;;) {
          const st = await api<{ sponsorship: { status: string; txHash: string | null } | null }>("/api/me/sponsor");
          if (st.sponsorship?.status === "committed") break;
          if (st.sponsorship?.status === "failed") throw new Error("The deposit failed. Try again in a minute.");
          if (Date.now() > deadline) throw new Error("The deposit is taking too long.");
          await sleep(2000);
        }
        // The deposit may already have been used (a cash-out took it): then the wallet needs CKB of its own.
        for (let i = 0; i < 10 && onChain < funding + KEEP_ON_CHAIN; i++) {
          onChain = await node.onChainShannons().catch(() => onChain);
          if (onChain < funding + KEEP_ON_CHAIN) await sleep(3000);
        }
        this.set({ onChainShannons: onChain });
        if (onChain < funding + KEEP_ON_CHAIN) return this.waitForDeposit(funding + KEEP_ON_CHAIN, onChain);
      }
      this.set({ phase: "opening_channel", detail: "Opening your payment channel (about 2 minutes)", depositNeededShannons: null });
      before = new Set([...existing, ...(await node.openings())].map((c) => c.channelId));
      for (let i = 0; ; i++) {
        try {
          await node.openChannelToHub(funding!);
          break;
        } catch (err) {
          // The node's wallet can lag the chain by a block or two after a deposit confirms.
          if (i >= 20) throw err;
          await sleep(3000);
        }
      }
    } else {
      this.set({ phase: "opening_channel", detail: "Opening your payment channel (about 2 minutes)" });
    }
    try {
      await node.waitChannelReady(6 * 60_000, (s) => this.set({ detail: `Channel: ${humanState(s)}` }), { before, askHub });
    } catch (err) {
      if (!(err instanceof ChannelGaveUpError) || attempt >= OPEN_ATTEMPTS || this.node !== node) throw err;
      if ((await askHub().catch(() => null))?.fundsNewChannels === false) throw new ChannelNotFundedError();
      this.set({ detail: "Other wallets are opening right now. Yours tries again by itself in a few seconds" });
      await sleep(reopenDelayMs(attempt));
      // The page may have locked the wallet, or another device may have taken it over, while this waited.
      if (this.node !== node) throw err;
      return this.ensureChannel(node, attempt + 1);
    }
    // The deposit now sits in the channel; what stays at the address is the leftover cell.
    this.set({ onChainShannons: await node.onChainShannons().catch(() => null) });
    return "ready";
  }

  private waitForDeposit(needed: bigint, onChain: bigint): "waiting" {
    this.set({
      phase: "awaiting_deposit",
      depositNeededShannons: needed,
      onChainShannons: onChain,
      detail: "Send CKB to your wallet address to open its channel",
      error: null,
    });
    return "waiting";
  }

  /** While waiting for an approval or a deposit, try again (at most every 20 s, sooner after a relevant event). */
  private async retryWaiting(force = false): Promise<void> {
    const node = this.node;
    if (!node || (this.state.phase !== "awaiting_approval" && this.state.phase !== "awaiting_deposit")) return;
    if (!force && Date.now() - this.lastRetry < 20_000) return;
    this.lastRetry = Date.now();
    if (this.state.phase === "awaiting_deposit") {
      const onChain = await node.onChainShannons().catch(() => null);
      if (onChain === null) return;
      this.set({ onChainShannons: onChain });
      if (onChain < (this.state.depositNeededShannons ?? 0n)) return;
    }
    try {
      if ((await this.ensureChannel(node)) === "ready") {
        this.set({ phase: "ready", detail: null, error: null, lostShannons: null });
        await this.refreshChannel();
      }
    } catch (err) {
      this.set({ phase: "error", error: (err as Error).message });
    }
  }

  /**
   * Back up every ready channel's keys (encrypted with a key from the wallet's own secret, so from its passkey).
   * Runs as soon as a channel is ready and again on each start for any channel without a backup.
   */
  private async backUp(channelIds: string[]): Promise<void> {
    const keys = this.keys?.keys;
    if (!keys || !this.dbPrefix) return;
    try {
      const { done, missing } = await backUpChannels(this.dbPrefix, keys.fiberKey, channelIds);
      for (const id of channelIds) if (!missing.includes(id)) this.backedUpIds.add(id);
      void done;
      this.set({ backedUp: missing.length === 0 });
    } catch {
      this.set({ backedUp: false });
    }
  }

  private setRestoring(r: NonNullable<ChannelDto["restoring"]>, waiting: Map<string, "close" | "settlement"> = new Map()): void {
    this.set({
      phase: "restoring",
      detail: "Claiming your channel's balance back",
      error: null,
      channel: null,
      lostShannons: null,
      restoring: {
        since: new Date(r.since),
        channels: r.channels.map((c) => ({ channelId: c.channelId, shannons: BigInt(c.shannons), closeTxHash: c.closeTxHash, claimTxHash: c.claimTxHash, waiting: c.claimTxHash ? null : (waiting.get(c.channelId) ?? "close") })),
      },
    });
  }

  /** lost_channel with a key backup: the hub closes the channel; the wallet then claims its side back on chain. */
  async restoreChannel(): Promise<void> {
    if (!this.node || this.state.phase !== "lost_channel") throw new Error("Your wallet's channel is not missing.");
    await api("/api/me/channel/recover", { body: { confirm: true, restore: true } }).catch((err: unknown) => {
      if (!(err instanceof ApiCallError && err.code === "recovery_in_progress")) throw err;
    });
    const server = await api<ChannelDto>("/api/me/channel");
    if (server.restoring) this.setRestoring(server.restoring);
    void this.claimRestored();
  }

  /**
   * Claim each restored channel's balance: wait for the close to commit and for the hub to settle its side after
   * Fiber's delay, then sign the claim with the backed-up channel key. Retries every minute while Proba is open, and
   * picks up again on the next start. Once every claim is sent, the wallet opens a new channel from what came back.
   */
  private async claimRestored(): Promise<void> {
    if (this.claiming) return;
    this.claiming = true;
    try {
      for (;;) {
        const node = this.node;
        const keys = this.keys?.keys;
        const hub = this.hub;
        if (!node || !keys || !hub || this.state.phase !== "restoring") return;
        const server = await api<ChannelDto>("/api/me/channel").catch(() => null);
        const r = server?.restoring;
        if (!r) return;
        const backups = await listBackups().catch(() => []);
        const waiting = new Map<string, "close" | "settlement">();
        for (const c of r.channels) {
          if (c.claimTxHash) continue;
          const backup = backups.find((b) => b.channelId === c.channelId);
          if (!backup || !c.closeTxHash || !node.fundingLock) {
            waiting.set(c.channelId, "close");
            continue;
          }
          const res = await claimChannel({ network: NETWORK, rpcUrl: hub.ckbRpcUrl, fiberKey: keys.fiberKey, backup, closeTxHash: c.closeTxHash, toLock: node.fundingLock }).catch(
            (err: unknown) => ({ status: "unsupported" as const, reason: (err as Error).message }),
          );
          if (res.status === "claimed") {
            await api("/api/me/channel-restored", { body: { channelId: c.channelId, txHash: res.txHash } });
            c.claimTxHash = res.txHash;
          } else if (res.status === "waiting_close") waiting.set(c.channelId, "close");
          else if (res.status === "waiting_settlement") waiting.set(c.channelId, "settlement");
          else this.set({ error: `Claiming your channel's balance: ${res.reason}` });
        }
        this.setRestoring(r, waiting);
        if (r.channels.every((c) => c.claimTxHash)) {
          // Everything claimed: wait for the claims to land, then open a new channel from them.
          const expected = r.channels.reduce((a, c) => a + BigInt(c.shannons), 0n) / 2n;
          for (let i = 0; i < 60; i++) {
            const onChain = await node.onChainShannons().catch(() => 0n);
            this.set({ onChainShannons: onChain });
            if (onChain >= expected) break;
            await sleep(5000);
          }
          this.set({ phase: "opening_channel", detail: "Your balance is back: opening a new channel", restoring: null });
          if ((await this.ensureChannel(node)) === "ready") {
            this.set({ phase: "ready", detail: null, error: null });
            await this.refreshChannel();
          }
          return;
        }
        await sleep(60_000);
      }
    } catch (err) {
      this.set({ phase: "error", error: (err as Error).message });
    } finally {
      this.claiming = false;
    }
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
    try {
      if ((await this.ensureChannel(node)) === "ready") {
        this.set({ phase: "ready", detail: null, error: null });
        await this.refreshChannel();
      }
    } catch (err) {
      this.set({ phase: "error", error: (err as Error).message });
    }
  }

  private topUpWanted = false;
  wantTopUp(on: boolean): void {
    this.topUpWanted = on;
    if (on) this.lastTopUpCheck = 0;
  }

  async cashOut(address: string): Promise<void> {
    const node = this.node;
    if (!node) throw new Error("Unlock your wallet first.");
    const ready = (await node.channels()).filter((c) => c.stateName === "ChannelReady");
    if (ready.length === 0) throw new Error("This wallet has no open channel to cash out.");
    // Every channel closes to the same outside address (a mainnet builder may hold more than one).
    let sent = 0n;
    for (const channel of ready) {
      sent += channel.localBalance + CASH_OUT_RESERVE;
      const { script } = await api<{ script: { code_hash: string; hash_type: string; args: string } }>("/api/me/cashout", { body: { address, channelId: channel.channelId } });
      await node.cashOut(channel.channelId, script);
    }
    this.set({ detail: "Cashing out: your channel is closing", cashOut: { at: new Date(), to: address, shannons: sent } });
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

  private watchPage(on: boolean): void {
    if (typeof window === "undefined") return;
    const method = on ? "addEventListener" : "removeEventListener";
    window[method]("pagehide", this.onPageHide);
    window[method]("pageshow", this.onPageShow as EventListener);
    document[method]("freeze", this.onFreeze);
    document[method]("resume", this.onResume);
  }

  private startLoops(): void {
    this.watchPage(true);
    this.timers.push(setInterval(() => void this.presence().catch(() => undefined), 30_000));
    this.timers.push(setInterval(() => void this.fulfilInvoiceRequests().catch(() => undefined), 15_000));
    this.timers.push(setInterval(() => void this.refreshChannel().catch(() => undefined), 10_000));
    this.timers.push(setInterval(() => void this.checkConnection(), 10_000));
    if (typeof EventSource !== "undefined") {
      this.events = new EventSource("/api/stream");
      this.events.addEventListener("payout.invoice_needed", () => void this.fulfilInvoiceRequests().catch(() => undefined));
      this.events.addEventListener("payout.paid", () => void this.refreshChannel().catch(() => undefined));
      // Mainnet rules: an approval is what unlocks a tester's deposit.
      for (const t of ["submission.decided", "payout.updated", "payout.waiting"]) this.events.addEventListener(t, () => void this.retryWaiting(true));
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

  private reopening = false;
  private lastTopUpCheck = 0;

  /**
   * Mainnet rules, builders: Fiber channels cannot grow, so CKB sent to the wallet's address after its first
   * channel opens a further channel to the hub (everything but the leftover cell's 62 CKB). Checked every 20 s.
   */
  private async topUp(node: WalletNode, all: ChannelView[]): Promise<void> {
    if (!this.mainnetRules || this.channelFunding() !== null || this.state.phase !== "ready" || !this.topUpWanted) return;
    if (all.some((c) => c.stateName !== "Closed" && c.stateName !== "ChannelReady")) return;
    if (Date.now() - this.lastTopUpCheck < 20_000) return;
    this.lastTopUpCheck = Date.now();
    const onChain = await node.onChainShannons().catch(() => null);
    if (onChain === null) return;
    this.set({ onChainShannons: onChain });
    if (onChain < MIN_BUILDER_TOP_UP + KEEP_ON_CHAIN) return;
    const funding = onChain - KEEP_ON_CHAIN;
    this.set({ toppingUpShannons: funding });
    try {
      const before = new Set([...all, ...(await node.openings())].map((c) => c.channelId));
      await node.openChannelToHub(funding);
      // The first channel is already ready: this waits for the new one.
      await node.waitChannelReady(6 * 60_000, undefined, { before, askHub });
      this.set({ onChainShannons: await node.onChainShannons().catch(() => null) });
      this.lastTopUpCheck = 0;
      await this.refreshChannel();
    } catch (err) {
      // The hub was busy: the CKB is still at the wallet's address, and the next look (in 20 s) opens it.
      if (!(err instanceof ChannelGaveUpError)) throw err;
      this.lastTopUpCheck = Date.now();
    } finally {
      this.set({ toppingUpShannons: null });
    }
  }

  private async refreshChannel(): Promise<void> {
    const node = this.node;
    if (!node) return;
    await this.retryWaiting();
    const all = await node.channels();
    // A channel that closed while Proba was open (for example a force-close after a long disconnect)
    // returns its funds on chain; open a new one so queued payouts can land.
    if (this.state.phase === "ready" && !this.reopening && all.length > 0 && all.every((c) => c.stateName === "Closed")) {
      this.reopening = true;
      this.set({ phase: "opening_channel", detail: "Reconnecting wallet: opening a new channel" });
      void this.ensureChannel(node)
        .then((r) => {
          if (r === "ready") this.set({ phase: "ready", detail: null });
        })
        .catch((err) => this.set({ phase: "error", error: (err as Error).message }))
        .finally(() => (this.reopening = false));
      return;
    }
    const readyAll = all.filter((c) => c.stateName === "ChannelReady");
    if (readyAll.some((c) => !this.backedUpIds.has(c.channelId))) void this.backUp(readyAll.map((c) => c.channelId));
    if (readyAll.length > 0) {
      // From this wallet's side: local is spendable; the hub's side is what it can still receive. Summed over every
      // ready channel (a mainnet builder's top-ups open further channels).
      const sum = (f: (c: ChannelView) => bigint) => readyAll.reduce((a, c) => a + f(c), 0n);
      this.set({ channel: { state: "ChannelReady", spendableShannons: sum((c) => c.localBalance), receivableShannons: sum((c) => c.remoteBalance), spendableEach: readyAll.map((c) => c.localBalance) } });
      void this.topUp(node, all).catch((err: unknown) => this.set({ detail: `Your new deposit did not open a channel: ${(err as Error).message}` }));
    } else {
      const server = await api<ChannelDto>("/api/me/channel").catch(() => null);
      const c = server?.channels[0];
      const cashOut = server?.cashOut ? { at: new Date(server.cashOut.at), to: server.cashOut.to, shannons: BigInt(server.cashOut.shannons) } : null;
      const abandoned = server?.abandoned ? { since: new Date(server.abandoned.since), strandedShannons: BigInt(server.abandoned.strandedShannons) } : null;
      this.set({ channel: c ? { state: c.state, spendableShannons: BigInt(c.spendableShannons), receivableShannons: BigInt(c.receivableShannons) } : null, cashOut, abandoned });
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
