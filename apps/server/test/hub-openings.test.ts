import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { ccc } from "@ckb-ccc/core";
import { createHarness, type Harness } from "./harness.js";
import { cellsToCut, splitHubCells } from "../src/ckb/hub-cells.js";
import { HubCoins, NEGOTIATION_LIMIT_MS, dropStaleOpenings } from "../src/services/hub-openings.js";
import { CustodyService, type CustodyNode } from "../src/services/custody.js";

const CKB = 100_000_000n;
const ADDR = "ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsqtvant0fv0wm288n5hepa40d46ynmv6xtsynusny";
const key = () => `03${randomBytes(32).toString("hex")}`;

let h: Harness;
beforeAll(async () => {
  h = await createHarness();
});
afterAll(async () => h.close());
beforeEach(() => h.hub.channels.clear());

/** A channel of `pubkey` with the hub in the given state, opened `ageMs` ago. */
function channel(pubkey: string, stateName: string, ageMs = 0): string {
  h.hub.addPayee(pubkey);
  const c = h.hub.channels.get(pubkey)!;
  Object.assign(c, { stateName, createdAt: new Date(Date.now() - ageMs) });
  return c.channelId;
}
const quiet = () => undefined;

describe("half-made channels on the hub", () => {
  it("are dropped once nobody finished them, and only those", async () => {
    const old = NEGOTIATION_LIMIT_MS + 1000;
    const gone = [channel(key(), "NegotiatingFunding", old), channel(key(), "CollaboratingFundingTx", old), channel(key(), "SigningCommitment", old)];
    const kept = [channel(key(), "CollaboratingFundingTx", 60_000), channel(key(), "AwaitingTxSignatures", old), channel(key(), "AwaitingChannelReady", old), channel(key(), "ChannelReady", old)];
    expect(await dropStaleOpenings(h.hub, quiet)).toBe(3);
    const left = (await h.hub.listChannels()).map((c) => c.channelId);
    expect(left.sort()).toEqual(kept.sort());
    for (const id of gone) expect(left).not.toContain(id);
  });

  it("one the hub refuses to drop does not keep the others", async () => {
    const refused = channel(key(), "SigningCommitment", NEGOTIATION_LIMIT_MS * 2);
    channel(key(), "NegotiatingFunding", NEGOTIATION_LIMIT_MS * 2);
    const abandon = h.hub.abandonChannel.bind(h.hub);
    h.hub.abandonChannel = async (id) => (id === refused ? Promise.reject(new Error("our signature has been sent")) : abandon(id));
    const said: string[] = [];
    try {
      expect(await dropStaleOpenings(h.hub, (msg) => said.push(msg))).toBe(1);
    } finally {
      h.hub.abandonChannel = abandon;
    }
    expect(said).toHaveLength(1);
    expect((await h.hub.listChannels()).map((c) => c.channelId)).toEqual([refused]);
  });

  it("are no wallet: nothing to recover, and no reason to refuse the custodial one", async () => {
    const user = await h.login("tester");
    const pubkey = key();
    expect((await h.app.inject({ method: "POST", url: "/api/me/node", headers: { cookie: user.cookie }, payload: { pubkey, ckbAddress: ADDR } })).statusCode).toBe(200);
    channel(pubkey, "CollaboratingFundingTx");
    const recover = await h.app.inject({ method: "POST", url: "/api/me/channel/recover", headers: { cookie: user.cookie }, payload: { confirm: true, forfeit: true } });
    expect(recover.json()).toMatchObject({ closing: 0, strandedShannons: "0" });
    expect(h.hub.closed).toHaveLength(0);

    const custody = new CustodyService(h.db, h.hub, { pubkey: key(), ckbAddress: ADDR } as unknown as CustodyNode);
    h.hub.channels.get(pubkey)!.stateName = "AwaitingTxSignatures";
    await expect(custody.enable(user.accountId)).rejects.toMatchObject({ code: "browser_wallet_exists" });
    h.hub.channels.get(pubkey)!.stateName = "NegotiatingFunding";
    await custody.enable(user.accountId);
    expect((await h.db.selectFrom("fiber_node").select("custodial").where("account_id", "=", user.accountId).where("retired_at", "is", null).executeTakeFirstOrThrow()).custodial).toBe(true);
  });
});

