/**
 * What the wallet does when one of its channels closes without its owner's doing, mostly while the page is open:
 * notice at once, open the next channel by itself, pay and be paid only over that, and bring the old balance back.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const CKB = 100_000_000n;
type Channel = { channelId: string; stateName: string; localBalance: bigint; remoteBalance: bigint; failureDetail: null };
type Closed = { channelId: string; shannons: string; heldShannons: string; heldUntil: string | null; closeTxHash: string | null; claimTxHash: string | null };

const world = vi.hoisted(() => ({
  rules: "testnet",
  funding: { tester: "50000000000", builder: "480000000000" } as { tester: string | null; builder: string | null },
  /** This browser's own node. */
  channels: [] as Channel[],
  onChain: 0n,
  opened: [] as bigint[],
  sentPayments: 0,
  /** The server. */
  closed: [] as Closed[],
  hubChannels: [] as Array<{ channelId: string; state: string; receivableShannons: string; spendableShannons: string; pendingTlcs: number }>,
  payoutsWaiting: false,
  topUps: 0,
  refuse: null as string | null,
  calls: [] as string[],
  cashOuts: [] as unknown[],
  offline: false,
  /** The chain. */
  claim: "waiting_delay" as string,
  backups: new Set<string>(),
  sweeps: 0,
  sweep: "ok" as "ok" | "nothing" | "throws",
  /** How long the chain goes on showing CKB that was sent away. */
  slowIndex: 0,
  /** The server still counts an earlier deposit as in use, and gives no new one. */
  depositInUse: false,
  /** How long this node takes to close a channel for a cash-out. */
  slowClose: 0,
  /** Another device holds this wallet. */
  elsewhere: false,
  /** How often the server has not seen the transaction yet. */
  unseen: 0,
  listeners: new Map<string, Array<() => void>>(),
}));

