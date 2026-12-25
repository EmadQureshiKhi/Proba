/**
 * A read-only Model Context Protocol endpoint at /api/mcp (Streamable HTTP, stateless), so an AI agent can explore
 * Proba with live data: what it is, the step rules, the hub, live counters, any public campaign and its report,
 * and a check that a receipt's preimage really hashes to its payment hash. It never changes anything and never
 * returns a tester's name, address or recording.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { MARKET_SORTS, MarketQuery, PROOF_TYPES, STEP_RULES, TAG_GROUP_IDS, TEMPLATES, type TagGroup } from "@proba/shared";
import { z } from "zod";
import { REPO_ROOT } from "../../config/paths.js";
import type { Ctx } from "../../context.js";
import { findCampaign, isPublic, publicCampaignDto } from "../../services/campaigns.js";
import { market } from "../../services/market.js";
import { buildReport } from "../../services/reports.js";
import { computeStats } from "./stats.js";
import { hubInfo } from "./hub.js";

/** The documents an agent can read, as MCP resources (paths relative to the repository root). */
const DOCS: Array<[name: string, file: string, title: string]> = [
  ["llms", "llms.txt", "Proba in one page for language models"],
  ["readme", "README.md", "README: what Proba is, how to try it, how it is built"],
  ["architecture", "docs/architecture.md", "Architecture: money flow and exactly-once rules"],
  ["builders", "docs/builders.md", "Building a campaign: own steps, proofs, the one-time code, apps with their own node"],
  ["security", "docs/security.md", "Security: who controls each payment, keys and recovery"],
  ["how-it-runs", "docs/how-it-runs.md", "What is live and what runs in demo mode"],
  ["testing-record", "docs/testing-record.md", "Testing record with on-chain transaction links"],
  ["judges-guide", "docs/judges-guide.md", "Judges' guide: where to see each criterion"],
];

const OVERVIEW = `Proba pays real testers per verified step over Fiber Network (Nervos CKB), in about a second, and builders pay only for steps that pass.
- A builder picks a template (Validation pack, Bug bash, Play 12-tester pass) or writes their own steps, sets a price per step and locks the budget as Fiber hold invoices paid from their own browser wallet; the money stays a pending payment in the builder's own channel.
- A tester joins with a passkey; a Fiber node starts in their browser with keys derived from the passkey and opens a channel to Proba's hub.
- Each step needs evidence (a screen recording, the preimage of a payment made in the app, a daily device check, or a reproducible bug). The builder approves or rejects with a fixed reason; most steps are approved automatically when their review window ends.
- An approved step is paid by Proba's hub to an invoice the tester's own node issued, whose description carries the evidence hash; the receipt shows the payment hash and the preimage that proves it.
- At close, unused tranches are cancelled and the unused part of a settled tranche is refunded to the builder.
- Policy enforced in code: no step may reward a rating, a review, a follow or a public install.
- A builder can put a campaign on the public list of open campaigns, with up to 5 tags, or share it by link only, and can ask new testers for a number of approved steps (minApproved).
- Campaigns marked practice are Proba's own, always open on testnet, so a new tester can learn the steps and be paid testnet CKB.
Use find_campaigns for campaigns that take testers now, get_live_stats for live numbers, get_campaign and get_public_report for any public campaign by its slug, get_step_rules for the rules, and verify_preimage to check a receipt yourself.`;

const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });
const notFound = (what: string) => ({ isError: true, content: [{ type: "text" as const, text: `${what} not found, or not public.` }] });

