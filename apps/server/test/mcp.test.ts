import { createHash, randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ALL_ROUTES, call, liveCampaign, setup, type TestEnv } from "./fixtures.js";
import { mcpRoutes } from "../src/http/routes/mcp.js";
import { statsRoutes } from "../src/http/routes/stats.js";

let env: TestEnv;
beforeAll(async () => {
  env = await setup({ routes: [...ALL_ROUTES, statsRoutes, mcpRoutes] });
});
afterAll(async () => env.close());

let id = 0;
/** One JSON-RPC call, as an MCP client sends it over Streamable HTTP. */
async function rpc(method: string, params: Record<string, unknown> = {}) {
  const res = await call<{ result?: Record<string, unknown>; error?: { message: string } }>(env.h, "POST", "/api/mcp", {
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: { jsonrpc: "2.0", id: ++id, method, params },
  });
  expect(res.status).toBe(200);
  return res.body;
}
const text = (r: { result?: Record<string, unknown> }) => (r.result!.content as Array<{ text: string }>)[0]!.text;
const tool = (name: string, args: Record<string, unknown> = {}) => rpc("tools/call", { name, arguments: args });

describe("MCP endpoint", () => {
  it("introduces itself and lists read-only tools and the docs", async () => {
    const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    expect((init.result!.serverInfo as { name: string }).name).toBe("proba");
    expect(String(init.result!.instructions)).toContain("no step may reward a rating");
    const tools = (await rpc("tools/list")).result!.tools as Array<{ name: string; annotations?: { readOnlyHint?: boolean } }>;
    expect(tools.map((t) => t.name).sort()).toEqual(["find_campaigns", "get_campaign", "get_hub", "get_live_stats", "get_overview", "get_public_report", "get_step_rules", "verify_preimage"]);
    expect(tools.every((t) => t.annotations?.readOnlyHint)).toBe(true);
    const resources = (await rpc("resources/list")).result!.resources as Array<{ uri: string }>;
    expect(resources.map((r) => r.uri)).toContain("proba://docs/readme");
  });

  it("serves a public campaign and its report by slug, and nothing for an unknown one", async () => {
    const builder = await env.h.login("builder", "Acme Labs");
    const live = await liveCampaign(env.h, builder);
    expect(JSON.parse(text(await tool("get_campaign", { slug: live.slug }))).title).toBe(live.title);
    expect(JSON.parse(text(await tool("get_public_report", { slug: live.slug }))).campaign.slug).toBe(live.slug);
    const missing = await tool("get_campaign", { slug: "no-such-campaign" });
    expect(missing.result!.isError).toBe(true);
  });

  it("checks a receipt's preimage against its payment hash", async () => {
    const preimage = randomBytes(32);
    const hash = `0x${createHash("sha256").update(preimage).digest("hex")}`;
    expect(JSON.parse(text(await tool("verify_preimage", { paymentHash: hash, preimage: `0x${preimage.toString("hex")}` }))).matches).toBe(true);
    expect(JSON.parse(text(await tool("verify_preimage", { paymentHash: hash, preimage: `0x${randomBytes(32).toString("hex")}` }))).matches).toBe(false);
  });

  it("answers live stats and the step rules", async () => {
    expect(JSON.parse(text(await tool("get_live_stats")))).toHaveProperty("stepsApproved");
    expect(JSON.parse(text(await tool("get_step_rules"))).policy).toContain("rating");
  });
});
