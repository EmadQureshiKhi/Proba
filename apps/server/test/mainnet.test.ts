import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { NETWORK_INFO } from "@proba/shared";
import { ccc } from "@ckb-ccc/core";
import { loadEnv } from "../src/config/env.js";
import { fakeInvoice, newPreimage } from "../src/fiber/fake-hub.js";
import type { SponsorPool } from "../src/ckb/sponsor-pool.js";
import { MAINNET_TESTER_DEPOSIT_SHANNONS, SendOutcomeUnknown, testerDepositShannons } from "../src/ckb/sponsor-pool.js";
import { CKB, call, enroll, liveCampaign, makeTester, recordAndSubmit, setup, stepOf, type TestEnv, type User } from "./fixtures.js";
import { closeSponsorships, registerNode, settleSponsorships, sponsorNode } from "../src/services/nodes.js";
import { retryChannelCloses } from "../src/services/recovery.js";
import { DemoFunder } from "../src/services/demo-funder.js";
import { RpcTransportError, type FiberRpc } from "../src/fiber/rpc.js";

/** Mainnet rules on a mainnet deployment: real money, so no free top-ups, no custodial wallet, deposits after work. */
let env: TestEnv;
let builder: User;
const sends: string[] = [];
const pool = {
  amount: MAINNET_TESTER_DEPOSIT_SHANNONS,
  sponsor: async (address: string) => {
    sends.push(address);
    return { txHash: `0x${randomBytes(32).toString("hex")}` as `0x${string}`, outPoint: "x:0" };
  },
  available: async () => 20,
};

beforeAll(async () => {
  env = await setup({ env: { PROBA_NETWORK: "mainnet" } });
  env.h.ctx.sponsor = pool as unknown as SponsorPool;
  builder = await env.h.login("builder");
});
afterAll(async () => env.close());

describe("mainnet configuration", () => {
  it("always runs mainnet rules on mainnet, never lab mode, and uses the mainnet RPC and channel sizes", () => {
    const e = loadEnv({ PROBA_NETWORK: "mainnet" });
    expect(e).toMatchObject({ PROBA_POLICY: "mainnet", CKB_RPC_URL: "https://mainnet.ckbapp.dev/", PROBA_HUB_AUTO_ACCEPT_CKB: 500 });
    expect(() => loadEnv({ PROBA_NETWORK: "mainnet", PROBA_POLICY: "testnet" })).toThrow(/mainnet rules/);
    expect(() => loadEnv({ PROBA_NETWORK: "mainnet", PROBA_LAB: "1" })).toThrow(/mainnet/);
    // Mainnet rules can be rehearsed on testnet, with testnet's chain settings.
    expect(loadEnv({ PROBA_POLICY: "mainnet" })).toMatchObject({ PROBA_NETWORK: "testnet", PROBA_POLICY: "mainnet", CKB_RPC_URL: "https://testnet.ckbapp.dev/", PROBA_HUB_AUTO_ACCEPT_CKB: 500 });
    expect(testerDepositShannons("mainnet")).toBe(262n * CKB);
    expect(testerDepositShannons("testnet")).toBe(600n * CKB);
  });

  it("tells browsers the network, the rules, the channel sizes and that there is no custodial wallet", async () => {
    const res = await call<Record<string, unknown>>(env.h, "GET", "/api/hub");
    expect(res.body).toMatchObject({ network: "mainnet", rules: "mainnet", channelFunding: { tester: (200n * CKB).toString(), builder: null }, custodial: false, lab: false });
  });

  it("accepts only mainnet wallet addresses", async () => {
    const t = await env.h.login("tester");
    const pubkey = `03${randomBytes(32).toString("hex")}`;
    const deviceId = randomBytes(16).toString("hex");
    const testnetAddr = await call(env.h, "POST", "/api/me/node", { user: t, body: { pubkey, ckbAddress: `ckt1${"q".repeat(46)}`, deviceId } });
    expect(testnetAddr.status).toBe(400);
    expect((testnetAddr.body as { error: { code: string } }).error.code).toBe("bad_address");
    expect((await call(env.h, "POST", "/api/me/node", { user: t, body: { pubkey, ckbAddress: `ckb1${"q".repeat(46)}`, deviceId } })).status).toBe(200);
  });

  it("refuses testnet invoices for payouts", async () => {
    const { paymentHash, preimage } = newPreimage();
    const inv = fakeInvoice({ amount: 10n * CKB, paymentHash, preimage, description: "x", payeePubkey: "02".padEnd(66, "b"), currency: NETWORK_INFO.testnet.invoiceCurrency });
    await expect(env.h.payouts.validateInvoice(inv, { amount: 10n * CKB, description: "x", payeePubkey: "02".padEnd(66, "b"), minRemainingS: 60 })).rejects.toMatchObject({ code: "wrong_network" });
  });
});