function buildServer(ctx: Ctx): McpServer {
  const server = new McpServer({ name: "proba", version: "0.1.1" }, { instructions: OVERVIEW });
  const readOnly = { readOnlyHint: true, openWorldHint: false };

  server.registerTool("get_overview", { title: "What Proba is and how a payment flows", description: "A short description of Proba, its money flow and which tool to use next.", annotations: readOnly }, async () => ({
    content: [{ type: "text", text: `${OVERVIEW}\n\nThis server serves ${ctx.env.PROBA_NETWORK}. Site: ${ctx.env.PUBLIC_ORIGIN}` }],
  }));

  server.registerTool("get_live_stats", { title: "Live counters", description: "Testers paid, steps approved, median Fiber payout time, countries, budget totals and the latest paid steps with their public report slugs.", annotations: readOnly }, async () =>
    json(await computeStats(ctx)),
  );

  server.registerTool("get_hub", { title: "Proba's Fiber hub", description: "The hub's node public key, WebSocket address, network, rules and whether it can fund new channels.", annotations: readOnly }, async () =>
    json(await hubInfo(ctx)),
  );

  server.registerTool("get_step_rules", { title: "Step rules and templates", description: "Every step kind with its evidence, reviewer, appeal rule and automatic-approval window, and the campaign templates.", annotations: readOnly }, async () =>
    json({ steps: STEP_RULES, templates: TEMPLATES, policy: "No step may reward a rating, a review, a public install, a follow, a like or a repost, or ask a tester for a password, a seed phrase, a private key, a card number or an identity document." }),
  );

  server.registerTool(
    "find_campaigns",
    {
      title: "Open campaigns on the public list",
      description: "Campaigns that take testers right now: what each pays, its steps, the proof it asks for, places left and tags, with the categories and tags in use. Campaigns their builder shares by link only are not here.",
      inputSchema: {
        q: z.string().max(60).optional().describe("Words in the title, the app's address, a step or a tag"),
        group: z.enum(TAG_GROUP_IDS as [TagGroup, ...TagGroup[]]).optional().describe("Category"),
        tag: z.string().max(200).optional().describe("One or more tags, comma-separated"),
        proof: z.enum(PROOF_TYPES).optional().describe("What testers hand in"),
        device: z.enum(["phone", "desktop"]).optional().describe("Can be done on this device from start to end"),
        min: z.number().min(0).max(10_000).optional().describe("Pays at least this many dollars per tester"),
        sort: z.enum(MARKET_SORTS).optional(),
        offset: z.number().int().min(0).max(10_000).optional(),
      },
      annotations: readOnly,
    },
    async (filters) => json(await market(ctx, MarketQuery.parse(filters), null, new Date())),
  );

  server.registerTool(
    "get_campaign",
    { title: "A public campaign", description: "A published campaign's card: its steps, what each pays, places left and its rules.", inputSchema: { slug: z.string().min(1).max(120) }, annotations: readOnly },
    async ({ slug }) => {
      const c = await findCampaign(ctx.db, slug);
      if (!c || !isPublic(c)) return notFound("Campaign");
      return json(await publicCampaignDto(ctx.db, c, null));
    },
  );

  server.registerTool(
    "get_public_report",
    { title: "A campaign's public report", description: "Every submission with its status and rejection reason, payment hashes and preimages, and the campaign's metrics.", inputSchema: { slug: z.string().min(1).max(120) }, annotations: readOnly },
    async ({ slug }) => {
      const c = await findCampaign(ctx.db, slug);
      if (!c || !isPublic(c)) return notFound("Campaign");
      return json(await buildReport(ctx.db, c, new Date()));
    },
  );

  server.registerTool(
    "verify_preimage",
    {
      title: "Check a payment receipt",
      description: "Whether SHA-256 of the preimage equals the payment hash, which proves the Fiber payment completed. Proba's invoices all use SHA-256.",
      inputSchema: { paymentHash: z.string().regex(/^(0x)?[0-9a-fA-F]{64}$/), preimage: z.string().regex(/^(0x)?[0-9a-fA-F]{64}$/) },
      annotations: readOnly,
    },
    async ({ paymentHash, preimage }) => {
      const hex = (s: string) => s.replace(/^0x/, "").toLowerCase();
      const computed = createHash("sha256").update(Buffer.from(hex(preimage), "hex")).digest("hex");
      return json({ matches: computed === hex(paymentHash), sha256OfPreimage: `0x${computed}` });
    },
  );

  for (const [name, file, title] of DOCS) {
    server.registerResource(name, `proba://docs/${name}`, { title, mimeType: "text/markdown" }, async (uri) => ({
      contents: [{ uri: uri.href, mimeType: "text/markdown", text: await readFile(path.join(REPO_ROOT, file), "utf8").catch(() => `${file} is not available on this server.`) }],
    }));
  }
  return server;
}

export function mcpRoutes(app: FastifyInstance, ctx: Ctx): void {
  const limited = { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } };
  app.post("/api/mcp", limited, async (req, reply) => {
    // Stateless: a fresh server and transport per request, so no session state lives between calls.
    const server = buildServer(ctx);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    reply.hijack();
    reply.raw.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req.raw, reply.raw, req.body);
  });
  // Streamable HTTP clients may open a GET stream or send DELETE; a stateless server offers neither.
  const notAllowed = async (_req: unknown, reply: { status: (n: number) => { send: (b: unknown) => unknown } }) =>
    reply.status(405).send({ jsonrpc: "2.0", error: { code: -32000, message: "Use POST: this MCP server is stateless." }, id: null });
  app.get("/api/mcp", notAllowed);
  app.delete("/api/mcp", notAllowed);
}
