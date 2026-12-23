/**
 * The hub closes a channel alone when its wallet leaves a payment unanswered (a laptop that fell asleep). Proba has to
 * write that down, let the wallet have a deposit for its next channel, tell the open page, and keep the balance on its
 * list until the wallet has claimed it. A cash-out, which both sides signed, is none of this.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import { ccc } from "@ckb-ccc/core";
import { sql } from "../src/db/index.js";
import { closeOf, settledOf } from "../src/fiber/hub.js";
import { fakeInvoice, newPreimage } from "../src/fiber/fake-hub.js";
import { ckbClient } from "../src/ckb/l1.js";
import type { SponsorPool } from "../src/ckb/sponsor-pool.js";
import type { ProbaEvent } from "../src/services/events.js";
import { ClosedChannels, ON_CLOSED_CHANNEL } from "../src/services/closed-channels.js";
import { retireNode } from "../src/services/nodes.js";
import { FROZEN_FLAG, reconcile } from "../src/services/reconcile.js";
import { CKB, call, makeTester, setup, type TestEnv, type Tester } from "./fixtures.js";

let env: TestEnv;
let watch: ClosedChannels;
const events: ProbaEvent[] = [];

beforeAll(async () => {
  env = await setup();
  env.h.ctx.env.PROBA_SPONSOR_PER_HOUR = 1000;
  env.h.ctx.sponsor = {
    amount: 600n * CKB,
    sponsor: async () => ({ txHash: `0x${randomBytes(32).toString("hex")}`, outPoint: "x:0" }),
  } as unknown as SponsorPool;
  env.h.ctx.ckb = Object.assign(ckbClient("testnet"), { getTransaction: async () => ({ status: "committed" }) }) as never;
  env.h.bus.subscribe((e) => events.push(e));
  watch = new ClosedChannels(env.h.db, env.h.hub, env.h.bus);
});
afterAll(async () => env.close());

const ADDRESS = "ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsqtvant0fv0wm288n5hepa40d46ynmv6xtsynusny";
type ChannelAnswer = { channels: Array<{ channelId: string }>; restoring: { since: string; channels: Array<{ channelId: string; shannons: string; heldShannons: string; heldUntil: string | null; closeTxHash: string | null; claimTxHash: string | null }> } | null };
const channel = async (t: Tester) => (await call<ChannelAnswer>(env.h, "GET", "/api/me/channel", { user: t })).body;
const presence = async (t: Tester) => (await call<{ woke: number; closedChannels: string[]; payoutsWaiting: boolean }>(env.h, "POST", "/api/me/presence", { user: t, body: {} })).body;
const topUp = (t: Tester) => call<{ txHash: string; error?: { code: string } }>(env.h, "POST", "/api/me/sponsor", { user: t, body: {} });
const told = (t: Tester) => events.filter((e) => e.type === "wallet.channel_closed" && e.accountId === t.accountId).length;
const written = (t: Tester) => env.h.db.selectFrom("ledger_event as l").innerJoin("fiber_node as n", (j) => j.on(sql`n.id::text`, "=", sql`l.ref_id`)).select("l.data").where("l.type", "=", "wallet.channel_closed").where("n.pubkey", "=", t.pubkey).execute();
/** Later than every channel opened so far, and past the pause between two full looks. */
let clock = Date.now();
const later = () => new Date((clock += 6 * 60_000));

/** A wallet with a top-up whose channel opened after it. */
async function wallet(): Promise<Tester> {
  const t = await makeTester(env.h);
  expect((await topUp(t)).status).toBe(200);
  await call(env.h, "GET", "/api/me/sponsor", { user: t });
  env.h.hub.channels.get(t.pubkey)!.createdAt = new Date(Date.now() + 1000);
  return t;
}

