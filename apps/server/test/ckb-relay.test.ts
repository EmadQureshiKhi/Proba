import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CkbRelay, MAX_BEHIND } from "../src/ckb/relay.js";

type Mode = { status?: number; body?: string; hang?: boolean; reply?: object };
/** A public CKB node that does as it is told, and counts what it was asked. */
class Node {
  asked: string[] = [];
  tip = 1000;
  mode: Mode = {};
  private server!: Server;
  url = "";
  async start() {
    this.server = createServer((req, res) => {
      let body = "";
      req.on("data", (d: Buffer) => (body += d.toString()));
      req.on("end", () => {
        const { method } = JSON.parse(body) as { method: string };
        this.asked.push(method);
        if (this.mode.hang) return;
        if (this.mode.status) return void res.writeHead(this.mode.status).end("sorry");
        if (this.mode.body) return void res.end(this.mode.body);
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 7, ...(this.mode.reply ?? { result: method === "get_tip_block_number" ? `0x${this.tip.toString(16)}` : `${method} from ${this.url}` }) }));
      });
    });
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/`;
  }
  stop() {
    this.server.closeAllConnections();
    return new Promise((r) => this.server.close(r));
  }
}

const a = new Node();
const b = new Node();
let at = 0;
let said: string[] = [];
let relay: CkbRelay;
beforeAll(async () => {
  await a.start();
  await b.start();
});
afterAll(async () => {
  await a.stop();
  await b.stop();
});
beforeEach(() => {
  for (const n of [a, b]) Object.assign(n, { asked: [], tip: 1000, mode: {} });
  at = 1_000_000;
  said = [];
  relay = new CkbRelay([a.url, b.url], (m) => said.push(m), () => at, 200);
});

const call = (method: string) => JSON.stringify({ jsonrpc: "2.0", id: 7, method, params: [] });
const ask = async (method: string) => {
  const r = await relay.handle(call(method));
  return { status: r.status, reply: r.status === 200 ? (JSON.parse(r.body) as { result?: string; error?: { code: number } }) : null };
};

describe("the relay in front of the public CKB nodes", () => {
  it("stays with one node while it answers", async () => {
    for (let i = 0; i < 3; i++) expect((await ask("get_cells")).reply?.result).toBe(`get_cells from ${a.url}`);
    expect(b.asked).toEqual([]);
  });

  it.each<[string, Mode]>([
    ["turns requests down", { status: 429 }],
    ["has a server error", { status: 502 }],
    ["does not answer in time", { hang: true }],
    ["answers with a web page", { body: "<html>busy</html>" }],
    ["answers something else in JSON", { body: '{"message":"busy"}' }],
  ])("asks the other one when the first %s, and stays there", async (_what, mode) => {
    a.mode = mode;
    expect((await ask("get_cells")).reply?.result).toBe(`get_cells from ${b.url}`);
    a.mode = {};
    expect((await ask("get_cells")).reply?.result).toBe(`get_cells from ${b.url}`);
    expect(a.asked).toHaveLength(1);
    expect(relay.status().using).toBeNull();
    await relay.look();
    expect(relay.status()).toMatchObject({ using: b.url, ok: true });
    expect(said.at(-1)).toContain(`changed from ${a.url} to ${b.url}`);
  });

  it("passes on a no from the chain without asking anybody else", async () => {
    a.mode = { reply: { error: { code: -301, message: "TransactionFailedToResolve" } } };
    expect((await ask("send_transaction")).reply?.error?.code).toBe(-301);
    expect(b.asked).toEqual([]);
  });

  it("says so when no node answers", async () => {
    a.mode = { status: 500 };
    b.mode = { hang: true };
    expect(await ask("get_cells")).toMatchObject({ status: 502 });
    await relay.look();
    expect(relay.status()).toMatchObject({ ok: false, using: null });
  });

  describe("a transaction", () => {
    it("goes to the other node when the first one took nothing", async () => {
      a.mode = { status: 429 };
      b.mode = { reply: { error: { code: -301, message: "TransactionFailedToResolve" } } };
      // Nobody else can have it, so the second node's no is the answer.
      expect((await ask("send_transaction")).reply?.error?.code).toBe(-301);
    });

    it("that may have been taken is good when the other node takes it, or has it already", async () => {
      a.mode = { hang: true };
      expect((await ask("send_transaction")).reply?.result).toBe(`send_transaction from ${b.url}`);
      relay = new CkbRelay([a.url, b.url], undefined, () => at, 200);
      b.mode = { reply: { error: { code: -1107, message: "PoolRejectedDuplicatedTransaction" } } };
      expect((await ask("send_transaction")).reply?.error?.code).toBe(-1107);
    });

    it("that may have been taken is never called refused", async () => {
      a.mode = { hang: true };
      b.mode = { reply: { error: { code: -301, message: "TransactionFailedToResolve: Dead" } } };
      expect(await ask("send_transaction")).toMatchObject({ status: 502 });
    });
  });

  it("leaves out a node that fell behind, and takes it back once it caught up and the other fails", async () => {
    a.tip = b.tip - MAX_BEHIND - 1;
    await relay.look();
    expect(relay.status()).toMatchObject({ using: b.url });
    expect((await ask("get_cells")).reply?.result).toBe(`get_cells from ${b.url}`);
    // Outdated is still better than nothing.
    b.mode = { status: 503 };
    expect((await ask("get_cells")).reply?.result).toBe(`get_cells from ${a.url}`);
    a.tip = b.tip;
    await relay.look();
    expect(relay.status()).toMatchObject({ using: a.url, ok: true });
  });

  it("asks a node that failed last until it had a rest", async () => {
    a.mode = { status: 500 };
    await ask("get_cells");
    b.mode = { status: 500 };
    a.mode = {};
    // Both failed just now; the one in use is asked first, then the one that is well again.
    expect((await ask("get_cells")).reply?.result).toBe(`get_cells from ${a.url}`);
    b.mode = {};
    at += 31_000;
    expect((await ask("get_cells")).reply?.result).toBe(`get_cells from ${a.url}`);
  });

  it("does not forward what is no request", async () => {
    expect((await relay.handle("hello")).status).toBe(400);
    expect(a.asked).toEqual([]);
  });
});
