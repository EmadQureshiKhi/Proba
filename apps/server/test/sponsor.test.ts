import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { createHarness, type Harness } from "./harness.js";
import { ccc } from "@ckb-ccc/core";
import { SendOutcomeUnknown, SponsorPoolEmptyError, refusedForGood, type SponsorPool } from "../src/ckb/sponsor-pool.js";
import { settleSponsorships } from "../src/services/nodes.js";
import { HubFunds } from "../src/services/hub-funds.js";

const ADDR = "ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsqtvant0fv0wm288n5hepa40d46ynmv6xtsynusny";

/** A pool that counts sends and yields for a moment, as a real broadcast would, so requests overlap. */
class CountingPool {
  readonly amount = 600n * 100_000_000n;
  readonly sends: string[] = [];
  async sponsor(address: string) {
    this.sends.push(address);
    await new Promise((r) => setTimeout(r, 25));
    return { txHash: `0x${randomBytes(32).toString("hex")}` as `0x${string}`, outPoint: "x:0" };
  }
  async available() {
    return 1000;
  }
}

let h: Harness;
let pool: CountingPool;

beforeAll(async () => {
  h = await createHarness();
  pool = new CountingPool();
  h.ctx.sponsor = pool as unknown as SponsorPool;
});
afterAll(async () => h.close());

async function testerWithNode(): Promise<{ accountId: string; cookie: string }> {
  const user = await h.login("tester");
  const res = await h.app.inject({ method: "POST", url: "/api/me/node", headers: { cookie: user.cookie }, payload: { pubkey: `03${randomBytes(32).toString("hex")}`, ckbAddress: ADDR } });
  expect(res.statusCode).toBe(200);
  return user;
}

const sponsor = (cookie: string, ip: string) => h.app.inject({ method: "POST", url: "/api/me/sponsor", headers: { cookie }, remoteAddress: ip });