vi.mock("./leader", () => ({ acquireNodeLock: async () => () => undefined, nodeLockFree: () => new Promise(() => undefined) }));
vi.mock("../lib/network", () => ({ NETWORK: "testnet", RULES: "testnet", NET: { label: "Testnet" }, UNIT: "CKB" }));
vi.mock("../api/client", () => {
  class ApiCallError extends Error {
    constructor(readonly code: string) {
      super(code);
    }
  }
  return {
    ApiCallError,
    api: async (path: string, opts?: { method?: string; body?: { channelId?: string; txHash?: string; shannons?: string } }) => {
      if (world.offline) throw new TypeError("Failed to fetch");
      const method = opts?.method ?? (opts?.body ? "POST" : "GET");
      world.calls.push(`${method} ${path}`);
      if (path === "/api/hub") return { network: "testnet", rules: world.rules, ckbUsdRate: 0.001, channelFunding: world.funding, ckbRpcUrl: "http://rpc", pubkey: "0xhub" };
      if (path === "/api/me/node") return { replaced: false };
      if (path === "/api/me/invoice-requests") return { requests: [] };
      if (path === "/api/me/channel") {
        const open = world.closed.filter((c) => !c.claimTxHash);
        return { channels: world.hubChannels, restoring: world.closed.length ? { since: new Date(0).toISOString(), channels: world.closed.map((c) => ({ ...c })) } : null, open: open.length };
      }
      if (path === "/api/me/presence" && world.elsewhere) throw new ApiCallError("wallet_open_elsewhere");
      if (path === "/api/me/presence") return { woke: 0, closedChannels: world.closed.filter((c) => !c.claimTxHash).map((c) => c.channelId), payoutsWaiting: world.payoutsWaiting };
      if (path === "/api/me/sponsor" && method === "POST") {
        if (world.refuse) throw new ApiCallError(world.refuse);
        world.topUps++;
        if (!world.depositInUse) world.onChain += world.rules === "mainnet" ? 262n * 100_000_000n : 600n * 100_000_000n;
        return { txHash: "0xtopup" };
      }
      if (path === "/api/me/sponsor") return { sponsorship: { status: "committed", txHash: "0xtopup" } };
      if (path === "/api/me/channel-restored") {
        Object.assign(world.closed.find((c) => c.channelId === opts!.body!.channelId)!, { claimTxHash: opts!.body!.txHash!, shannons: opts!.body!.shannons! });
        return { ok: true };
      }
      if (path === "/api/me/cashout") {
        if (opts!.body!.txHash && world.unseen-- > 0) throw new ApiCallError("not_on_chain");
        world.cashOuts.push(opts!.body);
        return { script: { code_hash: "0x1", hash_type: "type", args: "0x2" } };
      }
      throw new Error(`no such route: ${path}`);
    },
  };
});
vi.mock("./channel-backup", () => ({
  backUpChannels: async () => ({ done: [], missing: [] }),
  listBackups: async () => [...world.backups].map((channelId) => ({ channelId })),
  openChannelKeys: async () => ({ tlcBaseKey: new Uint8Array(32) }),
}));
vi.mock("./channel-restore", () => ({
  claimChannel: async () => (world.claim === "throws" ? Promise.reject(new Error("rpc down")) : { status: world.claim, txHash: "0xclaim", shannons: 750n * CKB, reason: "it was collected to another address" }),
}));
vi.mock("./send-all", () => ({
  sendAll: async () => {
    if (world.sweep === "throws") throw new Error("rpc down");
    if (world.sweep === "nothing") return null;
    world.sweeps++;
    const had = world.onChain;
    const shannons = had - 1000n;
    if (world.slowIndex) setTimeout(() => (world.onChain -= had), world.slowIndex);
    else world.onChain = 0n;
    return { txHash: "0xsweep", shannons };
  },
}));
vi.mock("./node", async (original) => {
  const real = await original<typeof import("./node")>();
  class WalletNode {
    pubkey = "02aa";
    ckbAddress = "ckt1";
    fundingLock = { code_hash: "0x9", hash_type: "type", args: "0x8" };
    private running = false;
    private check() {
      if (!this.running) throw new Error("wallet node is not running");
    }
    async start() {
      this.running = true;
    }
    async stop() {
      this.running = false;
    }
    async ensureConnected() {
      this.check();
    }
    async connectedToHub() {
      return true;
    }
    async channels() {
      this.check();
      return world.channels.map((c) => ({ ...c }));
    }
    async openings() {
      return [];
    }
    async onChainShannons() {
      return world.onChain;
    }
    async openChannelToHub(funding: bigint) {
      this.check();
      world.opened.push(funding);
      world.onChain -= funding;
      world.channels.push({ channelId: `new${world.opened.length}`, stateName: "AwaitingChannelReady", localBalance: 0n, remoteBalance: 0n, failureDetail: null });
      return "0xtemp";
    }
    async waitChannelReady(_ms: number, _on: unknown, opts: { before: ReadonlySet<string> }) {
      // As the real one: any ready channel that was not there before is taken for the new one.
      for (let i = 0; i < 400; i++) {
        this.check();
        const ready = world.channels.find((c) => c.stateName === "ChannelReady" && !opts.before.has(c.channelId));
        if (ready) return ready;
        if (i === 60) for (const c of world.channels) if (c.stateName === "AwaitingChannelReady") Object.assign(c, { stateName: "ChannelReady", localBalance: 400n * CKB, remoteBalance: 5900n * CKB });
        await new Promise((r) => setTimeout(r, 1000));
      }
      throw new Error("Your payment channel did not open in time.");
    }
    async cashOut(id: string) {
      // The node leaves it out of its list from the start.
      if (world.slowClose) await new Promise((r) => setTimeout(r, world.slowClose));
      world.channels.find((c) => c.channelId === id)!.stateName = "ShuttingDown";
    }
    async invoiceTarget() {
      return { payee: null, paymentHash: "0xpay" };
    }
    async payment() {
      return world.sentPayments ? { status: "Success", preimage: "0xpre", failedError: null } : null;
    }
    async payInvoice() {
      world.sentPayments++;
      return { paymentHash: "0xpay", status: "Success" };
    }
  }
  return { ...real, WalletNode };
});

import { BrowserWalletController } from "./browser-controller";
import type { WalletState } from "./controller";