describe("a mainnet wallet is never swapped for another", () => {
  it("refuses a different wallet for the same account, and keeps the one that holds the money", async () => {
    const t = await makeTester(env.h, undefined, { node: false });
    const wallet = { pubkey: `03${randomBytes(32).toString("hex")}`, ckbAddress: `ckb1${"q".repeat(46)}`, deviceId: "device-aaaaaaaaaaaaaaaa" };
    expect((await call(env.h, "POST", "/api/me/node", { user: t, body: wallet })).status).toBe(200);
    const other = await call(env.h, "POST", "/api/me/node", { user: t, body: { ...wallet, pubkey: `03${randomBytes(32).toString("hex")}` } });
    expect(other.status).toBe(409);
    expect((other.body as { error: { code: string } }).error.code).toBe("other_wallet");
    const nodes = await env.h.db.selectFrom("fiber_node").selectAll().where("account_id", "=", t.accountId).execute();
    expect(nodes.map((n) => [n.pubkey, n.retired_at])).toEqual([[wallet.pubkey, null]]);
    expect((await call(env.h, "POST", "/api/me/node", { user: t, body: wallet })).status).toBe(200);
  });
});

describe("mainnet deposits are paid from the tester's own earnings", () => {
  /** A tester whose wallet is registered but has no channel yet: their payouts wait. */
  async function testerWithoutChannel() {
    const t = await makeTester(env.h, undefined, { node: false });
    const pubkey = `03${randomBytes(32).toString("hex")}`;
    await registerNode(env.h.db, t.accountId, pubkey, `ckb1${"q".repeat(40)}${randomBytes(3).toString("hex")}`, "mainnet");
    return { ...t, pubkey };
  }
  async function approvedPayout(t: User & { pubkey: string }, live: Awaited<ReturnType<typeof liveCampaign>>) {
    await enroll(env.h, t, live.id);
    const r = await recordAndSubmit(env.h, t, live, stepOf(live, "first_run"), { durationS: 90 });
    expect((await call(env.h, "POST", `/api/submissions/${r.res.body.id}/approve`, { user: builder })).status).toBe(200);
    await env.h.payouts.settle();
    return env.h.db.selectFrom("payout").selectAll().where("payee_account_id", "=", t.accountId).orderBy("created_at", "desc").executeTakeFirstOrThrow();
  }

  it("refuses builders a top-up, and sends a tester's deposit only once their unpaid earnings cover it", async () => {
    const b = await call(env.h, "POST", "/api/me/sponsor", { user: builder });
    expect((b.body as { error: { code: string } }).error.code).toBe("deposit_required");

    const live = await liveCampaign(env.h, builder);
    const t = await testerWithoutChannel();
    await enroll(env.h, t, live.id);
    const before = sends.length;
    const early = await call<{ error: { code: string } }>(env.h, "POST", "/api/me/sponsor", { user: t });
    expect(early.body.error.code).toBe("deposit_after_earnings");

    const p = await approvedPayout(t, live);
    expect(p.status).not.toBe("paid");
    pool.amount = p.amount_shannons + 1n;
    expect((await call<{ error: { code: string } }>(env.h, "POST", "/api/me/sponsor", { user: t })).body.error.code).toBe("deposit_after_earnings");
    expect(sends.length).toBe(before);

    // Covered in full: the deposit transaction pays the step, on chain; nothing goes over Fiber.
    pool.amount = p.amount_shannons;
    const ok = await call<{ amountShannons: string; txHash: string }>(env.h, "POST", "/api/me/sponsor", { user: t });
    expect(ok.status).toBe(200);
    expect(sends.length).toBe(before + 1);
    const paid = await env.h.db.selectFrom("payout").selectAll().where("id", "=", p.id).executeTakeFirstOrThrow();
    expect(paid).toMatchObject({ status: "paid", deposit_shannons: p.amount_shannons, payment_hash: null });
    const mine = await call<{ payouts: Array<{ id: string; depositShannons: string; depositTxHash: string | null }> }>(env.h, "GET", "/api/me/payouts", { user: t });
    expect(mine.body.payouts.find((x) => x.id === p.id)).toMatchObject({ depositShannons: p.amount_shannons.toString(), depositTxHash: ok.body.txHash });
    const ledger = await env.h.db.selectFrom("ledger_event").select("type").where("ref_id", "=", p.id).execute();
    expect(ledger.map((l) => l.type)).toContain("payout.paid_by_deposit");
    // A second request returns the same deposit; it is never sent twice.
    expect((await call(env.h, "POST", "/api/me/sponsor", { user: t })).status).toBe(200);
    expect(sends.length).toBe(before + 1);
    pool.amount = MAINNET_TESTER_DEPOSIT_SHANNONS;
  });

  it("sends a new deposit from new earnings once the old channel has closed (after a cash-out)", async () => {
    const t = await testerWithoutChannel();
    const p1 = await approvedPayout(t, await liveCampaign(env.h, builder));
    pool.amount = p1.amount_shannons;
    const before = sends.length;
    expect((await call(env.h, "POST", "/api/me/sponsor", { user: t })).status).toBe(200);
    expect(sends.length).toBe(before + 1);
    // The deposit leaves with the channel at cash-out; nothing unpaid is left, so no new deposit yet.
    await closeSponsorships(env.h.db, t.accountId);
    expect((await call<{ error: { code: string } }>(env.h, "POST", "/api/me/sponsor", { user: t })).body.error.code).toBe("deposit_after_earnings");
    // New approved earnings pay for the next channel's deposit.
    const p2 = await approvedPayout(t, await liveCampaign(env.h, builder));
    const second = await call<{ txHash: string }>(env.h, "POST", "/api/me/sponsor", { user: t });
    expect(second.status).toBe(200);
    expect(sends.length).toBe(before + 2);
    expect((await env.h.db.selectFrom("payout").select("status").where("id", "=", p2.id).executeTakeFirstOrThrow()).status).toBe("paid");
    pool.amount = MAINNET_TESTER_DEPOSIT_SHANNONS;
  });

  it("counts a payout that came back from a closed channel, and none that may still arrive", async () => {
    const t = await testerWithoutChannel();
    const p = await approvedPayout(t, await liveCampaign(env.h, builder));
    pool.amount = p.amount_shannons;
    const ask = async () => (await call<{ error?: { code: string } }>(env.h, "POST", "/api/me/sponsor", { user: t })).body.error?.code;
    const attempt = await env.h.db.insertInto("payout_attempt").values({ payout_id: p.id, payment_hash: `0x${randomBytes(32).toString("hex")}` }).returning("id").executeTakeFirstOrThrow();
    const set = async (status: "sending" | "needs_invoice", outcome: "unknown" | "failed" | null) => {
      await env.h.db.updateTable("payout").set({ status, attempts: 1, invoice: null, payment_hash: null }).where("id", "=", p.id).execute();
      await env.h.db.updateTable("payout_attempt").set({ outcome }).where("id", "=", attempt.id).execute();
    };
    for (const [status, outcome] of [["sending", null], ["needs_invoice", null], ["needs_invoice", "unknown"]] as const) {
      await set(status, outcome);
      expect(await ask()).toBe("deposit_after_earnings");
    }
    await set("needs_invoice", "failed");
    expect(await ask()).toBeUndefined();
    expect(await env.h.db.selectFrom("payout").select(["status", "deposit_shannons"]).where("id", "=", p.id).executeTakeFirstOrThrow()).toEqual({ status: "paid", deposit_shannons: p.amount_shannons });
    pool.amount = MAINNET_TESTER_DEPOSIT_SHANNONS;
  });

  it("marks the earnings paid once the chain shows a deposit whose answer was lost", async () => {
    const t = await testerWithoutChannel();
    const p = await approvedPayout(t, await liveCampaign(env.h, builder));
    const txHash = `0x${randomBytes(32).toString("hex")}` as `0x${string}`;
    const lost = {
      amount: p.amount_shannons,
      available: async () => 1,
      sponsor: async (_to: string, beforeSend?: (h: `0x${string}`) => Promise<void>) => {
        await beforeSend?.(txHash);
        throw new SendOutcomeUnknown(new Error("timed out"));
      },
    } as unknown as SponsorPool;
    const ask = () => sponsorNode(env.h.db, lost, t.accountId, null, { perIpPerDay: 100, perHour: 1000, fromEarnings: true });
    expect(await ask()).toMatchObject({ status: "pending", txHash });
    expect(await ask()).toMatchObject({ status: "pending", txHash });
    const payout = () => env.h.db.selectFrom("payout").select(["status", "deposit_shannons"]).where("id", "=", p.id).executeTakeFirstOrThrow();
    expect((await payout()).status).not.toBe("paid");
    const chain = { getTransaction: async () => ({ status: "committed" }) };
    const later = new Date(Date.now() + 60_000);
    await Promise.all([settleSponsorships(env.h.db, chain, {}, later), settleSponsorships(env.h.db, chain, {}, later)]);
    expect(await payout()).toEqual({ status: "paid", deposit_shannons: p.amount_shannons });
    expect((await env.h.db.selectFrom("ledger_event").select("type").where("ref_id", "=", p.id).where("type", "=", "payout.paid_by_deposit").execute())).toHaveLength(1);
    expect(await ask()).toMatchObject({ status: "sent", txHash });
  });

  it("pays a partly covered step's rest over Fiber, to an invoice for exactly the rest", async () => {
    const live = await liveCampaign(env.h, builder);
    const t = await testerWithoutChannel();
    const p = await approvedPayout(t, live);
    const covered = p.amount_shannons / 2n;
    pool.amount = covered;
    expect((await call(env.h, "POST", "/api/me/sponsor", { user: t })).status).toBe(200);
    const row = await env.h.db.selectFrom("payout").selectAll().where("id", "=", p.id).executeTakeFirstOrThrow();
    expect(row).toMatchObject({ status: "needs_invoice", deposit_shannons: covered, invoice: null });
    const reqs = await call<{ requests: Array<{ payoutId: string; amountShannons: string }> }>(env.h, "GET", "/api/me/invoice-requests", { user: t });
    expect(reqs.body.requests.find((r) => r.payoutId === p.id)?.amountShannons).toBe((p.amount_shannons - covered).toString());
    // An invoice for the full amount is refused; the rest is accepted.
    const full = newPreimage();
    const wrong = fakeInvoice({ amount: p.amount_shannons, paymentHash: full.paymentHash, preimage: full.preimage, description: row.description ?? "", payeePubkey: t.pubkey, currency: NETWORK_INFO.mainnet.invoiceCurrency });
    expect((await call(env.h, "POST", `/api/payouts/${p.id}/invoice`, { user: t, body: { invoice: wrong } })).status).toBe(400);
    pool.amount = MAINNET_TESTER_DEPOSIT_SHANNONS;
  });
});

