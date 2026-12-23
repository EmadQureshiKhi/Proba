import { beforeEach, describe, expect, it, vi } from "vitest";

/** One lock per wallet, as the browser keeps it for all its tabs. */
const locks = vi.hoisted(() => ({ holder: null as object | null, waiting: [] as Array<() => void> }));
const world = vi.hoisted(() => ({ startErrors: [] as Error[], startedOn: [] as string[], hub: null as null | (() => Promise<unknown>), nodes: [] as Array<{ running: boolean }>, boot: null as null | Promise<void> }));

vi.mock("./leader", () => ({
  acquireNodeLock: async () => {
    if (locks.holder) return null;
    const me = {};
    locks.holder = me;
    return () => {
      if (locks.holder !== me) return;
      locks.holder = null;
      locks.waiting.splice(0).forEach((f) => f());
    };
  },
  nodeLockFree: (_name: string, signal: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("aborted")));
      locks.waiting.push(resolve);
    }),
}));
vi.mock("../api/client", () => ({
  ApiCallError: class extends Error {},
  api: async (path: string) => {
    if (path === "/api/hub") return world.hub ? world.hub() : { network: "testnet", rules: "testnet", ckbUsdRate: 0.001 };
    if (path === "/api/me/invoice-requests") return { requests: [] };
    return { replaced: false };
  },
}));
vi.mock("./channel-backup", () => ({ backUpChannels: async () => [], listBackups: async () => [] }));
vi.mock("./channel-restore", () => ({ claimChannel: async () => null }));
vi.mock("./node", () => {
  class WalletNode {
    pubkey = "02aa";
    ckbAddress = "ckt1";
    running = false;
    constructor(private readonly hub: { ckbRpcUrl: string }) {
      world.nodes.push(this);
    }
    async start() {
      world.startedOn.push(this.hub.ckbRpcUrl);
      await world.boot;
      const failed = world.startErrors.shift();
      if (failed) throw failed;
      this.running = true;
    }
    async stop() {
      this.running = false;
    }
    async ensureConnected() {
      if (!this.running) throw new Error("wallet node is not running");
    }
    async connectedToHub() {
      return true;
    }
    async channels() {
      return [{ channelId: "c", stateName: "ChannelReady", localBalance: 1n, remoteBalance: 1n }];
    }
  }
  return { WalletNode, NEGOTIATING: new Set(), ChannelGaveUpError: class extends Error {}, ChannelNotFundedError: class extends Error {}, reopenDelayMs: () => 0, sleep: (ms: number) => new Promise((r) => setTimeout(r, ms)) };
});

import { BrowserWalletController } from "./browser-controller";
import { ChainAwayError } from "./chain-node";

const keys = { fiberKey: new Uint8Array(32).fill(1), ckbKey: new Uint8Array(32).fill(2) };
const wallet = () => new BrowserWalletController({ accountId: "ada", role: "tester" });
const running = () => world.nodes.filter((n) => n.running).length;
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

beforeEach(() => {
  locks.holder = null;
  locks.waiting = [];
  Object.assign(world, { hub: null, nodes: [], boot: null, startErrors: [], startedOn: [] });
  vi.stubGlobal("document", { addEventListener: () => undefined, removeEventListener: () => undefined });
  vi.stubGlobal("window", { addEventListener: () => undefined, removeEventListener: () => undefined });
  vi.stubGlobal("EventSource", class { addEventListener() {} close() {} });
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => undefined });
  vi.stubGlobal("fetch", async () => new Response("{}"));
});

describe("starting and stopping the wallet", () => {
  it("unlocking twice starts it once, and signing out gives it back for the next sign-in", async () => {
    const w = wallet();
    await Promise.all([w.start(keys), w.start(keys)]);
    expect(w.getState().phase).toBe("ready");
    expect(world.nodes).toHaveLength(1);
    await w.stop();
    expect(running()).toBe(0);
    expect(locks.holder).toBeNull();
    const next = wallet();
    await next.start(keys);
    expect(next.getState().phase).toBe("ready");
    await next.stop();
  });

  it("signing out while it boots leaves nothing running and nothing locked", async () => {
    let go = () => {};
    world.boot = new Promise((r) => (go = r));
    const w = wallet();
    const started = w.start(keys);
    await tick();
    const stopped = w.stop();
    let done = false;
    void stopped.then(() => (done = true));
    await tick(5);
    // The next wallet may only start once this one let go.
    expect(done).toBe(false);
    go();
    await Promise.all([started, stopped]);
    expect(running()).toBe(0);
    expect(locks.holder).toBeNull();
    expect(w.getState().phase).toBe("locked");
  });

  it("a start that failed on the way can be tried again", async () => {
    world.hub = () => Promise.reject(new Error("offline"));
    const w = wallet();
    await expect(w.start(keys)).rejects.toThrow("offline");
    expect(w.getState()).toMatchObject({ phase: "error", error: "offline" });
    expect(locks.holder).toBeNull();
    world.hub = null;
    await w.start(keys);
    expect(w.getState().phase).toBe("ready");
    await w.stop();
  });

  it("starts on another public CKB node when the first one stops answering, and says so when none does", async () => {
    world.hub = async () => ({ network: "testnet", rules: "testnet", ckbUsdRate: 0.001, ckbRpcUrl: "https://a/", ckbRpcUrls: ["https://a/", "https://b/"] });
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ result: "0x1" })));
    world.startErrors = [new ChainAwayError()];
    const w = wallet();
    await w.start(keys);
    expect(w.getState().phase).toBe("ready");
    expect(world.startedOn).toEqual(["https://a/", "https://b/"]);
    await w.stop();

    world.startErrors = [new ChainAwayError(), new ChainAwayError(), new ChainAwayError()];
    await expect(w.start(keys)).rejects.toThrow(ChainAwayError);
    expect(w.getState()).toMatchObject({ phase: "error", error: expect.stringContaining("not answering right now") });
    expect(locks.holder).toBeNull();

    // Anything else that goes wrong is not the chain's fault, and is said at once.
    world.startedOn = [];
    world.startErrors = [new Error("no room on this disk")];
    await expect(w.start(keys)).rejects.toThrow("no room on this disk");
    expect(world.startedOn).toHaveLength(1);
  });

  it("a second tab waits its turn and opens the wallet by itself when the first one is gone", async () => {
    const first = wallet();
    await first.start(keys);
    const second = wallet();
    await second.start(keys);
    expect(second.getState().phase).toBe("other_tab");
    await first.stop();
    await vi.waitFor(() => expect(second.getState().phase).toBe("ready"));
    await second.stop();

    // And one that was closed or signed out while it waited never does.
    await first.start(keys);
    const third = wallet();
    await third.start(keys);
    await third.stop();
    await first.stop();
    await tick(5);
    expect(third.getState().phase).toBe("locked");
    expect(running()).toBe(0);
  });
});