const keys = { fiberKey: new Uint8Array(32).fill(1), ckbKey: new Uint8Array(32).fill(2) };
const ready = (channelId: string, local = 400n): Channel => ({ channelId, stateName: "ChannelReady", localBalance: local * CKB, remoteBalance: 5900n * CKB, failureDetail: null });
let wallet: BrowserWalletController;
let phases: string[];
const seconds = (n: number) => vi.advanceTimersByTimeAsync(n * 1000);
const minutes = (n: number) => seconds(n * 60);
const event = (type: string) => world.listeners.get(type)?.forEach((f) => f());
const topUps = () => world.calls.filter((c) => c === "POST /api/me/sponsor").length;

/** The hub closed it alone and Proba's server wrote it down. This browser's node still lists it as open. */
function closes(id: string, ckb = 500n) {
  world.closed.push({ channelId: id, shannons: (ckb * CKB).toString(), heldShannons: "0", heldUntil: null, closeTxHash: null, claimTxHash: null });
  world.backups.add(id);
}

async function start(role: "tester" | "builder" = "tester"): Promise<BrowserWalletController> {
  const w = new BrowserWalletController({ accountId: "ada", role });
  phases = [];
  w.subscribe((s: WalletState) => {
    if (phases.at(-1) !== s.phase) phases.push(s.phase);
  });
  await finished(w.start(keys));
  return (wallet = w);
}
/** Let time pass until this has ended. The key's fingerprint is worked out off the timers, so give that room too. */
async function finished(work: Promise<unknown>): Promise<void> {
  let done = false;
  void work.catch(() => undefined).finally(() => (done = true));
  while (!done) {
    await new Promise((r) => setImmediate(r));
    await seconds(1);
  }
}
const state = () => wallet.getState();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  Object.assign(world, { rules: "testnet", funding: { tester: "50000000000", builder: "480000000000" }, channels: [ready("old")], onChain: 0n, opened: [], sentPayments: 0, closed: [], hubChannels: [], payoutsWaiting: false, topUps: 0, refuse: null, calls: [], cashOuts: [], offline: false, claim: "waiting_delay", backups: new Set(), sweeps: 0, sweep: "ok", slowIndex: 0, depositInUse: false, elsewhere: false, unseen: 0, slowClose: 0, listeners: new Map() });
  vi.stubGlobal("document", { addEventListener: () => undefined, removeEventListener: () => undefined });
  vi.stubGlobal("window", { addEventListener: () => undefined, removeEventListener: () => undefined });
  vi.stubGlobal(
    "EventSource",
    class {
      addEventListener(type: string, f: () => void) {
        world.listeners.set(type, [...(world.listeners.get(type) ?? []), f]);
      }
      close() {}
    },
  );
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => undefined });
  vi.stubGlobal("fetch", async () => new Response("{}"));
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(async () => {
  await wallet.stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("a channel that closes while Proba is open", () => {
  it("is noticed at once, and the next one opens by itself while this node still lists the old one", async () => {
    await start();
    expect(state()).toMatchObject({ phase: "ready", reopening: false, restoring: null });
    closes("old");
    event("wallet.channel_closed");
    await seconds(1);
    expect(state()).toMatchObject({ reopening: true, channel: null, oldChannelClosing: true });
    expect(state().phase).not.toBe("ready");
    expect(state().restoring?.channels).toEqual([expect.objectContaining({ channelId: "old", shannons: 500n * CKB, waiting: "close" })]);
    await minutes(2);
    expect(state()).toMatchObject({ phase: "ready", reopening: false, error: null });
    expect(world.opened).toEqual([500n * CKB]);
    expect(topUps()).toBe(1);
    // The old one counts for nothing, and its balance is still announced.
    expect(state().channel?.spendableShannons).toBe(400n * CKB);
    expect(state().channel?.spendableEach).toHaveLength(1);
    expect(state().restoring?.channels).toHaveLength(1);
    // Quiet from here on.
    await minutes(30);
    expect(topUps()).toBe(1);
    expect(world.opened).toHaveLength(1);
  });

  it("is noticed within half a minute when the live event was missed", async () => {
    await start();
    closes("old");
    await seconds(31);
    expect(state().reopening).toBe(true);
  });

  it("needs no reload when the page was opened before the server knew: it asks again then", async () => {
    world.channels = []; // this node closed it itself
    world.depositInUse = true;
    await start();
    expect(state().phase).toBe("awaiting_deposit");
    await minutes(3);
    closes("old");
    world.depositInUse = false;
    await minutes(3);
    expect(world.opened).toHaveLength(1);
    expect(state()).toMatchObject({ phase: "ready", reopening: false, error: null });
  });

  it("does not go on calling a channel lost once the server knows that it closed (mainnet rules)", async () => {
    Object.assign(world, { rules: "mainnet", funding: { tester: "20000000000", builder: null }, channels: [] });
    world.hubChannels = [{ channelId: "old", state: "ChannelReady", receivableShannons: "0", spendableShannons: "1", pendingTlcs: 0 }];
    await start();
    expect(state().phase).toBe("lost_channel");
    world.hubChannels = [];
    closes("old");
    event("wallet.channel_closed");
    await minutes(3);
    expect(state()).toMatchObject({ phase: "ready", error: null });
  });

  it("leaves the screen to another device that took the wallet over meanwhile, and comes back after it", async () => {
    Object.assign(world, { rules: "mainnet", funding: { tester: "20000000000", builder: null }, depositInUse: true });
    await start();
    closes("old", 281n);
    event("wallet.channel_closed");
    await seconds(5);
    expect(state().phase).toBe("funding");
    world.elsewhere = true;
    await seconds(31);
    expect(state().phase).toBe("other_device");
    await minutes(2);
    expect(state().phase).toBe("other_device");
    Object.assign(world, { elsewhere: false, depositInUse: false });
    await finished(
      new Promise<void>((resolve) => {
        const stop = wallet.subscribe((s) => s.phase === "ready" && (resolve(), queueMicrotask(() => stop())));
      }),
    );
    expect(state()).toMatchObject({ phase: "ready", error: null });
  });

  it("changes nothing but the balance when another channel is open", async () => {
    world.channels = [ready("old", 300n), ready("other", 700n)];
    await start("builder");
    expect(state().channel?.spendableShannons).toBe(1000n * CKB);
    closes("old");
    event("wallet.channel_closed");
    await minutes(1);
    expect(phases.filter((p) => p === "ready")).toHaveLength(1);
    expect(state()).toMatchObject({ phase: "ready", reopening: false });
    expect(state().channel?.spendableShannons).toBe(700n * CKB);
    expect(world.opened).toEqual([]);
  });

  it("brings the old balance back in the background and tells the server once a block has it", async () => {
    await start();
    closes("old");
    event("wallet.channel_closed");
    await minutes(3);
    world.closed[0]!.closeTxHash = "0xclose";
    await minutes(1);
    expect(state().restoring?.channels[0]?.waiting).toBe("settlement");
    world.claim = "claiming";
    await minutes(1);
    expect(state().restoring?.channels[0]?.waiting).toBe("claim");
    expect(world.calls).not.toContain("POST /api/me/channel-restored");
    // Collected in the next block, which it does not wait a whole minute to see.
    world.claim = "claimed";
    world.onChain += 500n * CKB;
    await seconds(16);
    expect(world.closed[0]!.claimTxHash).toBe("0xclaim");
    // What came back: here more than its side at the close, because a tranche in it was not used.
    expect(state().restoring?.channels[0]).toMatchObject({ claimTxHash: "0xclaim", waiting: null, shannons: 750n * CKB, heldShannons: 0n });
    expect(world.closed[0]!.shannons).toBe((750n * CKB).toString());
    expect(state().phase).toBe("ready");
    expect(state().onChainShannons).toBeGreaterThanOrEqual(500n * CKB);
    // With a working channel it stays at the wallet's address: no second channel, and nothing more to look for.
    const asked = world.calls.filter((c) => c === "GET /api/me/channel").length;
    await minutes(10);
    expect(world.opened).toHaveLength(1);
    expect(world.calls.filter((c) => c === "GET /api/me/channel")).toHaveLength(asked);
  });

  it("says so when only another browser has its key, and when collecting keeps failing", async () => {
    await start();
    closes("old");
    world.backups.clear();
    event("wallet.channel_closed");
    await minutes(3);
    expect(state().restoring?.channels[0]).toMatchObject({ waiting: "key", problem: expect.stringMatching(/browser that opened it/) as string });
    world.backups.add("old");
    world.closed[0]!.closeTxHash = "0xclose";
    world.claim = "throws";
    await minutes(2);
    expect(state().restoring?.channels[0]?.problem ?? "").not.toMatch(/keeps trying/);
    await minutes(5);
    expect(state().restoring?.channels[0]?.problem).toMatch(/keeps trying/);
    world.claim = "waiting_delay";
    await minutes(1);
    expect(state().restoring?.channels[0]).toMatchObject({ waiting: "settlement", problem: null });
  });

  it("tries again by itself when the network is not back yet", async () => {
    await start();
    closes("old");
    event("wallet.channel_closed");
    await vi.advanceTimersByTimeAsync(1);
    world.offline = true;
    await seconds(15);
    world.offline = false;
    await minutes(4);
    expect(state()).toMatchObject({ phase: "ready", error: null });
    expect(world.opened).toHaveLength(1);
  });

  it("says nothing more once it was stopped in the middle of a look at its channels", async () => {
    await start();
    world.channels = [ready("old")];
    await wallet.cashOut("ckt1someone");
    event("payout.paid");
    const stopped = wallet.stop();
    await finished(stopped);
    await minutes(1);
    expect(state()).toMatchObject({ phase: "locked", channel: null, cashOut: null });
  });

  it("ends quietly when the person signs out meanwhile", async () => {
    await start();
    closes("old");
    event("wallet.channel_closed");
    await seconds(5);
    await wallet.stop();
    await minutes(10);
    expect(state()).toMatchObject({ phase: "locked", error: null, reopening: false, restoring: null });
  });
});

describe("a channel this node finds closed before the hub does", () => {
  it("asks for the next deposit only once the server knows of it", async () => {
    await start();
    world.channels = [];
    await seconds(11);
    expect(state()).toMatchObject({ phase: "opening_channel", reopening: true });
    await minutes(4);
    expect(topUps()).toBe(0);
    closes("old");
    await minutes(2);
    expect(topUps()).toBe(1);
    expect(state().phase).toBe("ready");
  });
});

describe("no deposit to be had", () => {
  it("waits for the old balance and opens the next channel with all of it", async () => {
    await start();
    world.refuse = "limit_reached";
    closes("old", 700n);
    event("wallet.channel_closed");
    await seconds(5);
    expect(state()).toMatchObject({ phase: "restoring", error: null, reopening: true });
    phases = ["restoring"];
    await minutes(20);
    // It asks again now and then without the screen jumping back and forth.
    expect(phases).toEqual(["restoring"]);
    expect(topUps()).toBeGreaterThan(5);
    world.closed[0]!.closeTxHash = "0xclose";
    world.claim = "claimed";
    world.onChain = 700n * CKB;
    await minutes(4);
    expect(state()).toMatchObject({ phase: "ready", reopening: false });
    expect(world.opened).toEqual([638n * CKB]);
  });

  it("goes on waiting when the network was away while it waited, however long that took", async () => {
    await start();
    world.refuse = "limit_reached";
    closes("old", 700n);
    event("wallet.channel_closed");
    await seconds(5);
    expect(state().phase).toBe("restoring");
    world.offline = true;
    await minutes(30);
    expect(state()).toMatchObject({ phase: "restoring", error: null });
    world.offline = false;
    world.closed[0]!.closeTxHash = "0xclose";
    world.claim = "claimed";
    // What counts the wallet's CKB is a block behind the claim.
    await seconds(75);
    expect(world.closed[0]!.claimTxHash).toBe("0xclaim");
    expect(state()).toMatchObject({ phase: "restoring", error: null });
    world.onChain = 750n * CKB;
    await minutes(4);
    expect(state()).toMatchObject({ phase: "ready", error: null });
  });

  it("opens the next channel although the fees of closing and claiming are missing (mainnet rules)", async () => {
    Object.assign(world, { rules: "mainnet", funding: { tester: "20000000000", builder: null }, channels: [], refuse: "deposit_after_earnings", onChain: 26_199_899_000n });
    await start();
    await minutes(3);
    expect(world.opened).toEqual([200n * CKB]);
    expect(state().phase).toBe("ready");
    await wallet.stop();
    // A builder's smallest deposit, back the same way.
    Object.assign(world, { channels: [], opened: [], onChain: 99_999_899_000n });
    await start("builder");
    await minutes(3);
    expect(world.opened).toEqual([99_999_899_000n - 62n * CKB]);
  });

  it("is still an error when nothing is on its way back", async () => {
    await start();
    await wallet.stop();
    world.channels = [];
    world.refuse = "limit_reached";
    const w = new BrowserWalletController({ accountId: "ada", role: "tester" });
    const run = w.start(keys).catch((e: Error) => e.message);
    await finished(run);
    expect(await run).toBe("limit_reached");
    expect(w.getState().phase).toBe("error");
    wallet = w;
  });

  it("opens sooner when approved earnings cover a new deposit (mainnet rules)", async () => {
    Object.assign(world, { rules: "mainnet", funding: { tester: "20000000000", builder: null } });
    await start();
    world.refuse = "deposit_after_earnings";
    closes("old", 281n);
    event("wallet.channel_closed");
    await seconds(5);
    expect(state().phase).toBe("restoring");
    world.refuse = null;
    event("submission.decided");
    await minutes(2);
    expect(state().phase).toBe("ready");
    expect(world.opened).toEqual([200n * CKB]);
    expect(topUps()).toBe(2);
  });

  it("sends a builder's returned balance into the next channel, and asks only for what is missing (mainnet rules)", async () => {
    Object.assign(world, { rules: "mainnet", funding: { tester: "20000000000", builder: null } });
    await start("builder");
    closes("old", 900n);
    event("wallet.channel_closed");
    await seconds(5);
    expect(state().phase).toBe("restoring");
    expect(topUps()).toBe(0);
    world.closed[0]!.closeTxHash = "0xclose";
    world.claim = "claimed";
    world.onChain = 900n * CKB;
    await minutes(2);
    expect(state()).toMatchObject({ phase: "awaiting_deposit", depositNeededShannons: 1000n * CKB, onChainShannons: 900n * CKB });
    world.onChain = 1500n * CKB;
    await minutes(3);
    expect(state().phase).toBe("ready");
    expect(world.opened).toEqual([1438n * CKB]);
  });
});

describe("starting after a channel closed meanwhile", () => {
  it("opens a new one instead of trusting this node's old list", async () => {
    closes("old");
    await start();
    expect(world.opened).toEqual([500n * CKB]);
    expect(phases).not.toContain("error");
    expect(state()).toMatchObject({ phase: "ready", reopening: false });
    expect(state().restoring?.channels).toHaveLength(1);
  });

  it("goes on with the one that was opening, without another top-up", async () => {
    closes("old");
    world.channels.push({ ...ready("next"), stateName: "AwaitingChannelReady" });
    await start();
    expect(state().phase).toBe("ready");
    expect(topUps()).toBe(0);
    expect(world.opened).toEqual([]);
  });

  it("does not call a closing channel lost (mainnet rules)", async () => {
    Object.assign(world, { rules: "mainnet", funding: { tester: "20000000000", builder: null }, channels: [], refuse: "deposit_after_earnings" });
    world.hubChannels = [{ channelId: "old", state: "ShuttingDown", receivableShannons: "0", spendableShannons: "1", pendingTlcs: 0 }];
    closes("old");
    await start();
    expect(state().phase).toBe("restoring");
    await wallet.stop();
    world.closed = [];
    world.hubChannels[0]!.state = "ChannelReady";
    await start();
    expect(state().phase).toBe("lost_channel");
  });
});

describe("cashing out", () => {
  it("sends the channel and what lies at the wallet's address, and takes neither for a loss", async () => {
    world.onChain = 562n * CKB;
    await start();
    await finished(wallet.cashOut("ckt1someone"));
    expect(world.cashOuts).toEqual([{ address: "ckt1someone", channelId: "old" }, { address: "ckt1someone", onChain: true }, { address: "ckt1someone", onChain: true, txHash: "0xsweep" }]);
    expect(world.sweeps).toBe(1);
    expect(state().cashOut?.shannons).toBe((400n + 100n + 562n) * CKB - 1000n);
    await seconds(30);
    world.channels = [];
    await minutes(10);
    expect(state()).toMatchObject({ phase: "ready", reopening: false, error: null });
    expect(world.opened).toEqual([]);
  });

  it("is not taken for a loss while the node is still closing the channel", async () => {
    await start();
    world.slowClose = 5_000;
    const out = wallet.cashOut("ckt1someone");
    await seconds(1);
    event("payout.paid");
    await finished(out);
    await minutes(5);
    expect(state()).toMatchObject({ phase: "ready", reopening: false });
    expect(topUps()).toBe(0);
    expect(world.opened).toEqual([]);
  });

  it("does not offer what it just sent away while the chain still shows it", async () => {
    Object.assign(world, { rules: "mainnet", funding: { tester: "20000000000", builder: null }, channels: [], refuse: "deposit_after_earnings", onChain: 150n * CKB, slowIndex: 90_000 });
    await start();
    expect(state()).toMatchObject({ phase: "awaiting_approval", onChainShannons: 150n * CKB });
    const seen: bigint[] = [];
    await finished(wallet.cashOut("ckt1someone"));
    wallet.subscribe((s) => seen.push(s.onChainShannons ?? 0n));
    await minutes(1);
    // More arrives meanwhile: that much is there.
    world.onChain += 70n * CKB;
    await seconds(25);
    expect(new Set(seen)).toEqual(new Set([0n, 70n * CKB]));
    await minutes(2);
    expect(world.onChain).toBe(70n * CKB);
    expect(state()).toMatchObject({ phase: "awaiting_approval", onChainShannons: 70n * CKB });
    expect(world.opened).toEqual([]);
  });

  it("tells the server what really went, once the network shows it", async () => {
    Object.assign(world, { onChain: 562n * CKB, unseen: 2 });
    await start();
    await finished(wallet.cashOut("ckt1someone"));
    expect(world.cashOuts.at(-1)).toEqual({ address: "ckt1someone", onChain: true });
    await seconds(15);
    expect(world.cashOuts.at(-1)).toMatchObject({ txHash: "0xsweep" });
    // Not sent: the channel's part went, and only that is said.
    await wallet.stop();
    Object.assign(world, { channels: [ready("old")], onChain: 562n * CKB, sweep: "throws", cashOuts: [] });
    await start();
    await finished(wallet.cashOut("ckt1someone"));
    expect(state().cashOut?.shannons).toBe(500n * CKB);
    await seconds(60);
    expect(world.cashOuts).toEqual([{ address: "ckt1someone", channelId: "old" }, { address: "ckt1someone", onChain: true }]);
  });

  it("says so when nothing could be sent", async () => {
    Object.assign(world, { rules: "mainnet", funding: { tester: "20000000000", builder: null }, channels: [], refuse: "deposit_after_earnings", onChain: 62n * CKB, sweep: "nothing" });
    await start();
    const out = wallet.cashOut("ckt1someone").then(
      () => "sent",
      (e: Error) => e.message,
    );
    await finished(out);
    expect(await out).toMatch(/not enough to send/);
    expect(state().cashOut ?? null).toBeNull();
  });

  it("opens the next channel once there is pay for it, without a reload", async () => {
    await start();
    await finished(wallet.cashOut("ckt1someone"));
    world.channels = [];
    await minutes(1);
    world.payoutsWaiting = true;
    event("payout.waiting");
    await minutes(3);
    expect(world.opened).toHaveLength(1);
    expect(state()).toMatchObject({ phase: "ready", reopening: false });
    // Nothing closed on its own here, so nothing says so.
    expect(state().restoring).toBeNull();
  });

  it("sends a returned balance out without a channel, and never while one is opening", async () => {
    await start();
    closes("old");
    event("wallet.channel_closed");
    await seconds(5);
    await expect(wallet.cashOut("ckt1someone")).rejects.toThrow(/still opening/);
    await minutes(3);
    expect(state().phase).toBe("ready");
  });
});

describe("paying from this wallet", () => {
  it("waits until its own node has let go of the closed channel", async () => {
    await start();
    closes("old");
    event("wallet.channel_closed");
    await minutes(3);
    expect(state()).toMatchObject({ phase: "ready", oldChannelClosing: true });
    let paid: string | null = null;
    void wallet.payInvoice("invoice").then((r) => (paid = r.status));
    await minutes(1);
    expect(world.sentPayments).toBe(0);
    world.channels = world.channels.filter((c) => c.channelId !== "old");
    await seconds(12);
    expect(paid).toBe("Success");
    expect(world.sentPayments).toBe(1);
    expect(state().oldChannelClosing).toBe(false);
  });
});