describe("how a channel closed", () => {
  it("is read from fnn's state and flags", () => {
    expect(closeOf("ChannelReady", undefined)).toBeNull();
    expect(closeOf("ShuttingDown", "OUR_SHUTDOWN_SENT")).toBeNull();
    expect(closeOf("ShuttingDown", "WAITING_COMMITMENT_CONFIRMATION")).toBe("published");
    expect(closeOf("Closed", "UNCOOPERATIVE_LOCAL|WAITING_ONCHAIN_SETTLEMENT")).toBe("alone");
    expect(closeOf("Closed", "UNCOOPERATIVE_REMOTE")).toBe("alone");
    expect(closeOf("Closed", "COOPERATIVE")).toBe("agreed");
    expect(closeOf("Closed", "FUNDING_ABORTED")).toBeNull();
    expect(settledOf("Closed", "UNCOOPERATIVE_LOCAL|WAITING_ONCHAIN_SETTLEMENT")).toBe(false);
    expect(settledOf("Closed", "UNCOOPERATIVE_LOCAL")).toBe(true);
    expect(settledOf("Closed", "COOPERATIVE")).toBe(false);
    expect(settledOf("ChannelReady", undefined)).toBe(false);
  });
});

describe("a channel the hub closed alone", () => {
  it("is written down once, told to its own wallet, and frees the deposit for the next channel", async () => {
    const t = await wallet();
    const other = await wallet();
    const first = (await topUp(t)).body.txHash;
    expect((await topUp(t)).body.txHash).toBe(first);
    expect(await watch.run(new Date(clock))).toBe(0);
    const closed = env.h.hub.forceClose(t.pubkey);
    closed.remoteBalance = 450n * CKB;
    closed.receivedTlcBalance = 50n * CKB;
    const ends = new Date(clock + 3 * 24 * 3_600_000);
    closed.pendingTlcs = [
      { id: 0n, amount: 50n * CKB, paymentHash: `0x${"ab".repeat(32)}`, expiry: ends, status: "received" },
      { id: 1n, amount: 1n * CKB, paymentHash: `0x${"ac".repeat(32)}`, expiry: new Date(clock + 3_600_000), status: "offered" },
    ];
    // Seconds after the last look: that it is gone from the hub's list is what makes the watch look at closed ones.
    expect(await watch.run(new Date(clock + 5000))).toBe(1);
    expect(told(t)).toBe(1);
    expect(told(other)).toBe(0);
    // Its side and its reserve, and apart from them what is locked in a payment, until when.
    const back = await channel(t);
    expect(back.channels).toEqual([]);
    expect(back.restoring?.channels).toEqual([{ channelId: closed.channelId, shannons: (500n * CKB).toString(), heldShannons: (50n * CKB).toString(), heldUntil: ends.toISOString(), closeTxHash: closed.closeTxHash, claimTxHash: null }]);
    expect((await presence(t)).closedChannels).toEqual([closed.channelId]);
    expect((await presence(other)).closedChannels).toEqual([]);
    // Looked at again, also once it has confirmed: nothing new.
    closed.stateName = "Closed";
    closed.close = "alone";
    expect(await watch.run(later())).toBe(0);
    expect(told(t)).toBe(1);
    expect(await written(t)).toHaveLength(1);
    // The next channel gets its own top-up; the other wallet keeps the one it has.
    const next = await topUp(t);
    expect(next.status).toBe(200);
    expect(next.body.txHash).not.toBe(first);
  });

  it("is also found when the server was down while it closed, and never twice after a restart", async () => {
    const t = await wallet();
    env.h.hub.forceClose(t.pubkey, "Closed");
    expect(await new ClosedChannels(env.h.db, env.h.hub, env.h.bus).run()).toBeGreaterThanOrEqual(1);
    expect(told(t)).toBe(1);
    expect(await new ClosedChannels(env.h.db, env.h.hub, env.h.bus).run()).toBe(0);
    expect(told(t)).toBe(1);
  });

  it("keeps a deposit that was made for a newer channel", async () => {
    const t = await wallet();
    const old = env.h.hub.forceClose(t.pubkey, "Closed");
    old.createdAt = new Date(Date.now() - 3_600_000);
    env.h.hub.addPayee(t.pubkey);
    const mine = (await topUp(t)).body.txHash;
    await watch.run(later());
    expect(told(t)).toBe(1);
    expect((await topUp(t)).body.txHash).toBe(mine);
  });

  it("leaves a cash-out alone, unless the hub ends up closing that channel by itself", async () => {
    const t = await wallet();
    const c = env.h.hub.channels.get(t.pubkey)!;
    expect((await call(env.h, "POST", "/api/me/cashout", { user: t, body: { address: ADDRESS, channelId: c.channelId } })).status).toBe(200);
    Object.assign(c, { stateName: "ShuttingDown", close: "published" });
    await watch.run(later());
    expect(told(t)).toBe(0);
    Object.assign(c, { stateName: "Closed", close: "agreed" });
    await watch.run(later());
    expect(told(t)).toBe(0);
    expect((await channel(t)).restoring).toBeNull();

    const u = await wallet();
    const d = env.h.hub.channels.get(u.pubkey)!;
    await call(env.h, "POST", "/api/me/cashout", { user: u, body: { address: ADDRESS, channelId: d.channelId } });
    env.h.hub.forceClose(u.pubkey);
    await watch.run(later());
    expect(told(u)).toBe(0);
    Object.assign(d, { stateName: "Closed", close: "alone" });
    await watch.run(later());
    expect(told(u)).toBe(1);
  });

  it("counts a cash-out of what lies at the wallet's own address as it is, without a channel's reserve", async () => {
    const t = await wallet();
    const c = env.h.hub.channels.get(t.pubkey)!;
    c.remoteBalance = 400n * CKB;
    const first = (await topUp(t)).body.txHash;
    const out = (body: Record<string, unknown>) => call<{ script?: { args: string }; askedAt?: string; error?: { code: string } }>(env.h, "POST", "/api/me/cashout", { user: t, body: { address: ADDRESS, ...body } });
    expect((await out({ channelId: c.channelId })).status).toBe(200);
    // What lies on chain: the script first, and nothing is written down until the network shows the transaction.
    const asked = await out({ onChain: true });
    expect(asked.status).toBe(200);
    expect(asked.body.script?.args).toMatch(/^0x/);
    const target = (await ccc.Address.fromString(ADDRESS, ckbClient("testnet"))).script;
    const wallets = ccc.Script.from({ codeHash: target.codeHash, hashType: target.hashType, args: `0x${"0a".repeat(20)}` });
    const stranger = ccc.Script.from({ codeHash: target.codeHash, hashType: target.hashType, args: `0x${"0b".repeat(20)}` });
    await env.h.db.updateTable("fiber_node").set({ ckb_address: ccc.Address.from({ script: wallets, prefix: "ckt" }).toString() }).where("pubkey", "=", t.pubkey).execute();
    const tx = (inputs: string[], locks: ccc.Script[]) =>
      ccc.Transaction.from({ inputs: inputs.map((txHash) => ({ previousOutput: { txHash, index: 0 } })), outputs: locks.map((lock) => ({ lock, capacity: 281n * CKB })), outputsData: locks.map(() => "0x") });
    const h = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
    const chain = new Map([
      [h(1), tx([], [wallets])],
      [h(2), tx([], [stranger])],
      [h(3), tx([h(1)], [target])],
      [h(4), tx([h(2)], [target])],
      [h(5), tx([h(1)], [stranger])],
      [h(6), tx([h(1)], [target, stranger])],
    ]);
    const before = env.h.ctx.ckb;
    env.h.ctx.ckb = Object.assign(ckbClient("testnet"), { getTransaction: async (x: string) => (chain.has(x) ? { status: "sent", transaction: chain.get(x) } : undefined) }) as never;
    // Not there, another wallet's, sent to somebody else, or a transaction with more in it, such as one that opens a channel.
    for (const n of [9, 4, 5, 6]) expect((await out({ onChain: true, txHash: h(n) })).body.error?.code).toBe("not_on_chain");
    // The next deposit may come before the network shows what was sent: it stays.
    const next = (await topUp(t)).body.txHash;
    expect(next).not.toBe(first);
    for (let i = 0; i < 2; i++) expect((await out({ onChain: true, txHash: h(3), askedAt: asked.body.askedAt })).status).toBe(200);
    env.h.ctx.ckb = before;
    expect((await topUp(t)).body.txHash).toBe(next);
    const { cashOut } = (await call<{ cashOut: { to: string; shannons: string } }>(env.h, "GET", "/api/me/channel", { user: t })).body;
    expect(cashOut).toMatchObject({ to: ADDRESS, shannons: ((400n + 100n + 281n) * CKB).toString() });
    for (const bad of [{ onChain: false }, { onChain: true, txHash: "0x12" }, { channelId: "old" }, {}]) expect((await out(bad)).status).toBe(400);
  });

  it("means nothing for a wallet nobody uses any more", async () => {
    const t = await wallet();
    const node = await env.h.db.selectFrom("fiber_node").select("id").where("pubkey", "=", t.pubkey).executeTakeFirstOrThrow();
    await env.h.db.transaction().execute((tx) => retireNode(tx, t.accountId, node.id, `03${"9".repeat(64)}`));
    env.h.hub.forceClose(t.pubkey);
    await watch.run(later());
    expect(told(t)).toBe(0);
  });

  it("takes a key backup that arrives late, and lists the balance until its claim is in", async () => {
    const t = await wallet();
    const closed = env.h.hub.forceClose(t.pubkey, "Closed");
    await watch.run(later());
    const backup = { channelId: closed.channelId, ciphertext: "A".repeat(40), iv: "B".repeat(16), version: 1 };
    expect((await call(env.h, "POST", "/api/me/channel-backups", { user: t, body: backup })).status).toBe(200);
    const stranger = await wallet();
    const claim = `0x${"dd".repeat(32)}`;
    // Somebody else's word about this channel counts for nothing.
    await call(env.h, "POST", "/api/me/channel-restored", { user: stranger, body: { channelId: closed.channelId, txHash: claim } });
    expect((await channel(t)).restoring?.channels[0]?.claimTxHash).toBeNull();
    for (let i = 0; i < 2; i++) expect((await call(env.h, "POST", "/api/me/channel-restored", { user: t, body: { channelId: closed.channelId, txHash: claim } })).status).toBe(200);
    expect((await presence(t)).closedChannels).toEqual([]);
    expect((await channel(t)).restoring?.channels[0]?.claimTxHash).toBe(claim);
    // Said again with what the claim brought: shown as that, and never as more than was the wallet's at the close.
    const brought = async (ckb: bigint) => {
      await call(env.h, "POST", "/api/me/channel-restored", { user: t, body: { channelId: closed.channelId, txHash: claim, shannons: (ckb * CKB).toString() } });
      return (await channel(t)).restoring?.channels[0]?.shannons;
    };
    await env.h.db.updateTable("closed_channel").set({ claim_tx_hash: null, claimed_at: null, held_shannons: 200n * CKB }).where("channel_id", "=", closed.channelId).execute();
    expect(await brought(640n)).toBe((640n * CKB).toString());
    await env.h.db.updateTable("closed_channel").set({ claim_tx_hash: null, claimed_at: null }).where("channel_id", "=", closed.channelId).execute();
    expect(await brought(9_000n)).toBe((840n * CKB).toString());
    // It leaves the screen a day later.
    await env.h.db.updateTable("closed_channel").set({ claimed_at: new Date(Date.now() - 25 * 3_600_000) }).where("channel_id", "=", closed.channelId).execute();
    expect((await channel(t)).restoring).toBeNull();
    // An unclaimed one stays for as long as it takes.
    const s = env.h.hub.forceClose(stranger.pubkey, "Closed");
    await watch.run(later());
    await env.h.db.updateTable("closed_channel").set({ created_at: new Date(Date.now() - 90 * 86_400_000) }).where("channel_id", "=", s.channelId).execute();
    expect((await channel(stranger)).restoring?.channels).toHaveLength(1);
  });
});