describe("cash-out", () => {
  it("returns the close script for a valid mainnet address on an idle channel, and refuses everything else", async () => {
    const t = await makeTester(env.h);
    const channel = env.h.hub.channels.get(t.pubkey)!;
    const client = new ccc.ClientPublicMainnet();
    const lock = await ccc.Script.fromKnownScript(client, ccc.KnownScript.Secp256k1Blake160, `0x${"ab".repeat(20)}`);
    const address = ccc.Address.fromScript(lock, client).toString();
    const ok = await call<{ script: { code_hash: string; hash_type: string; args: string } }>(env.h, "POST", "/api/me/cashout", { user: t, body: { address, channelId: channel.channelId } });
    expect(ok.status).toBe(200);
    expect(ok.body.script).toEqual({ code_hash: lock.codeHash, hash_type: lock.hashType, args: lock.args });
    const ledger = await env.h.db.selectFrom("ledger_event").select("type").where("type", "=", "wallet.cash_out").execute();
    expect(ledger.length).toBeGreaterThan(0);
    // The wallet page reads the last cash-out back: where it went and the balance sent, the 100 CKB reserve included.
    const ch = await call<{ cashOut: { to: string; shannons: string } | null }>(env.h, "GET", "/api/me/channel", { user: t });
    expect(ch.body.cashOut?.to).toBe(address);
    expect(BigInt(ch.body.cashOut!.shannons)).toBe(channel.remoteBalance + 100n * 100_000_000n);

    const code = async (body: Record<string, unknown>) => {
      const r = await call<{ error: { code: string } }>(env.h, "POST", "/api/me/cashout", { user: t, body });
      return r.status === 200 ? "ok" : r.body.error.code;
    };
    const testnetAddress = ccc.Address.fromScript(lock, new ccc.ClientPublicTestnet()).toString();
    expect(await code({ address: testnetAddress, channelId: channel.channelId })).toBe("bad_address");
    // A one-character typo breaks the bech32m checksum.
    const typo = address.slice(0, -1) + (address.endsWith("q") ? "p" : "q");
    expect(await code({ address: typo, channelId: channel.channelId })).toBe("bad_address");
    expect(await code({ address, channelId: `0x${"cd".repeat(32)}` })).toBe("not_found");
    channel.pendingTlcs = [{ id: "0x1", amount: "0x1", paymentHash: "0x0", expiry: 0, status: "Offered" }] as never;
    expect(await code({ address, channelId: channel.channelId })).toBe("payment_in_flight");
    channel.pendingTlcs = [];
    const other = await makeTester(env.h);
    const r = await call(env.h, "POST", "/api/me/cashout", { user: other, body: { address, channelId: channel.channelId } });
    expect(r.status).toBe(404);
  });
});

