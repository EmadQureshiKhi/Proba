/**
 * Operator routes: hub and outbox overview, operator-route appeals, and deleting a recording on request.
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { DecideAppealBody, type OpsAppealDto, type OpsOverviewDto } from "@proba/shared";
import type { Ctx } from "../../context.js";
import { deleteUpload, lookupEvidence } from "../../services/evidence.js";
import { decideOperatorAppeal } from "../../services/review.js";
import { waitingForOperator } from "../../services/moderation.js";
import { submissionDetails } from "../../services/submission-view.js";
import { appendLedger } from "../../services/ledger.js";
import { badRequest, notFound } from "../errors.js";
import { requireAccount } from "../session.js";
import { storageOverview } from "../../services/storage.js";
import { lastSiteCheck } from "../../services/site-check.js";
import { relayUrl, type RelayStatus } from "../../ckb/relay.js";
import { idParam } from "./params.js";

const countBy = (rows: Array<{ status: string; n: string | number | bigint }>) => Object.fromEntries(rows.map((r) => [r.status, Number(r.n)]));

/** Which public CKB node the relay in front of them uses. */
async function chainNode(ctx: Ctx): Promise<OpsOverviewDto["chain"]> {
  if (!ctx.env.PROBA_CKB_RELAY) return null;
  try {
    const s = (await (await fetch(relayUrl(), { signal: AbortSignal.timeout(3_000) })).json()) as RelayStatus;
    return { node: s.using ? new URL(s.using).host : null, ok: s.ok };
  } catch {
    return { node: null, ok: false };
  }
}

async function overview(ctx: Ctx): Promise<OpsOverviewDto> {
  const [outbox, tranches, alertRows, appeals, browsers, siteCheck, chain] = await Promise.all([
    ctx.db.selectFrom("payout").select(["status", (eb) => eb.fn.countAll<string>().as("n")]).groupBy("status").execute(),
    ctx.db.selectFrom("tranche").select(["status", (eb) => eb.fn.countAll<string>().as("n")]).groupBy("status").execute(),
    ctx.db.selectFrom("ops_alert").selectAll().where("resolved_at", "is", null).orderBy("created_at", "desc").limit(50).execute(),
    ctx.db.selectFrom("appeal").select((eb) => eb.fn.countAll<string>().as("n")).where("status", "=", "open").where("route", "=", "operator").executeTakeFirstOrThrow(),
    ctx.db.selectFrom("push_subscription as p").innerJoin("account as a", "a.id", "p.account_id").select((eb) => eb.fn.countAll<string>().as("n")).where("a.role", "=", "operator").executeTakeFirstOrThrow(),
    lastSiteCheck(ctx.db),
    chainNode(ctx),
  ]);
  const alerts = alertRows.map((a) => ({ id: a.id, kind: a.kind, message: a.message, createdAt: a.created_at.toISOString() }));
  let hub: OpsOverviewDto["hub"];
  try {
    const [info, channels, peers] = await Promise.all([ctx.hub.nodeInfo(), ctx.hub.listChannels(), ctx.hub.listPeers()]);
    const open = channels.filter((c) => c.stateName !== "Closed");
    hub = {
      pubkey: info.pubkey,
      peers: peers.length,
      channels: open.length,
      localShannons: open.reduce((s, c) => s + c.localBalance, 0n).toString(),
      remoteShannons: open.reduce((s, c) => s + c.remoteBalance, 0n).toString(),
    };
  } catch (err) {
    hub = { pubkey: ctx.hubIdentity.pubkey, peers: 0, channels: 0, localShannons: "0", remoteShannons: "0" };
    alerts.unshift({ id: "hub-unreachable", kind: "hub_unreachable", message: `Hub RPC failed: ${(err as Error).message}`, createdAt: new Date().toISOString() });
  }
  let sponsorPool: OpsOverviewDto["sponsorPool"] = null;
  if (ctx.sponsor) {
    try {
      sponsorPool = { available: await ctx.sponsor.available() };
    } catch {
      sponsorPool = null;
    }
  }
  const funds = ctx.hubFunds?.snapshot();
  const hubFunds = funds && funds.shannons !== null && funds.channelsLeft !== null ? { shannons: funds.shannons.toString(), channelsLeft: funds.channelsLeft } : null;
  const storage = await storageOverview(ctx).catch(() => null);
  return { hub, outbox: countBy(outbox), alerts, tranches: countBy(tranches), sponsorPool, hubFunds, storage, openAppeals: Number(appeals.n), openReports: (await waitingForOperator(ctx.db)).campaigns, alertBrowsers: Number(browsers.n), siteCheck, chain };
}

