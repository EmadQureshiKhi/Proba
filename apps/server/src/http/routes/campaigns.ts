/**
 * Builder routes: campaign drafts, publish, close, the review queue and review decisions.
 * Access: role builder (or operator) and, per campaign, the owner (or an operator).
 */
import type { FastifyInstance } from "fastify";
import { ApproveManyBody, BlockTesterBody, CreateCampaignBody, MarkBody, PauseCampaignBody, PlayAddedBody, PublishCampaignBody, RejectBody, ResolveProblemsBody, type AppNodeDto, type ApproveManyDto, type RejectReason } from "@proba/shared";
import type { Ctx } from "../../context.js";
import type { Account, Campaign, DecidedBy } from "../../db/types.js";
import {
  builderCampaignDto,
  closeCampaign,
  createCampaign,
  ownedCampaign,
  publishCampaign,
  updateCampaign,
} from "../../services/campaigns.js";
import { addMark, campaignFindings, campaignMarks, removeMark } from "../../services/findings.js";
import { markAdded, playRun, playRunDto } from "../../services/play.js";
import { approveSubmission, rejectSubmission } from "../../services/review.js";
import { assertWords, campaignProblems, pauseCampaign, resolveProblems, resumeCampaign } from "../../services/running.js";
import { submissionDetails } from "../../services/submission-view.js";
import { blockTester, campaignTesters, unblockTester } from "../../services/testers.js";
import { isSampleMerchant } from "../../services/sample-merchant.js";
import { ApiError, badRequest, forbidden, notFound } from "../errors.js";
import { requireAccount } from "../session.js";
import { idParam, stringParam } from "./params.js";

/** The submission and its campaign, if `account` owns the campaign or is an operator. */
async function ownedSubmission(ctx: Ctx, account: Account, submissionId: string) {
  const s = await ctx.db.selectFrom("submission").select(["id", "campaign_id"]).where("id", "=", submissionId).executeTakeFirst();
  if (!s) throw notFound("Submission not found");
  const c = await ctx.db.selectFrom("campaign").select(["builder_id"]).where("id", "=", s.campaign_id).executeTakeFirstOrThrow();
  if (c.builder_id !== account.id && account.role !== "operator") throw forbidden("This is not your campaign.");
  const by: DecidedBy = c.builder_id === account.id ? "builder" : "operator";
  return { submissionId: s.id, by };
}

const NODE_KEY_RE = /^(0x)?(02|03)[0-9a-f]{64}$/;
const NODE_CACHE_MS = 60_000;

/** What a payment step can do with an app's node. Reading the graph is slow, so each answer is kept for a minute. */
async function appNode(ctx: Ctx, key: string): Promise<AppNodeDto> {
  const pubkey = key.replace(/^0x/, "").toLowerCase();
  const sampleMerchant = isSampleMerchant(pubkey);
  const [graph, channels] = await Promise.all([ctx.hub.graphNode(pubkey).catch(() => null), ctx.hub.listChannels({ pubkey }).catch(() => [])]);
  return {
    pubkey,
    sampleMerchant,
    announced: graph?.announced ?? null,
    name: graph?.name ?? null,
    publicChannels: graph?.publicChannels ?? 0,
    hubChannel: channels.some((c) => c.stateName === "ChannelReady"),
  };
}