describe("one device per wallet", () => {
  it("refuses the same wallet on a second device until the first has been quiet for 90 s", async () => {
    const t = await env.h.login("tester");
    const pubkey = `03${randomBytes(32).toString("hex")}`;
    const ckbAddress = `ckb1${"q".repeat(46)}`;
    const [phone, laptop] = [randomBytes(16).toString("hex"), randomBytes(16).toString("hex")];
    const register = (deviceId?: string) => call<{ error?: { code: string } }>(env.h, "POST", "/api/me/node", { user: t, body: { pubkey, ckbAddress, ...(deviceId ? { deviceId } : {}) } });
    expect((await register(phone)).status).toBe(200);
    expect((await register()).body.error?.code).toBe("device_required");
    const second = await register(laptop);
    expect(second.status).toBe(409);
    expect(second.body.error?.code).toBe("wallet_open_elsewhere");
    // The holder keeps it by reporting presence; the other device is refused there too.
    expect((await call(env.h, "POST", "/api/me/presence", { user: t, body: { deviceId: phone } })).status).toBe(200);
    expect((await call(env.h, "POST", "/api/me/presence", { user: t, body: { deviceId: laptop } })).status).toBe(409);
    // Once the phone has been quiet for 90 s, the laptop takes over.
    await env.h.db.updateTable("fiber_node").set({ active_device_seen: new Date(Date.now() - 91_000) }).where("pubkey", "=", pubkey).execute();
    expect((await register(laptop)).status).toBe(200);
    expect((await register(phone)).status).toBe(409);
  });
});

