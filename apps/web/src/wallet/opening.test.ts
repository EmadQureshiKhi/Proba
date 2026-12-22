import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@nervosnetwork/fiber-js", () => ({ Fiber: class {} }));
import { ChannelGaveUpError, ChannelNotFundedError, WalletNode, reopenDelayMs, type HubSide } from "./node";

type Row = { channel_id: string; state: { state_name: string }; failure_detail?: string };
const row = (id: string, state: string, failure?: string): Row => ({ channel_id: id, state: { state_name: state }, ...(failure ? { failure_detail: failure } : {}) });

/** A wallet whose node lists what `at(seconds)` says: channels with an open state, and those still opening or failed. */
function wallet(at: (s: number) => { open?: Row[]; opening?: Row[] }) {
  const t0 = Date.now();
  const abandoned: string[] = [];
  const w = new WalletNode({ pubkey: "02hub", wsAddr: "", ckbRpcUrl: "" }, "/test");
  (w as unknown as { fiber: unknown }).fiber = {
    listChannels: async (p: { only_pending?: boolean }) => {
      const now = at((Date.now() - t0) / 1000);
      return { channels: (p.only_pending ? now.opening : now.open) ?? [] };
    },
    abandonChannel: async (p: { channel_id: string }) => void abandoned.push(p.channel_id),
  };
  const seconds = () => Math.round((Date.now() - t0) / 1000);
  return { w, abandoned, seconds };
}
const knows = (...ids: string[]): (() => Promise<HubSide>) => async () => ({ channelIds: new Set(ids), fundsNewChannels: true });

/** Let the fake clock run until the promise settles. */
async function outcome<T>(p: Promise<T>): Promise<T | Error> {
  let done: T | Error | undefined;
  p.then((v) => (done = v), (e: Error) => (done = e));
  while (done === undefined) await vi.advanceTimersByTimeAsync(1000);
  return done;
}

describe("waiting for a channel to open", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("notices within seconds that the hub turned it down, and says why", async () => {
    const { w, seconds } = wallet((s) => (s < 10 ? { open: [row("a", "CollaboratingFundingTx")], opening: [row("a", "CollaboratingFundingTx")] } : { opening: [row("a", "Closed", "Received TxAbort from peer: Funding failed")] }));
    const err = await outcome(w.waitChannelReady(360_000, undefined, { askHub: knows("a") }));
    expect(err).toBeInstanceOf(ChannelGaveUpError);
    expect((err as ChannelGaveUpError).detail).toContain("Funding failed");
    expect(seconds()).toBeLessThan(15);
  });

  it("does not mistake an opening the hub has not answered yet for one that is gone", async () => {
    // Until the hub's first answer the channel is only among the pending ones, under a temporary id.
    const { w } = wallet((s) => (s < 20 ? { opening: [row("temp", "NegotiatingFunding")] } : s < 40 ? { open: [row("a", "AwaitingChannelReady")] } : { open: [row("a", "ChannelReady")] }));
    const states: string[] = [];
    expect(await outcome(w.waitChannelReady(360_000, (s) => states.push(s)))).toMatchObject({ channelId: "a" });
    expect(states).toEqual(["NegotiatingFunding", "AwaitingChannelReady"]);
  });

  it("looks only at its own opening: older failures and leftovers do not count, nor does a channel that is ready", async () => {
    const old = [row("old", "Closed", "an earlier failure"), row("left", "NegotiatingFunding")];
    const { w, seconds } = wallet((s) => ({ open: [row("first", "ChannelReady")], opening: s < 5 ? [...old, row("b", "NegotiatingFunding")] : [...old, row("b", "Closed", "no coins")] }));
    const err = await outcome(w.waitChannelReady(360_000, undefined, { before: new Set(["old", "left", "first"]) }));
    expect(err).toBeInstanceOf(ChannelGaveUpError);
    expect((err as ChannelGaveUpError).detail).toBe("no coins");
    expect(seconds()).toBeLessThan(12);
  });

  it("keeps a slow one as long as the hub still has it", async () => {
    const { w, abandoned } = wallet((s) => ({ open: [row("a", s < 150 ? "CollaboratingFundingTx" : "ChannelReady")] }));
    expect(await outcome(w.waitChannelReady(360_000, undefined, { askHub: knows("a") }))).toMatchObject({ channelId: "a" });
    expect(abandoned).toEqual([]);
  });

  it("drops one the hub no longer knows, such as after a reload in the middle", async () => {
    const { w, abandoned, seconds } = wallet(() => ({ open: [row("a", "NegotiatingFunding")] }));
    expect(await outcome(w.waitChannelReady(360_000, undefined, { askHub: knows("somebody else's") }))).toBeInstanceOf(ChannelGaveUpError);
    expect(abandoned).toEqual(["a"]);
    expect(seconds()).toBeLessThan(60);
  });

  it("never drops one that is signed, whatever the hub says, nor any while the server does not answer", async () => {
    const signed = wallet((s) => ({ open: [row("a", s < 200 ? "AwaitingTxSignatures" : "ChannelReady")] }));
    expect(await outcome(signed.w.waitChannelReady(360_000, undefined, { askHub: knows() }))).toMatchObject({ channelId: "a" });
    expect(signed.abandoned).toEqual([]);
    const offline = wallet((s) => ({ open: [row("a", s < 200 ? "NegotiatingFunding" : "ChannelReady")] }));
    expect(await outcome(offline.w.waitChannelReady(360_000, undefined, { askHub: () => Promise.reject(new Error("offline")) }))).toMatchObject({ channelId: "a" });
    expect(offline.abandoned).toEqual([]);
  });

  it("says that the hub's wallet is empty instead of trying again", async () => {
    const { w, abandoned } = wallet(() => ({ open: [row("a", "NegotiatingFunding")] }));
    expect(await outcome(w.waitChannelReady(360_000, undefined, { askHub: async () => ({ channelIds: new Set(["a"]), fundsNewChannels: false }) }))).toBeInstanceOf(ChannelNotFundedError);
    expect(abandoned).toEqual(["a"]);
  });

  it("waits a little longer before each new try, and never the same for everybody", () => {
    expect(reopenDelayMs(1, 0)).toBe(10_000);
    expect(reopenDelayMs(1, 1)).toBe(16_000);
    expect(reopenDelayMs(8, 0)).toBe(30_000);
    expect(reopenDelayMs(50, 1)).toBe(36_000);
  });
});