export function opsRoutes(app: FastifyInstance, ctx: Ctx): void {
  app.get("/api/ops/overview", async (req) => {
    await requireAccount(ctx, req, "operator");
    return overview(ctx);
  });

  /** Appeals, open operator-route ones by default. */
  /** Dealt with. What the server watches itself comes back when it is still wrong. */
  app.post("/api/ops/alerts/:id/resolve", async (req) => {
    await requireAccount(ctx, req, "operator");
    const id = idParam(req, "Alert not found");
    const alert = await ctx.db.selectFrom("ops_alert").select(["kind", "message"]).where("id", "=", id).executeTakeFirst();
    if (!alert) throw notFound("Alert not found");
    // The page shows the same finding once, however often it was written down.
    await ctx.db.updateTable("ops_alert").set({ resolved_at: new Date() }).where("kind", "=", alert.kind).where("message", "=", alert.message).where("resolved_at", "is", null).execute();
    return { ok: true };
  });

  app.get("/api/ops/appeals", async (req) => {
    await requireAccount(ctx, req, "operator");
    const q = z
      .object({ status: z.enum(["open", "upheld", "overturned", "expired_for_tester", "all"]).default("open"), route: z.enum(["operator", "reproduction", "all"]).default("operator") })
      .parse(req.query ?? {});
    let query = ctx.db
      .selectFrom("appeal")
      .innerJoin("submission", "submission.id", "appeal.submission_id")
      .innerJoin("campaign", "campaign.id", "submission.campaign_id")
      .selectAll("appeal")
      .select(["campaign.id as campaign_id", "campaign.title as campaign_title"])
      .orderBy("appeal.due_at")
      .limit(500);
    if (q.status !== "all") query = query.where("appeal.status", "=", q.status);
    if (q.route !== "all") query = query.where("appeal.route", "=", q.route);
    const rows = await query.execute();
    const details = new Map((await submissionDetails(ctx.db, rows.map((r) => r.submission_id))).map((s) => [s.id, s]));
    const appeals: OpsAppealDto[] = rows.map((r) => ({
      id: r.id,
      status: r.status,
      route: r.route,
      note: r.note,
      decisionNote: r.decision_note,
      dueAt: r.due_at.toISOString(),
      createdAt: r.created_at.toISOString(),
      resolvedAt: r.resolved_at?.toISOString() ?? null,
      campaignId: r.campaign_id,
      campaignTitle: r.campaign_title,
      submission: details.get(r.submission_id)!,
    }));
    return { appeals };
  });

  app.post("/api/ops/appeals/:id/decide", async (req) => {
    await requireAccount(ctx, req, "operator");
    const id = idParam(req, "Appeal not found");
    const body = DecideAppealBody.parse(req.body);
    const d = await decideOperatorAppeal(ctx, id, body.decision, new Date(), body.note || undefined);
    const [dto] = await submissionDetails(ctx.db, [d.submission.id]);
    return dto;
  });

  /** Find a recording by the evidence hash a tester quotes (from their submission or receipt). */
  app.get("/api/ops/evidence", async (req) => {
    await requireAccount(ctx, req, "operator");
    const q = z.object({ sha256: z.string().trim().toLowerCase().regex(/^(0x)?[0-9a-f]{64}$/) }).safeParse(req.query ?? {});
    if (!q.success) throw badRequest("invalid_hash", "An evidence hash is 64 hexadecimal characters.");
    const sha256 = q.data.sha256.replace(/^0x/, "");
    const recordings = await lookupEvidence(ctx.db, sha256);
    if (recordings.length === 0) {
      const step = await ctx.db.selectFrom("submission").select("id").where("evidence_sha256", "=", sha256).executeTakeFirst();
      if (step) throw notFound("This hash belongs to a step without a recording (a payment or a daily open). There is nothing to delete.");
      throw notFound("No recording has this evidence hash.");
    }
    return { recordings };
  });

  /** Delete one recording on request (personal data); its hash stays on the report and ledger. */
  app.delete("/api/ops/evidence/:id", async (req) => {
    const operator = await requireAccount(ctx, req, "operator");
    const id = idParam(req, "Recording not found");
    const exists = await ctx.db.selectFrom("evidence_upload").select(["id", "sha256"]).where("id", "=", id).executeTakeFirst();
    if (!exists) throw notFound("Recording not found");
    const deleted = await deleteUpload(ctx, id, "request", new Date(), "operator");
    if (deleted) {
      await ctx.db.transaction().execute((tx) => appendLedger(tx, { campaignId: null, type: "evidence.deleted_on_request", refId: id, data: { operator: operator.id } }));
    }
    const recording = (await lookupEvidence(ctx.db, exists.sha256)).find((r) => r.uploadId === id)!;
    return { deleted, recording };
  });
}