describe("a new channel after this browser lost the old one's data", () => {
  it("closes the old channel only when the owner accepts that its balance stays locked, once per 10 minutes", async () => {
    const t = await makeTester(env.h);
    const channel = env.h.hub.channels.get(t.pubkey)!;
    // Only an explicit confirmation that the old balance stays behind closes it.
    expect((await call(env.h, "POST", "/api/me/channel/recover", { user: t, body: {} })).status).toBe(400);
    expect((await call(env.h, "POST", "/api/me/channel/recover", { user: t, body: { confirm: true } })).status).toBe(400);
    // Not while a payment is on the channel.
    channel.pendingTlcs = [{ id: "0x1" } as never];
    expect((await call<{ error: { code: string } }>(env.h, "POST", "/api/me/channel/recover", { user: t, body: { confirm: true, forfeit: true } })).body.error.code).toBe("payment_in_flight");
    channel.pendingTlcs = [];
    const first = await call<{ closing: number; strandedShannons: string }>(env.h, "POST", "/api/me/channel/recover", { user: t, body: { confirm: true, forfeit: true } });
    expect(first.body.closing).toBe(1);
    expect(BigInt(first.body.strandedShannons)).toBe(channel.remoteBalance + 100n * CKB);
    expect(env.h.hub.closed).toContainEqual({ channelId: channel.channelId, force: true });
    // The wallet page shows what stayed behind.
    const ch = await call<{ abandoned: { strandedShannons: string } | null }>(env.h, "GET", "/api/me/channel", { user: t });
    expect(ch.body.abandoned?.strandedShannons).toBe(first.body.strandedShannons);
    // Nothing left open: a repeat closes nothing.
    expect((await call<{ closing: number }>(env.h, "POST", "/api/me/channel/recover", { user: t, body: { confirm: true, forfeit: true } })).body.closing).toBe(0);
    // A second open channel within 10 minutes is not force-closed again.
    channel.stateName = "ChannelReady";
    const again = await call<{ error: { code: string } }>(env.h, "POST", "/api/me/channel/recover", { user: t, body: { confirm: true, forfeit: true } });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe("recovery_in_progress");
  });

  it("never closes a builder's channel while campaign budget is locked in it", async () => {
    const b = await env.h.login("builder");
    const live = await liveCampaign(env.h, b);
    const pubkey = `03${randomBytes(32).toString("hex")}`;
    await registerNode(env.h.db, b.accountId, pubkey, `ckb1${"q".repeat(40)}${randomBytes(3).toString("hex")}`, "mainnet");
    env.h.hub.addPayee(pubkey);
    const channel = env.h.hub.channels.get(pubkey)!;
    channel.pendingTlcs = [{ id: 1n, amount: CKB, paymentHash: "0x1", expiry: new Date(), status: "received" } as never];
    const r = await call<{ error: { code: string } }>(env.h, "POST", "/api/me/channel/recover", { user: b, body: { confirm: true, forfeit: true } });
    expect(r.body.error.code).toBe("campaigns_live");
    // No locked tranche but a live campaign: still refused.
    channel.pendingTlcs = [];
    const r2 = await call<{ error: { code: string } }>(env.h, "POST", "/api/me/channel/recover", { user: b, body: { confirm: true, forfeit: true } });
    expect(r2.body.error.code).toBe("campaigns_live");
    const c = await env.h.db.selectFrom("campaign").select("status").where("id", "=", live.id).executeTakeFirstOrThrow();
    expect(c.status).toBe("live");
    expect(env.h.hub.closed.some((x) => x.channelId === channel.channelId)).toBe(false);
  });
});