describe("a payout caught in a closing channel", () => {
  const AMOUNT = 10n * CKB;
  async function sent(t: Tester, script: "inflight" | "fail") {
    const { preimage, paymentHash } = newPreimage();
    const description = `proba:v1:probe:00000000-0000-4000-8000-000000000000:${randomUUID()}:${"a".repeat(64)}`;
    const invoice = fakeInvoice({ amount: AMOUNT, paymentHash, description, payeePubkey: t.pubkey, preimage });
    env.h.hub.sendScripts.set(paymentHash, [script]);
    const p = await env.h.db
      .insertInto("payout")
      .values({ payee_account_id: t.accountId, payee_pubkey: t.pubkey, kind: "probe", amount_shannons: AMOUNT, description, invoice, payment_hash: paymentHash, status: "ready", next_attempt_at: new Date(), invoice_expires_at: new Date(Date.now() + 86_400_000) })
      .returning("id")
      .executeTakeFirstOrThrow();
    await env.h.payouts.settle();
    return { id: p.id, paymentHash, description };
  }
  const row = (id: string) => env.h.db.selectFrom("payout").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
  const due = (id: string) => env.h.db.updateTable("payout").set({ next_attempt_at: new Date(0) }).where("id", "=", id).execute();
  const sends = (hash: string) => env.h.hub.sendLog.filter((x) => x === hash).length;

  it("waits while the hub may still be paying it, then goes out on a new invoice, once", async () => {
    const t = await wallet();
    await presence(t);
    const p = await sent(t, "inflight");
    expect((await row(p.id)).status).toBe("sending");
    const shown = async () => (await call<{ payouts: Array<{ id: string; onClosedChannel: boolean }> }>(env.h, "GET", "/api/me/payouts", { user: t })).body.payouts.find((x) => x.id === p.id)!.onClosedChannel;
    expect(await shown()).toBe(false);
    env.h.hub.forceClose(t.pubkey);
    await watch.run(later());
    env.h.hub.addPayee(t.pubkey);
    expect(await shown()).toBe(true);
    // It takes hours, and holds up nothing else: the new channel can be cashed out meanwhile. One on its way there cannot.
    const cashOut = () => call<{ error?: { code: string } }>(env.h, "POST", "/api/me/cashout", { user: t, body: { address: ADDRESS, channelId: env.h.hub.channels.get(t.pubkey)!.channelId } });
    // (`later()` runs ahead of the clock.)
    await env.h.db.updateTable("closed_channel").set({ created_at: new Date() }).where("node_id", "=", env.h.db.selectFrom("fiber_node").select("id").where("pubkey", "=", t.pubkey)).execute();
    const now = await sent(t, "inflight");
    expect((await cashOut()).body.error?.code).toBe("payment_in_flight");
    await env.h.db.deleteFrom("payout_attempt").where("payout_id", "=", now.id).execute();
    await env.h.db.deleteFrom("payout").where("id", "=", now.id).execute();
    expect((await cashOut()).status).toBe(200);
    // The hub has not given it back yet: no new invoice, whatever the wallet has.
    await due(p.id);
    await env.h.payouts.settle();
    expect(await row(p.id)).toMatchObject({ status: "sending", payment_hash: p.paymentHash });
    expect(await shown()).toBe(true);
    expect(sends(p.paymentHash)).toBe(1);
    // Fiber's delay is over and the hub has it back.
    env.h.hub.payments.set(p.paymentHash, { ...env.h.hub.payments.get(p.paymentHash)!, status: "Failed", failedError: "ExpiryTooSoon" });
    await due(p.id);
    await env.h.payouts.settle();
    expect(await row(p.id)).toMatchObject({ status: "needs_invoice", invoice: null, payment_hash: null });
    expect((await presence(t)).payoutsWaiting).toBe(true);
    const again = newPreimage();
    const invoice = fakeInvoice({ amount: AMOUNT, paymentHash: again.paymentHash, description: p.description, payeePubkey: t.pubkey, preimage: again.preimage });
    expect((await call(env.h, "POST", `/api/payouts/${p.id}/invoice`, { user: t, body: { invoice } })).status).toBe(200);
    await env.h.payouts.settle();
    expect(await row(p.id)).toMatchObject({ status: "paid", payment_hash: again.paymentHash });
    expect(sends(p.paymentHash)).toBe(1);
    expect(sends(again.paymentHash)).toBe(1);
    expect((await presence(t)).payoutsWaiting).toBe(false);
  });

  describe("that the hub calls under way for good", () => {
    const RESERVE = 100n * CKB;
    /** The payment was still being signed in when the channel closed: fnn is done with the channel and says nothing more about it. */
    async function forgotten() {
      const t = await wallet();
      await presence(t);
      const p = await sent(t, "inflight");
      const c = env.h.hub.channels.get(t.pubkey)!;
      c.pendingTlcs = [{ id: 1n, amount: AMOUNT, paymentHash: p.paymentHash, expiry: new Date(), status: { Outbound: "Committed" } }];
      env.h.hub.forceClose(t.pubkey, "Closed");
      await watch.run(later());
      env.h.hub.addPayee(t.pubkey);
      const terms = { payments: [] as string[], sides: [c.localBalance + RESERVE, c.remoteBalance + RESERVE] as [bigint, bigint] };
      env.h.payouts.opts.closeTerms = async (tx) => (tx === c.closeTxHash ? terms : null);
      const look = async () => {
        await due(p.id);
        await env.h.payouts.settle();
        return (await row(p.id)).status;
      };
      return { t, p, c, terms, look };
    }

    it("is sent again, once, when the closing transaction proves that it never arrived", async () => {
      const { t, p, c, look } = await forgotten();
      expect(await look()).toBe("sending");
      expect((await row(p.id)).last_error).toBe(ON_CLOSED_CHANNEL);
      c.settled = true;
      expect(await look()).toBe("needs_invoice");
      expect(await row(p.id)).toMatchObject({ invoice: null, payment_hash: null });
      expect(await env.h.db.selectFrom("payout_attempt").select(["payment_hash", "outcome"]).where("payout_id", "=", p.id).execute()).toEqual([{ payment_hash: p.paymentHash, outcome: "lost" }]);
      const again = newPreimage();
      const invoice = fakeInvoice({ amount: AMOUNT, paymentHash: again.paymentHash, description: p.description, payeePubkey: t.pubkey, preimage: again.preimage });
      expect((await call(env.h, "POST", `/api/payouts/${p.id}/invoice`, { user: t, body: { invoice } })).status).toBe(200);
      await env.h.payouts.settle();
      expect(await row(p.id)).toMatchObject({ status: "paid", payment_hash: again.paymentHash });
      expect(sends(p.paymentHash)).toBe(1);
      expect(sends(again.paymentHash)).toBe(1);
      // Watched for ever: should the hub pay the old one after all, everything stops.
      await env.h.db.updateTable("payout_attempt").set({ started_at: new Date(Date.now() - 120_000) }).where("payment_hash", "=", p.paymentHash).execute();
      expect((await reconcile(env.h.db, env.h.hub, env.h.payouts)).mismatches.filter((m) => m.ref === p.id)).toEqual([]);
      env.h.hub.payments.set(p.paymentHash, { ...env.h.hub.payments.get(p.paymentHash)!, status: "Success" });
      const r = await reconcile(env.h.db, env.h.hub, env.h.payouts);
      expect(r.mismatches.filter((m) => m.ref === p.id).map((m) => m.kind)).toEqual(["unrecorded_success"]);
      expect(r.frozen).toBe(true);
      await env.h.db.deleteFrom("payout_attempt").where("payout_id", "=", p.id).execute();
      await env.h.db.deleteFrom("system_flag").where("key", "=", FROZEN_FLAG).execute();
    });

    it("waits as long as anything is open about it", async () => {
      const { t, p, c, terms, look } = await forgotten();
      c.settled = true;
      // Its money is in the payee's share, or the hub had the receipt, or it can still be claimed.
      const kept = terms.sides;
      terms.sides = [kept[0] - AMOUNT, kept[1] + AMOUNT];
      expect(await look()).toBe("sending");
      terms.sides = kept;
      c.pendingTlcs[0]!.status = { Outbound: "RemoteRemoved" };
      expect(await look()).toBe("sending");
      c.pendingTlcs[0]!.status = { Outbound: "Committed" };
      terms.payments.push(p.paymentHash.slice(2, 42));
      expect(await look()).toBe("sending");
      terms.payments.length = 0;
      // The hub took another way: the same payment is under way in the new channel.
      const now = env.h.hub.channels.get(t.pubkey)!;
      now.pendingTlcs = [{ id: 1n, amount: AMOUNT, paymentHash: p.paymentHash, expiry: new Date(), status: { Outbound: "Committed" } }];
      expect(await look()).toBe("sending");
      now.pendingTlcs = [];
      // Only a part of the amount was in that channel (an invoice may be paid in parts), so the rest may still go out.
      c.pendingTlcs[0]!.amount = AMOUNT - 1n;
      expect(await look()).toBe("sending");
      c.pendingTlcs[0]!.amount = AMOUNT;
      // The chain does not answer, or not yet.
      const { closeTerms } = env.h.payouts.opts;
      env.h.payouts.opts.closeTerms = async () => Promise.reject(new Error("502"));
      expect(await look()).toBe("sending");
      expect((await row(p.id)).last_error).toBe(ON_CLOSED_CHANNEL);
      env.h.payouts.opts.closeTerms = async () => null;
      expect(await look()).toBe("sending");
      env.h.payouts.opts.closeTerms = closeTerms;
      // It arrived while the chain was asked.
      const payment = env.h.hub.payments.get(p.paymentHash)!;
      env.h.payouts.opts.closeTerms = async () => {
        env.h.hub.payments.set(p.paymentHash, { ...payment, status: "Success" });
        return terms;
      };
      expect(await look()).toBe("sending");
      expect(await look()).toBe("paid");
      expect(sends(p.paymentHash)).toBe(1);
    });

    it("keeps its hands off a payout that somebody else has moved on meanwhile", async () => {
      const { p, c, terms, look } = await forgotten();
      c.settled = true;
      const other = newPreimage().paymentHash;
      env.h.payouts.opts.closeTerms = async () => {
        await env.h.db.updateTable("payout").set({ payment_hash: other }).where("id", "=", p.id).execute();
        return terms;
      };
      await look();
      expect((await row(p.id)).payment_hash).toBe(other);
      expect(await env.h.db.selectFrom("payout_attempt").select("outcome").where("payout_id", "=", p.id).where("outcome", "=", "lost").execute()).toEqual([]);
    });

    it("is an operator's business when it is still open an hour after the wallet has its balance back", async () => {
      const { t, p } = await forgotten();
      const kinds = async () => (await reconcile(env.h.db, env.h.hub, env.h.payouts)).mismatches.filter((m) => m.ref === p.id).map((m) => m.kind);
      const node = await env.h.db.selectFrom("fiber_node").select("id").where("pubkey", "=", t.pubkey).executeTakeFirstOrThrow();
      const claimed = (minutesAgo: number) => env.h.db.updateTable("closed_channel").set({ claim_tx_hash: `0x${"0c".repeat(32)}`, claimed_at: new Date(Date.now() - minutesAgo * 60_000) }).where("node_id", "=", node.id).execute();
      expect(await kinds()).toEqual([]);
      await claimed(10);
      expect(await kinds()).toEqual([]);
      await claimed(61);
      expect(await kinds()).toEqual(["payout_caught_long"]);
      // Sent again since then: that close is no longer what it waits for.
      const started = (at: Date) => env.h.db.updateTable("payout_attempt").set({ started_at: at }).where("payout_id", "=", p.id).execute();
      await started(later());
      expect(await kinds()).toEqual([]);
      // A wallet that never comes for its balance: after a day somebody has to look.
      await env.h.db.updateTable("closed_channel").set({ claim_tx_hash: null, claimed_at: null, created_at: new Date(Date.now() - 23 * 3_600_000) }).where("node_id", "=", node.id).execute();
      await started(new Date(Date.now() - 30 * 3_600_000));
      expect(await kinds()).toEqual([]);
      await env.h.db.updateTable("closed_channel").set({ created_at: new Date(Date.now() - 25 * 3_600_000) }).where("node_id", "=", node.id).execute();
      expect(await kinds()).toEqual(["payout_caught_long"]);
      expect((await env.h.db.selectFrom("ops_alert").select("message").where("kind", "=", "reconciliation").orderBy("created_at", "desc").executeTakeFirstOrThrow()).message).toContain("caught in a closed channel");
    });
  });

  it("follows its tester to the wallet that replaced the one it was sent to", async () => {
    const t = await wallet();
    await presence(t);
    const p = await sent(t, "inflight");
    const old = await env.h.db.selectFrom("fiber_node").select("id").where("pubkey", "=", t.pubkey).executeTakeFirstOrThrow();
    const next = `03${randomBytes(32).toString("hex")}`;
    await env.h.db.transaction().execute((tx) => retireNode(tx, t.accountId, old.id, next));
    await env.h.db.insertInto("fiber_node").values({ account_id: t.accountId, pubkey: next, ckb_address: ADDRESS }).execute();
    await due(p.id);
    await env.h.payouts.settle();
    expect(await row(p.id)).toMatchObject({ status: "sending", payee_pubkey: t.pubkey });
    env.h.hub.payments.set(p.paymentHash, { ...env.h.hub.payments.get(p.paymentHash)!, status: "Failed", failedError: "ExpiryTooSoon" });
    await due(p.id);
    await env.h.payouts.settle();
    expect(await row(p.id)).toMatchObject({ status: "needs_invoice", invoice: null, payment_hash: null, payee_pubkey: next });
    expect(sends(p.paymentHash)).toBe(1);
  });

  it("keeps its invoice when it failed for any other reason", async () => {
    const t = await wallet();
    await presence(t);
    const p = await sent(t, "fail");
    await due(p.id);
    await env.h.payouts.settle();
    expect(await row(p.id)).toMatchObject({ status: "paid", payment_hash: p.paymentHash });
    // One sent after the close is not caught in it either.
    env.h.hub.forceClose(t.pubkey);
    await watch.run(later());
    env.h.hub.addPayee(t.pubkey);
    const q = await sent(t, "fail");
    await due(q.id);
    await env.h.payouts.settle();
    expect(await row(q.id)).toMatchObject({ status: "paid", payment_hash: q.paymentHash });
  });
});