describe("the hub's coins", () => {
  const each = 6100n * CKB;
  it("are cut from the largest one while too few can fund a channel", () => {
    expect(cellsToCut([49_467n * CKB], each, 8)).toBe(7);
    expect(cellsToCut([290_000n * CKB, 6200n * CKB, 90n * CKB], each, 8)).toBe(6);
    // Half of them are there: not worth a transaction yet.
    expect(cellsToCut([90_000n * CKB, 6200n * CKB, 6200n * CKB, 6200n * CKB], each, 8)).toBe(0);
    // Too small to give two.
    expect(cellsToCut([12_200n * CKB], each, 8)).toBe(0);
    expect(cellsToCut([12_201n * CKB], each, 8)).toBe(1);
    expect(cellsToCut([5000n * CKB, 5000n * CKB], each, 8)).toBe(0);
    expect(cellsToCut([], each, 8)).toBe(0);
  });

  it("what is left of the largest can always fund a channel too", () => {
    for (const total of [12_201n, 18_300n, 18_301n, 49_467n, 154_963n]) {
      const n = BigInt(cellsToCut([total * CKB], each, 8));
      expect(total * CKB - n * each).toBeGreaterThan(each);
    }
  });

  it("are cut again after the hub's node spent them, though the server's CKB client remembers them", async () => {
    // The client's own memory is the real one; only the chain behind it is ours.
    const client = new ccc.ClientPublicTestnet();
    const signer = new ccc.SignerCkbPrivateKey(client, `0x${"11".repeat(32)}`);
    const { script: lock } = await signer.getRecommendedAddressObj();
    const cell = (txHash: string, index: number, capacity: bigint) => ccc.Cell.from({ outPoint: { txHash, index }, cellOutput: { lock, capacity }, outputData: "0x" });
    const refill = (byte: string) => [cell(`0x${byte.repeat(32)}`, 0, 100_000n * CKB)];
    let chain = refill("aa");
    client.findCellsOnChain = async function* () {
      yield* chain;
    };
    client.getCell = async (at) => chain.find((c) => c.outPoint.eq(at));
    client.sendTransactionNoCache = async (like) => {
      const tx = ccc.Transaction.from(like);
      expect(tx.inputs.every((i) => chain.some((c) => c.outPoint.eq(i.previousOutput)))).toBe(true);
      chain = tx.outputs.map((o, i) => cell(tx.hash(), i, o.capacity));
      return tx.hash();
    };
    const big = () => chain.filter((c) => c.cellOutput.capacity >= each).length;
    expect(await splitHubCells(signer, each, 8)).toMatch(/^0x/);
    expect(big()).toBe(8);
    expect(await splitHubCells(signer, each, 8)).toBeNull();
    chain = refill("bb");
    expect(await splitHubCells(signer, each, 8)).toMatch(/^0x/);
    expect(big()).toBe(8);
  });

  it("are left alone while somebody opens a channel or was just sent a top-up, and right after a cut", async () => {
    let cuts = 0;
    let answer: string | null = null;
    const coins = new HubCoins(h.db, h.hub, async () => (cuts++, answer));
    const now = Date.now();
    const at = (s: number) => new Date(now + s * 1000);
    for (const state of ["NegotiatingFunding", "SigningCommitment", "AwaitingTxSignatures", "AwaitingChannelReady"]) {
      h.hub.channels.clear();
      channel(key(), state);
      expect(await coins.run(at(0))).toBeNull();
    }
    expect(cuts).toBe(0);
    h.hub.channels.clear();
    channel(key(), "ChannelReady");
    // Signed by the hub an hour ago and never finished: that one waits for nobody.
    channel(key(), "AwaitingTxSignatures", 3600_000);
    // Nothing needed: it looks again the next minute.
    await coins.run(at(0));
    await coins.run(at(60));
    expect(cuts).toBe(2);

    const user = await h.login("tester");
    await h.app.inject({ method: "POST", url: "/api/me/node", headers: { cookie: user.cookie }, payload: { pubkey: key(), ckbAddress: ADDR } });
    const node = await h.db.selectFrom("fiber_node").select("id").where("account_id", "=", user.accountId).executeTakeFirstOrThrow();
    await h.db.insertInto("sponsorship").values({ account_id: user.accountId, node_id: node.id, status: "committed", amount_shannons: 600n * CKB, ip: "198.51.100.77", created_at: at(100) }).execute();
    await coins.run(at(120));
    expect(cuts).toBe(2);
    answer = "0xcut";
    expect(await coins.run(at(100 + 181))).toBe("0xcut");
    expect(await coins.run(at(100 + 181 + 299))).toBeNull();
    expect(cuts).toBe(3);
    await coins.run(at(100 + 181 + 301));
    expect(cuts).toBe(4);
  });
});
