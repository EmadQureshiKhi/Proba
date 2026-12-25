import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { OpsOverviewDto } from "@proba/shared";
import { opsRoutes } from "../src/http/routes/ops.js";
import { runReminders } from "../src/services/reminders.js";
import { checkSite, checksFor, recordSiteCheck, wsUrl, type SiteTargets } from "../src/services/site-check.js";
import { TIMES, Watch, watched } from "../src/services/watch.js";
import { createHarness, type Harness } from "./harness.js";
import { call } from "./fixtures.js";

let h: Harness;
beforeAll(async () => {
  h = await createHarness({ routes: [opsRoutes], push: { publicKey: "k", send: async (_to, m) => (sent.push(m.body), "delivered") } });
});
afterAll(async () => h.close());
let sent: string[] = [];
beforeEach(async () => {
  sent = [];
  await h.db.deleteFrom("ops_alert").execute();
});
const open = async () => (await h.db.selectFrom("ops_alert").select(["kind", "message"]).where("resolved_at", "is", null).orderBy("kind").execute()).map((a) => `${a.kind}: ${a.message}`);

describe("watching what Proba depends on", () => {
  it("tells an operator after three bad looks in a row, once, and closes it when all is well", async () => {
    let problem: string | null | undefined = "broken";
    const w = new Watch(h.ctx, [{ kind: "hub_down", look: async () => problem }]);
    for (let i = 1; i < TIMES; i++) await w.run();
    problem = null;
    await w.run();
    problem = "broken";
    for (let i = 1; i < TIMES; i++) await w.run();
    expect(await open()).toEqual([]);
    await w.run();
    expect(await open()).toEqual(["hub_down: broken"]);
    // Not known right now is neither good nor bad.
    problem = undefined;
    await w.run();
    problem = "broken worse";
    await w.run();
    expect(await open()).toEqual(["hub_down: broken worse"]);
    problem = null;
    await w.run();
    expect(await open()).toEqual([]);
    expect(await h.db.selectFrom("ops_alert").select("id").execute()).toHaveLength(1);
  });

  it("knows what is wrong in words", async () => {
    const funds = { channelsLeft: () => 0 };
    const pool = (n: number | Error) => ({ available: () => (typeof n === "number" ? Promise.resolve(n) : Promise.reject(n)) });
    const ctx = { ...h.ctx, hubFunds: funds, sponsor: pool(2), builderSponsor: pool(new Error("the CKB node is away")) } as never as typeof h.ctx;
    const say = async (kind: string, relay: string | null = null) => watched(ctx, [{ name: "the sample shop", ask: () => Promise.reject(new Error("refused")) }], relay).find((x) => x.kind === kind)?.look();
    expect(await say("hub_low")).toContain("no CKB left for new channels");
    expect(await say("pool_testers")).toBe("Only 2 top-ups left for new testers. Refill the pool.");
    expect(await say("pool_builders")).toBeUndefined();
    expect(await say("node_down")).toBe("Not answering: the Fiber node of the sample shop.");
    expect(await say("hub_down")).toBeNull();
    expect(await say("payouts_waiting")).toBeNull();
    expect(await say("chain_down")).toBeUndefined();
    expect(await say("chain_down", "http://127.0.0.1:1/")).toContain("does not run");
  });

  it("sends one message for each thing that is wrong, not only for the last one", async () => {
    const op = await h.login("operator");
    await h.db.insertInto("push_subscription").values({ account_id: op.accountId, endpoint: "https://fcm.googleapis.com/x", p256dh: "p", auth: "a" }).execute();
    await h.db.insertInto("ops_alert").values([{ kind: "hub_down", message: "The hub is away.", data: "{}" }, { kind: "site", message: "The page does not open.", data: "{}" }]).execute();
    await runReminders(h.ctx, new Date(Date.now() + 1000));
    expect(sent.sort()).toEqual(["The hub is away.", "The page does not open."]);
    await runReminders(h.ctx, new Date(Date.now() + 60_000));
    expect(sent).toHaveLength(2);
    expect((await call<OpsOverviewDto>(h, "GET", "/api/ops/overview", { user: op })).body).toMatchObject({ alertBrowsers: 1, siteCheck: null, chain: null });
  });
});