describe("channel-key backups and restore", () => {
  const backup = (channelId: string, ciphertext = "A".repeat(40)) => ({ channelId, ciphertext, iv: "B".repeat(16), version: 1 });

  it("keeps the first encrypted backup of each channel, for its own wallet only", async () => {
    const t = await makeTester(env.h);
    const channel = env.h.hub.channels.get(t.pubkey)!;
    expect((await call(env.h, "POST", "/api/me/channel-backups", { user: t, body: backup(channel.channelId) })).status).toBe(200);
    // A second write for the same channel never replaces the first: the keys never change.
    expect((await call(env.h, "POST", "/api/me/channel-backups", { user: t, body: backup(channel.channelId, "C".repeat(40)) })).status).toBe(200);
    const list = await call<{ backups: Array<{ channelId: string; ciphertext: string }> }>(env.h, "GET", "/api/me/channel-backups", { user: t });
    expect(list.body.backups).toEqual([expect.objectContaining({ channelId: channel.channelId, ciphertext: "A".repeat(40) })]);
    // Not a channel of this wallet.
    expect((await call(env.h, "POST", "/api/me/channel-backups", { user: t, body: backup(`0x${"ab".repeat(32)}`) })).status).toBe(404);
    // Malformed ciphertext.
    expect((await call(env.h, "POST", "/api/me/channel-backups", { user: t, body: { ...backup(channel.channelId), ciphertext: "<script>" } })).status).toBe(400);
    const other = await makeTester(env.h);
    const theirs = await call<{ backups: unknown[] }>(env.h, "GET", "/api/me/channel-backups", { user: other });
    expect(theirs.body.backups).toEqual([]);
  });

  it("restores only with a backup: closes the channel, reports its close transaction, and records the claim", async () => {
    const t = await makeTester(env.h);
    const channel = env.h.hub.channels.get(t.pubkey)!;
    const refused = await call<{ error: { code: string } }>(env.h, "POST", "/api/me/channel/recover", { user: t, body: { confirm: true, restore: true } });
    expect(refused.body.error.code).toBe("no_backup");
    expect(env.h.hub.closed.some((x) => x.channelId === channel.channelId)).toBe(false);

    await call(env.h, "POST", "/api/me/channel-backups", { user: t, body: backup(channel.channelId) });
    const ok = await call<{ closing: number; restoring: boolean; shannons: string }>(env.h, "POST", "/api/me/channel/recover", { user: t, body: { confirm: true, restore: true } });
    expect(ok.body).toMatchObject({ closing: 1, restoring: true, shannons: (channel.remoteBalance + 100n * CKB).toString() });
    expect(env.h.hub.closed).toContainEqual({ channelId: channel.channelId, force: true });

    type Restoring = { restoring: { channels: Array<{ channelId: string; closeTxHash: string | null; claimTxHash: string | null }> } | null };
    const during = await call<Restoring>(env.h, "GET", "/api/me/channel", { user: t });
    expect(during.body.restoring?.channels).toEqual([expect.objectContaining({ channelId: channel.channelId, closeTxHash: `0x${"cc".repeat(32)}`, claimTxHash: null })]);

    const claim = `0x${"dd".repeat(32)}`;
    expect((await call(env.h, "POST", "/api/me/channel-restored", { user: t, body: { channelId: channel.channelId, txHash: claim } })).status).toBe(200);
    expect((await call(env.h, "POST", "/api/me/channel-restored", { user: t, body: { channelId: channel.channelId, txHash: claim } })).status).toBe(200);
    const after = await call<Restoring>(env.h, "GET", "/api/me/channel", { user: t });
    expect(after.body.restoring?.channels[0]?.claimTxHash).toBe(claim);
    const events = await env.h.db.selectFrom("ledger_event").select("type").where("type", "=", "wallet.channel_restored").execute();
    expect(events.length).toBe(1);
  });
});