describe("recoveries from before", () => {
  it("move into the new list with their claims, and forfeited ones never come back", async () => {
    const [a, b] = [await wallet(), await wallet()];
    const id = (t: Tester) => env.h.db.selectFrom("fiber_node").select("id").where("pubkey", "=", t.pubkey).executeTakeFirstOrThrow().then((n) => n.id);
    const ids = ["a1", "a2", "b1"].map((x) => `0x${x.repeat(32)}`);
    const add = (type: string, ref: string, data: unknown) => sql`INSERT INTO ledger_event (campaign_id, seq, type, ref_id, data, prev_hash, hash) VALUES (NULL, (SELECT coalesce(max(seq), 0) + 1 FROM ledger_event WHERE campaign_id IS NULL), ${type}, ${ref}, ${JSON.stringify(data)}::jsonb, 'x', ${randomUUID()})`.execute(env.h.db);
    await add("wallet.channel_restoring", await id(a), { node: a.pubkey, channels: [{ channelId: ids[0], shannons: "111" }, { channelId: ids[1], shannons: "222" }] });
    await add("wallet.channel_restored", await id(a), { node: a.pubkey, channelId: ids[0], txHash: "0xclaim" });
    await add("wallet.channel_abandoned", await id(b), { node: b.pubkey, channels: [ids[2]], strandedShannons: "5" });
    const file = readFileSync(path.resolve(import.meta.dirname, "../src/db/migrations/028_closed_channels.sql"), "utf8");
    await sql`DROP TABLE closed_channel`.execute(env.h.db);
    await sql`ALTER TABLE tranche DROP COLUMN channel_closed_at`.execute(env.h.db);
    await sql.raw(file).execute(env.h.db);
    const rows = await env.h.db.selectFrom("closed_channel").select(["channel_id", "shannons", "reason", "claim_tx_hash"]).where("channel_id", "in", ids).orderBy("channel_id").execute();
    expect(rows).toEqual([
      { channel_id: ids[0], shannons: 111n, reason: "restore", claim_tx_hash: "0xclaim" },
      { channel_id: ids[1], shannons: 222n, reason: "restore", claim_tx_hash: null },
      { channel_id: ids[2], shannons: 0n, reason: "forfeit", claim_tx_hash: null },
    ]);
    expect((await presence(a)).closedChannels).toEqual([ids[1]]);
    expect((await presence(b)).closedChannels).toEqual([]);
  });
});