export function campaignRoutes(app: FastifyInstance, ctx: Ctx): void {
  const nodes = new Map<string, { at: number; dto: Promise<AppNodeDto> }>();
  app.get("/api/app-nodes/:pubkey", async (req) => {
    await requireAccount(ctx, req, "builder");
    const key = stringParam(req, "pubkey", "Node not found").toLowerCase();
    if (!NODE_KEY_RE.test(key)) throw badRequest("bad_node_key", "A node public key is 66 hex characters starting with 02 or 03.");
    const hit = nodes.get(key);
    if (hit && Date.now() - hit.at < NODE_CACHE_MS) return hit.dto;
    if (nodes.size > 500) nodes.clear();
    const dto = appNode(ctx, key);
    nodes.set(key, { at: Date.now(), dto });
    return dto;
  });

  app.post("/api/campaigns", async (req, reply) => {
    const account = await requireAccount(ctx, req, "builder");
    const body = CreateCampaignBody.parse(req.body);
    const c = await createCampaign(ctx, account.id, body);
    ctx.bus.publish({ type: "campaign.joined", campaignId: c.id, accountId: account.id, as: "builder" });
    reply.status(201);
    return builderCampaignDto(ctx.db, c);
  });

  app.get("/api/campaigns", async (req) => {
    const account = await requireAccount(ctx, req, "builder");
    const rows = await ctx.db.selectFrom("campaign").selectAll().where("builder_id", "=", account.id).where("deleted_at", "is", null).orderBy("created_at", "desc").limit(200).execute();
    return { campaigns: await Promise.all(rows.map((c) => builderCampaignDto(ctx.db, c))) };
  });

  app.get("/api/campaigns/:id", async (req) => {
    const account = await requireAccount(ctx, req, "builder");
    const c = await ownedCampaign(ctx.db, account, idParam(req, "Campaign not found"));
    return builderCampaignDto(ctx.db, c);
  });

  app.patch("/api/campaigns/:id", async (req) => {
    const account = await requireAccount(ctx, req, "builder");
    const c = await ownedCampaign(ctx.db, account, idParam(req, "Campaign not found"));
    const updated = await updateCampaign(ctx, c.id, req.body);
    ctx.bus.publish({ type: "campaign.updated", campaignId: c.id });
    return builderCampaignDto(ctx.db, updated);
  });

  app.post("/api/campaigns/:id/publish", async (req) => {
    const account = await requireAccount(ctx, req, "builder");
    const c = await ownedCampaign(ctx.db, account, idParam(req, "Campaign not found"));
    PublishCampaignBody.parse(req.body ?? {});
    const { campaign } = await publishCampaign(ctx, c.id, new Date());
    return builderCampaignDto(ctx.db, campaign);
  });

  app.post("/api/campaigns/:id/close", async (req) => {
    const account = await requireAccount(ctx, req, "builder");
    const c = await ownedCampaign(ctx.db, account, idParam(req, "Campaign not found"));
    const closed = await closeCampaign(ctx, c.id, new Date(), c.builder_id === account.id ? "builder" : "operator");
    return builderCampaignDto(ctx.db, closed);
  });

  /** Stop new testers and steps for a while; running steps keep their time. Again: only the words change. */
  app.post("/api/campaigns/:id/pause", async (req) => {
    const account = await requireAccount(ctx, req, "builder");
    const c = await ownedCampaign(ctx.db, account, idParam(req, "Campaign not found"));
    const { note } = PauseCampaignBody.parse(req.body ?? {});
    return builderCampaignDto(ctx.db, await pauseCampaign(ctx, c.id, note || null, new Date()));
  });

  app.post("/api/campaigns/:id/resume", async (req) => {
    const account = await requireAccount(ctx, req, "builder");
    const c = await ownedCampaign(ctx.db, account, idParam(req, "Campaign not found"));
    return builderCampaignDto(ctx.db, await resumeCampaign(ctx, c.id, new Date()));
  });

  /** What testers said about the app. */
  app.get("/api/campaigns/:id/problems", async (req) => {
    const account = await requireAccount(ctx, req, "builder");
    const c = await ownedCampaign(ctx.db, account, idParam(req, "Campaign not found"));
    return { problems: await campaignProblems(ctx.db, c.id) };
  });

  app.post("/api/campaigns/:id/problems/resolve", async (req) => {
    const account = await requireAccount(ctx, req, "builder");
    const c = await ownedCampaign(ctx.db, account, idParam(req, "Campaign not found"));
    const { note } = ResolveProblemsBody.parse(req.body ?? {});
    return { resolved: await resolveProblems(ctx, c.id, note || null, new Date()) };
  });

  /** Everybody who joined, with their record and what looks odd. */
  app.get("/api/campaigns/:id/testers", async (req) => {
    const account = await requireAccount(ctx, req, "builder");
    const c = await ownedCampaign(ctx.db, account, idParam(req, "Campaign not found"));
    return { testers: await campaignTesters(ctx.db, c, new Date()) };
  });

  /** No new steps for this tester, in any campaign of this builder. What they handed in is still decided and paid. */
  app.post("/api/campaigns/:id/testers/:testerId/block", async (req, reply) => {
    const account = await requireAccount(ctx, req, "builder");
    const c = await ownedCampaign(ctx.db, account, idParam(req, "Campaign not found"));
    const { note } = BlockTesterBody.parse(req.body ?? {});
    await blockTester(ctx, c, idParam(req, "Tester not found", "testerId"), note || null, new Date());
    return reply.status(204).send();
  });

  app.delete("/api/campaigns/:id/testers/:testerId/block", async (req, reply) => {
    const account = await requireAccount(ctx, req, "builder");
    const c = await ownedCampaign(ctx.db, account, idParam(req, "Campaign not found"));
    await unblockTester(ctx, c, idParam(req, "Tester not found", "testerId"));
    return reply.status(204).send();
  });

  /** A Google Play run: who is where, and the accounts for the test's list, which only the campaign's builder gets. */
  const playDto = (account: Account, c: Campaign, now = new Date()) => playRunDto(ctx, c, c.builder_id === account.id, now);
  app.get("/api/campaigns/:id/play", async (req) => {
    const account = await requireAccount(ctx, req, "builder");
    const c = await ownedCampaign(ctx.db, account, idParam(req, "Campaign not found"));
    if (!playRun(c)) throw notFound("This is not a Google Play run.");
    return playDto(account, c);
  });

  app.post("/api/campaigns/:id/play/added", async (req) => {
    const account = await requireAccount(ctx, req, "builder");
    const c = await ownedCampaign(ctx.db, account, idParam(req, "Campaign not found"));
    if (!playRun(c)) throw notFound("This is not a Google Play run.");
    if (c.builder_id !== account.id) throw forbidden("Only the campaign's builder can say who is on the test's list.");
    const { testers, added } = PlayAddedBody.parse(req.body);
    const now = new Date();
    await markAdded(ctx, c.id, testers, added, now);
    return playDto(account, c, now);
  });

  /** Approve what the builder has looked at in one go. What was decided in the meantime stays as it is. */
  app.post("/api/campaigns/:id/approve", async (req) => {
    const account = await requireAccount(ctx, req, "builder");
    const c = await ownedCampaign(ctx.db, account, idParam(req, "Campaign not found"));
    const { submissionIds } = ApproveManyBody.parse(req.body);
    const mine = await ctx.db.selectFrom("submission").select(["id", "status"]).where("campaign_id", "=", c.id).where("id", "in", submissionIds).execute();
    const out: ApproveManyDto = { approved: 0, skipped: submissionIds.length - mine.length };
    for (const s of mine) {
      try {
        const done = s.status === "pending_review" && (await approveSubmission(ctx, s.id, c.builder_id === account.id ? "builder" : "operator", new Date(), { onlyIf: (now) => now.status === "pending_review" })).changed;
        if (done) out.approved++;
        else out.skipped++;
      } catch (err) {
        if (!(err instanceof ApiError)) throw err;
        out.skipped++;
      }
    }
    return out;
  });

  /** Submissions waiting for the builder (pending_review) or under appeal, oldest first. */
  app.get("/api/campaigns/:id/review-queue", async (req) => {
    const account = await requireAccount(ctx, req, "builder");
    const c = await ownedCampaign(ctx.db, account, idParam(req, "Campaign not found"));
    // Open work oldest first, then decided work newest first (the queue's Decided tab).
    const [open, decided] = await Promise.all([
      ctx.db.selectFrom("submission").select("id").where("campaign_id", "=", c.id).where("status", "in", ["pending_review", "appealed"]).orderBy("created_at").limit(500).execute(),
      ctx.db.selectFrom("submission").select("id").where("campaign_id", "=", c.id).where("status", "in", ["approved", "rejected"]).orderBy("decided_at", "desc").orderBy("id").limit(500).execute(),
    ]);
    const ids = [...open, ...decided].map((r) => r.id);
    const details = new Map((await submissionDetails(ctx.db, ids)).map((s) => [s.id, s]));
    return { submissions: ids.map((id) => details.get(id)!) };
  });

  /** Bugs, answers, notes and marked moments. */
  app.get("/api/campaigns/:id/findings", async (req) => {
    const account = await requireAccount(ctx, req, "builder");
    return campaignFindings(ctx.db, await ownedCampaign(ctx.db, account, idParam(req, "Campaign not found")));
  });

  /** Moments marked in this campaign's recordings. */
  app.get("/api/campaigns/:id/marks", async (req) => {
    const account = await requireAccount(ctx, req, "builder");
    const c = await ownedCampaign(ctx.db, account, idParam(req, "Campaign not found"));
    return { marks: await campaignMarks(ctx.db, c.id) };
  });

  app.post("/api/submissions/:id/marks", async (req, reply) => {
    const account = await requireAccount(ctx, req, "builder");
    const { submissionId } = await ownedSubmission(ctx, account, idParam(req, "Submission not found"));
    return reply.status(201).send(await addMark(ctx.db, submissionId, MarkBody.parse(req.body)));
  });

  app.delete("/api/submissions/:id/marks/:markId", async (req, reply) => {
    const account = await requireAccount(ctx, req, "builder");
    const { submissionId } = await ownedSubmission(ctx, account, idParam(req, "Submission not found"));
    await removeMark(ctx.db, submissionId, idParam(req, "This moment is not marked any more", "markId"));
    return reply.status(204).send();
  });

  app.post("/api/submissions/:id/approve", async (req) => {
    const account = await requireAccount(ctx, req, "builder");
    const { submissionId, by } = await ownedSubmission(ctx, account, idParam(req, "Submission not found"));
    await approveSubmission(ctx, submissionId, by, new Date());
    const [dto] = await submissionDetails(ctx.db, [submissionId]);
    return dto;
  });

  app.post("/api/submissions/:id/reject", async (req) => {
    const account = await requireAccount(ctx, req, "builder");
    const { submissionId, by } = await ownedSubmission(ctx, account, idParam(req, "Submission not found"));
    const body = RejectBody.parse(req.body);
    const note = body.note?.trim() || null;
    assertWords(note);
    await rejectSubmission(ctx, submissionId, body.reason as RejectReason, note, by, new Date());
    const [dto] = await submissionDetails(ctx.db, [submissionId]);
    return dto;
  });
}