describe("closing a lost channel when the hub does not answer", () => {
  it("records the restore before closing, and closes the channel on a later run", async () => {
    const t = await makeTester(env.h);
    const channel = env.h.hub.channels.get(t.pubkey)!;
    await call(env.h, "POST", "/api/me/channel-backups", { user: t, body: { channelId: channel.channelId, ciphertext: "A".repeat(40), iv: "B".repeat(16), version: 1 } });
    const down = vi.spyOn(env.h.hub, "closeChannel").mockRejectedValue(new RpcTransportError("shutdown_channel", "timeout", "timed out"));
    const r = await call<{ closing: number }>(env.h, "POST", "/api/me/channel/recover", { user: t, body: { confirm: true, restore: true } });
    expect(r.status).toBe(200);
    expect(r.body.closing).toBe(1);
    // The wallet already knows what to claim once the channel has closed.
    const during = await call<{ restoring: { channels: Array<{ channelId: string }> } | null }>(env.h, "GET", "/api/me/channel", { user: t });
    expect(during.body.restoring?.channels.map((c) => c.channelId)).toEqual([channel.channelId]);
    const errors: string[] = [];
    await retryChannelCloses(env.h.db, env.h.hub, (m) => errors.push(m));
    expect(errors.some((m) => m.includes(channel.channelId))).toBe(true);
    expect(channel.stateName).toBe("ChannelReady");
    down.mockRestore();

    const other = await makeTester(env.h);
    await retryChannelCloses(env.h.db, env.h.hub, (m) => errors.push(m));
    expect(channel.stateName).toBe("Closed");
    // Nobody else's channel is touched, and there is nothing left to close.
    expect(env.h.hub.channels.get(other.pubkey)!.stateName).toBe("ChannelReady");
    expect(await retryChannelCloses(env.h.db, env.h.hub, () => undefined)).toBe(0);
  });

  it("does not send a second deposit when only the work after a sent one fails", async () => {
    const t = await makeTester(env.h);
    await env.h.db
      .insertInto("payout")
      .values({ campaign_id: null, submission_id: null, tranche_id: null, payee_account_id: t.accountId, payee_pubkey: t.pubkey, kind: "base", amount_shannons: 262n * CKB, deposit_shannons: 0n, deposit_sponsorship_id: null, description: `proba:v1:test:${randomBytes(4).toString("hex")}`, invoice: null, invoice_expires_at: null, invoice_final_delta_ms: null, payment_hash: null, status: "needs_invoice", last_error: null, preimage: null, fee_shannons: null, first_sent_at: null, paid_at: null })
      .execute();
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const before = sends.length;
    const ask = () => sponsorNode(env.h.db, pool, t.accountId, null, { perIpPerDay: 100, perHour: 1000, fromEarnings: true, onDepositPaid: () => Promise.reject(new RpcTransportError("settle_invoice", "timeout", "timed out")) });
    const first = await ask();
    expect(first.status).toBe("sent");
    expect((await ask()).txHash).toBe(first.txHash);
    expect(sends.length).toBe(before + 1);
    quiet.mockRestore();
  });
});