describe("the check of the public site", () => {
  let server: Server;
  let origin: string;
  let world: { page: string; headers: Record<string, string>; network: string; status: number; campaign: object };
  const HTML = '<div id="root"></div><script type="module" crossorigin src="/assets/index-1.js"></script>';
  beforeAll(async () => {
    server = createServer((req, res) => {
      const json = (v: unknown) => void res.writeHead(world.status, { "content-type": "application/json" }).end(JSON.stringify(v));
      if (req.url === "/") return void res.writeHead(200, world.headers).end(world.page);
      if (req.url === "/assets/index-1.js") return void res.writeHead(200, { "content-type": "text/javascript" }).end("1");
      if (req.url === "/api/hub") return json({ network: world.network, pubkey: "02" });
      if (req.url === "/api/market") return json({ open: 3 });
      if (req.url === "/api/c/judges") return json(world.campaign);
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise((r) => server.close(r)));
  beforeEach(() => {
    world = { page: HTML, headers: { "cross-origin-opener-policy": "same-origin", "cross-origin-embedder-policy": "require-corp" }, network: "testnet", status: 200, campaign: { status: "live", slotsLeft: 2, testerCap: 5, pause: null } };
  });
  afterEach(async () => {
    await h.db.deleteFrom("system_flag").execute();
  });
  const targets = (over: Partial<SiteTargets> = {}): SiteTargets => ({ network: "testnet", origins: [origin], pages: [], hubWs: "/ip4/127.0.0.1/tcp/1/ws", campaigns: ["judges"], ...over });
  const look = async (over: Partial<SiteTargets> = {}) => (await checkSite(targets(over), { tries: 1 })).filter((c) => c.name !== "Hub connection").map((c) => `${c.ok ? "ok" : "bad"} ${c.name.replace(new URL(origin).host, "site")}: ${c.detail}`);

  it("is content when everything answers as it should", async () => {
    expect(await look()).toEqual(["ok site: opens", "ok site API: answers, 3 on the list", "ok /c/judges: open, 2 of 5 places free"]);
  });

  it("finds a page without the headers a wallet needs, the wrong network, an API that is down and a full campaign", async () => {
    world.headers = {};
    world.network = "mainnet";
    world.campaign = { status: "live", slotsLeft: 0, testerCap: 5 };
    expect(await look()).toEqual(["bad site: the isolation headers are missing, so no wallet can start", "bad site API: the API answers for mainnet", "bad /c/judges: has no place left"]);
    // A page of ours without wallets may do without them.
    expect((await look({ origins: [], pages: [origin], campaigns: [] }))[0]).toBe("ok site: opens");
    world.status = 502;
    world.page = "<h1>Deployment not found</h1>";
    expect(await look({ campaigns: [] })).toEqual(["bad site: the page is not Proba's", "bad site API: answered 502"]);
  });

  it("tries again what failed before it says so", async () => {
    world.status = 503;
    setTimeout(() => (world.status = 200), 60);
    const got = await checkSite(targets(), { tries: 3, pauseMs: 150 });
    expect(got.filter((c) => !c.ok).map((c) => c.name)).toEqual(["Hub connection"]);
  });

  it("keeps the last result for the operators and opens one alert until all is well", async () => {
    const bad = [{ name: "proba.fyi", ok: false, detail: "answered 502" }, { name: "Hub connection", ok: true, detail: "takes connections" }];
    await recordSiteCheck(h.db, bad, new Date());
    await recordSiteCheck(h.db, bad, new Date());
    expect(await open()).toEqual(["site: proba.fyi: answered 502."]);
    const op = await h.login("operator");
    expect((await call<OpsOverviewDto>(h, "GET", "/api/ops/overview", { user: op })).body.siteCheck?.checks).toEqual(bad);
    await recordSiteCheck(h.db, bad.map((c) => ({ ...c, ok: true })), new Date());
    expect(await open()).toEqual([]);
  });

  it("asks where browsers go, and looks at each certificate once", () => {
    expect(wsUrl("/dns4/hub.example/tcp/443/wss/p2p/Qm")).toBe("wss://hub.example:443/");
    expect(wsUrl("/ip4/127.0.0.1/tcp/42021/ws")).toBe("ws://127.0.0.1:42021/");
    expect(checksFor({ network: "mainnet", origins: ["https://proba.fyi", "https://old.example"], pages: ["https://demo.proba.fyi"], hubWs: "/dns4/hub.example/tcp/443/wss", campaigns: [] }).map((c) => c.name)).toEqual([
      "proba.fyi",
      "old.example",
      "demo.proba.fyi",
      "proba.fyi API",
      "old.example API",
      "Hub connection",
      "proba.fyi certificate",
      "old.example certificate",
      "demo.proba.fyi certificate",
      "hub.example certificate",
    ]);
  });
});