describe("testnet sponsorship under concurrency", () => {
  it("sends one sponsorship when one account asks many times at once", async () => {
    const pool0 = pool.sends.length;
    const user = await testerWithNode();
    const responses = await Promise.all(Array.from({ length: 10 }, () => sponsor(user.cookie, "198.51.100.10")));
    for (const r of responses) {
      expect(r.statusCode).toBe(200);
      expect(["pending", "sent"]).toContain(r.json().status);
    }
    expect(pool.sends.length - pool0).toBe(1);
    const rows = await h.db.selectFrom("sponsorship").selectAll().where("account_id", "=", user.accountId).execute();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe("sent");
    // Asked again later, the account gets its one sponsorship back.
    const again = await sponsor(user.cookie, "198.51.100.11");
    expect(again.json()).toMatchObject({ status: "sent", txHash: rows[0]!.tx_hash });
    expect(pool.sends.length - pool0).toBe(1);
  });

  it("sends one sponsorship when one account asks at once from many addresses", async () => {
    const pool0 = pool.sends.length;
    const user = await testerWithNode();
    // Different addresses take different locks: only the live-sponsorship index stands between these requests.
    const responses = await Promise.all(Array.from({ length: 10 }, (_, i) => sponsor(user.cookie, `198.51.100.${100 + i}`)));
    for (const r of responses) {
      expect(r.statusCode).toBe(200);
      expect(["pending", "sent"]).toContain(r.json().status);
    }
    expect(pool.sends.length - pool0).toBe(1);
    expect(await h.db.selectFrom("sponsorship").select("id").where("account_id", "=", user.accountId).execute()).toHaveLength(1);
  });

  it("holds the per-network daily cap when many accounts ask at once from one address", async () => {
    const pool0 = pool.sends.length;
    const ip = "198.51.100.20";
    const users = await Promise.all(Array.from({ length: 8 }, () => testerWithNode()));
    const responses = await Promise.all(users.map((u) => sponsor(u.cookie, ip)));
    const ok = responses.filter((r) => r.statusCode === 200);
    const refused = responses.filter((r) => r.statusCode === 409);
    expect(ok).toHaveLength(5);
    expect(refused).toHaveLength(3);
    for (const r of refused) expect(r.json().error.code).toBe("limit_reached");
    expect(pool.sends.length - pool0).toBe(5);
    const rows = await h.db.selectFrom("sponsorship").select("id").where("ip", "=", ip).where("status", "<>", "failed").execute();
    expect(rows).toHaveLength(5);
  });

  it("holds the hourly cap across all addresses, so spoofed forwarded-for headers cannot drain the pool", async () => {
    const capped = await createHarness({ env: { PROBA_SPONSOR_PER_HOUR: "3" } });
    try {
      const counting = new CountingPool();
      capped.ctx.sponsor = counting as unknown as SponsorPool;
      const users = await Promise.all(
        Array.from({ length: 6 }, async () => {
          const user = await capped.login("tester");
          const res = await capped.app.inject({ method: "POST", url: "/api/me/node", headers: { cookie: user.cookie }, payload: { pubkey: `03${randomBytes(32).toString("hex")}`, ckbAddress: ADDR } });
          expect(res.statusCode).toBe(200);
          return user;
        }),
      );
      const responses = await Promise.all(users.map((u, i) => capped.app.inject({ method: "POST", url: "/api/me/sponsor", headers: { cookie: u.cookie }, remoteAddress: `203.0.113.${i + 1}` })));
      expect(responses.filter((r) => r.statusCode === 200)).toHaveLength(3);
      const refused = responses.filter((r) => r.statusCode === 409);
      expect(refused).toHaveLength(3);
      for (const r of refused) expect(r.json().error.code).toBe("limit_reached");
      expect(counting.sends).toHaveLength(3);
      // An account that already has its top-up still gets it back once the cap is reached.
      const winner = users[responses.findIndex((r) => r.statusCode === 200)]!;
      const again = await capped.app.inject({ method: "POST", url: "/api/me/sponsor", headers: { cookie: winner.cookie }, remoteAddress: "203.0.113.99" });
      expect(again.statusCode).toBe(200);
      expect(counting.sends).toHaveLength(3);
    } finally {
      await capped.close();
    }
  });

  it("refuses a top-up when the hub cannot fund the channel that follows, and resumes once it can", async () => {
    const CKB = 100_000_000n;
    let hubBalance = 5_000n * CKB;
    const funds = new HubFunds(async () => hubBalance, 6_100n * CKB);
    await funds.refresh();
    expect(funds.channelsLeft()).toBe(0);
    h.ctx.hubFunds = funds;
    try {
      const user = await testerWithNode();
      const sends = pool.sends.length;
      const refused = await sponsor(user.cookie, "198.51.100.77");
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error.code).toBe("hub_out_of_funds");
      expect(pool.sends.length).toBe(sends);
      hubBalance = 13_000n * CKB;
      await funds.refresh();
      expect(funds.channelsLeft()).toBe(2);
      expect((await sponsor(user.cookie, "198.51.100.77")).statusCode).toBe(200);
      expect(pool.sends.length).toBe(sends + 1);
    } finally {
      h.ctx.hubFunds = null;
    }
  });

  it("answers an empty top-up pool with a clear 409, raises one operator alert, and lets the tester ask again later", async () => {
    const empty = { amount: pool.amount, sponsor: async () => Promise.reject(new SponsorPoolEmptyError()), available: async () => 0 };
    h.ctx.sponsor = empty as unknown as SponsorPool;
    try {
      const [a, b] = [await testerWithNode(), await testerWithNode()];
      for (const u of [a, b]) {
        const res = await sponsor(u.cookie, "198.51.100.88");
        expect(res.statusCode).toBe(409);
        expect(res.json().error.code).toBe("sponsor_pool_empty");
      }
      const alerts = await h.db.selectFrom("ops_alert").select("message").where("kind", "=", "sponsor").where("resolved_at", "is", null).execute();
      expect(alerts).toHaveLength(1);
      expect(await h.db.selectFrom("sponsorship").select("status").where("account_id", "=", a.accountId).execute()).toEqual([{ status: "failed" }]);
      h.ctx.sponsor = pool as unknown as SponsorPool;
      expect((await sponsor(a.cookie, "198.51.100.88")).statusCode).toBe(200);
      // Somebody refilled the pool, so there is nothing left to tell.
      expect(await h.db.selectFrom("ops_alert").select("id").where("kind", "=", "sponsor").where("resolved_at", "is", null).execute()).toEqual([]);
    } finally {
      h.ctx.sponsor = pool as unknown as SponsorPool;
    }
  });

  it("never sends twice when the answer to a send is lost: the chain says what happened", async () => {
    const hash = () => `0x${randomBytes(32).toString("hex")}` as `0x${string}`;
    let next = hash();
    let tries = 0;
    h.ctx.sponsor = {
      amount: pool.amount,
      available: async () => 5,
      sponsor: async (_to: string, beforeSend?: (h: `0x${string}`) => Promise<void>) => {
        tries++;
        await beforeSend?.(next);
        throw new SendOutcomeUnknown(new Error("socket hang up"));
      },
    } as unknown as SponsorPool;
    const chain = new Map<string, { status: string; reason?: string }>();
    const node = { getTransaction: async (x: string) => chain.get(x) };
    const later = (s: number) => new Date(Date.now() + s * 1000);
    const row = (id: string) => h.db.selectFrom("sponsorship").selectAll().where("account_id", "=", id).orderBy("created_at", "desc").executeTakeFirstOrThrow();
    try {
      const user = await testerWithNode();
      expect((await sponsor(user.cookie, "198.51.100.60")).json()).toMatchObject({ status: "pending", txHash: next });
      // Asked again and again: still one send.
      for (let i = 0; i < 3; i++) expect((await sponsor(user.cookie, "198.51.100.60")).json().status).toBe("pending");
      expect(tries).toBe(1);
      await settleSponsorships(h.db, node, {}, later(60));
      expect((await row(user.accountId)).status).toBe("pending");
      chain.set(next, { status: "sent" });
      await settleSponsorships(h.db, node, {}, later(61));
      await settleSponsorships(h.db, node, {}, later(62));
      expect(await row(user.accountId)).toMatchObject({ status: "sent", tx_hash: next });
      const id = (await row(user.accountId)).id;
      expect(await h.db.selectFrom("ledger_event").select("type").where("ref_id", "=", id).execute()).toEqual([{ type: "sponsorship.sent" }]);

      // One no node has ever heard of was not sent, and one the chain refused neither: both may ask again.
      const lost = await testerWithNode();
      next = hash();
      await sponsor(lost.cookie, "198.51.100.61");
      await settleSponsorships(h.db, node, {}, later(9 * 60));
      expect((await row(lost.accountId)).status).toBe("pending");
      await settleSponsorships(h.db, node, {}, later(11 * 60));
      expect((await row(lost.accountId)).status).toBe("failed");
      next = hash();
      chain.set(next, { status: "rejected", reason: "the cell was spent" });
      await sponsor(lost.cookie, "198.51.100.61");
      // One node's no can come from a second question about a transaction another node took.
      await settleSponsorships(h.db, node, {}, later(60));
      expect((await row(lost.accountId)).status).toBe("pending");
      await settleSponsorships(h.db, node, {}, later(11 * 60));
      expect(await row(lost.accountId)).toMatchObject({ status: "failed", error: "the cell was spent" });
    } finally {
      h.ctx.sponsor = pool as unknown as SponsorPool;
    }
  });

  it("takes only a no that holds everywhere for a no", () => {
    const base = { message: "", code: -301, data: "" };
    expect(refusedForGood(new ccc.ErrorClientVerification(base, "lock", 0, 1, "type", "0x"))).toBe(true);
    // What a second node answers about a transaction the first one took.
    for (const e of [new ccc.ErrorClientBase({ ...base, data: "Resolve(Dead(OutPoint(0x00)))" }), new ccc.ErrorClientDuplicatedTransaction(base, "0x"), new Error("fetch failed")]) expect(refusedForGood(e)).toBe(false);
  });

  it("lets an account whose sponsorship failed ask again", async () => {
    const user = await testerWithNode();
    const failing = { amount: pool.amount, sponsor: async () => Promise.reject(new Error("sponsor pool is empty")) };
    h.ctx.sponsor = failing as unknown as SponsorPool;
    try {
      const first = await sponsor(user.cookie, "198.51.100.30");
      expect(first.statusCode).toBe(500);
    } finally {
      h.ctx.sponsor = pool as unknown as SponsorPool;
    }
    const second = await sponsor(user.cookie, "198.51.100.30");
    expect(second.json().status).toBe("sent");
    const rows = await h.db.selectFrom("sponsorship").select("status").where("account_id", "=", user.accountId).orderBy("created_at").execute();
    expect(rows.map((r) => r.status)).toEqual(["failed", "sent"]);
  });
});