describe("Proba's demo builder node", () => {
  it("issues its own refund invoice when a demo campaign closes, so the unused budget comes back", async () => {
    const b = await env.h.login("builder");
    const pubkey = `03${randomBytes(32).toString("hex")}`;
    await registerNode(env.h.db, b.accountId, pubkey, `ckb1${"q".repeat(40)}${randomBytes(3).toString("hex")}`, "mainnet");
    env.h.hub.addPayee(pubkey);
    const description = `proba:v1:refund:${randomBytes(4).toString("hex")}`;
    const refund = await env.h.db
      .insertInto("payout")
      .values({ campaign_id: null, submission_id: null, tranche_id: null, payee_account_id: b.accountId, payee_pubkey: pubkey, kind: "refund", amount_shannons: 241n * CKB, deposit_shannons: 0n, deposit_sponsorship_id: null, description, invoice: null, invoice_expires_at: null, invoice_final_delta_ms: null, payment_hash: null, status: "needs_invoice", last_error: null, preimage: null, fee_shannons: null, first_sent_at: null, paid_at: null })
      .returning("id")
      .executeTakeFirstOrThrow();
    const asked: Array<Record<string, string>> = [];
    const rpc = {
      call: async (method: string, params: Array<Record<string, string>>) => {
        expect(method).toBe("new_invoice");
        asked.push(params[0]!);
        const { paymentHash } = newPreimage();
        return { invoice_address: fakeInvoice({ amount: BigInt(params[0]!.amount!), paymentHash, description: params[0]!.description!, payeePubkey: pubkey, currency: params[0]!.currency }) };
      },
    } as unknown as FiberRpc;
    const funder = new DemoFunder(env.h.db, rpc, pubkey, env.h.payouts, "mainnet");
    expect(await funder.invoiceRefunds()).toBe(1);
    expect(asked[0]).toMatchObject({ amount: `0x${(241n * CKB).toString(16)}`, description, currency: NETWORK_INFO.mainnet.invoiceCurrency, hash_algorithm: "sha256" });
    const row = await env.h.db.selectFrom("payout").select(["status", "invoice"]).where("id", "=", refund.id).executeTakeFirstOrThrow();
    expect(row.status).not.toBe("needs_invoice");
    expect(row.invoice).toBeTruthy();
    // Nothing left to invoice: a second run asks for nothing.
    expect(await funder.invoiceRefunds()).toBe(0);
  });
});
