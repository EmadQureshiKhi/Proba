/**
 * "Your app confirms it": the app's server sends a signed message with a tester's one-time code and the name of what they
 * did. A message can arrive twice, late, before the tester started the step, or with the code of another step of the same
 * campaign, and none of these may pay twice or lose the tester's work.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { ZodError } from "zod";
import {
  APP_CALLS_KEPT,
  APP_TEST_CODE,
  AppConfirmBody,
  CONFIRM_TOLERANCE_S,
  appFinishes,
  campaignEvents,
  confirmProof,
  type AppConfirmDto,
  type AppConfirmStatus,
  type AppLinkDto,
} from "@proba/shared";
import type { Ctx } from "../context.js";
import { sql, type Db, type Tx } from "../db/index.js";
import type { AppCall, Campaign, Claim, StepDef } from "../db/types.js";
import { ApiError, badRequest, conflict } from "../http/errors.js";
import { campaignSteps, findCampaign, isUuid } from "./campaigns.js";
import { todayKey } from "./claims.js";
import { claimConfirmation } from "./confirmations.js";
import { appendLedger } from "./ledger.js";
import { pausesOf } from "./pause.js";
import { isDaily } from "./proofs.js";
import { testerRef } from "./pseudonym.js";
import { submitConfirmed } from "./submissions.js";

// ---------- The key ----------

export const confirmUrl = (ctx: Ctx, campaignId: string): string => `${ctx.env.PUBLIC_ORIGIN.replace(/\/$/, "")}/api/app/confirm/${campaignId}`;

/** The campaign's signing key, made on first use. A new one replaces the old at once, and drafts have to test again. */
export async function appKey(ctx: Ctx, campaignId: string, replace: boolean, now: Date): Promise<string> {
  const { key, made } = await ctx.db.transaction().execute(async (tx) => {
    const c = await tx.selectFrom("campaign").select(["status", "app_key_sealed"]).where("id", "=", campaignId).forNoKeyUpdate().executeTakeFirstOrThrow();
    if (c.app_key_sealed && !replace) return { key: ctx.box.open(c.app_key_sealed).toString("utf8"), made: false };
    const fresh = `proba_${ctx.env.PROBA_NETWORK}_${randomBytes(32).toString("hex")}`;
    const published = c.status !== "draft" && c.status !== "funding";
    await tx
      .updateTable("campaign")
      .set({ app_key_sealed: ctx.box.seal(Buffer.from(fresh, "utf8")), app_key_made_at: now, ...(published ? {} : { app_tests: "{}" }) })
      .where("id", "=", campaignId)
      .execute();
    return { key: fresh, made: true };
  });
  if (made) ctx.bus.publish({ type: "campaign.updated", campaignId });
  return key;
}

export async function appLink(ctx: Ctx, c: Campaign): Promise<AppLinkDto> {
  const events = campaignEvents(await campaignSteps(ctx.db, c.id));
  return {
    url: confirmUrl(ctx, c.id),
    keyMadeAt: c.app_key_made_at?.toISOString() ?? null,
    events: events.map((e) => ({ event: e.event, stepTitle: e.title, testedAt: c.app_tests[e.event] ?? null })),
    calls: c.app_calls,
  };
}

// ---------- The signature ----------

const refused = (code: string, message: string, details?: unknown) => new ApiError(401, code, message, details);

/** The signed time, or the reason this message is not from the app. `body` is exactly what was sent, byte for byte. */
export function checkSignature(header: string | undefined, body: Buffer, key: string, now: Date): { signedAt: Date; signature: string } {
  if (!header) throw refused("signature_missing", "The proba-signature header is missing.");
  const parts = new Map(
    header.split(",").map((p): [string, string] => {
      const [k, ...v] = p.trim().split("=");
      return [k!, v.join("=")];
    }),
  );
  const t = parts.get("t") ?? "";
  const v1 = (parts.get("v1") ?? "").toLowerCase();
  if (!/^\d{9,11}$/.test(t) || !/^[0-9a-f]{64}$/.test(v1)) {
    throw refused("signature_unreadable", "The proba-signature header has to look like t=1766400000,v1=<64 hex characters>, with the time in seconds.");
  }
  // The signature first: the time of a message somebody else wrote says nothing.
  const right = createHmac("sha256", key).update(`${t}.`).update(body).digest();
  if (!timingSafeEqual(right, Buffer.from(v1, "hex"))) {
    throw refused("signature_wrong", "The signature does not match. Sign the time, a dot and the exact body you send, with this campaign's current key.");
  }
  const offS = Math.round(now.getTime() / 1000 - Number(t));
  if (Math.abs(offS) > CONFIRM_TOLERANCE_S) {
    throw refused("signature_old", `This was signed ${Math.abs(offS)} seconds ${offS > 0 ? "ago" : "in the future"}. Sign each message when you send it, and check your server's clock.`, { serverTime: Math.floor(now.getTime() / 1000) });
  }
  return { signedAt: new Date(Number(t) * 1000), signature: v1 };
}

// ---------- A confirmation ----------

/** Anyone can send an unsigned message: one kind of refusal is written down at most this often per campaign. */
const UNSIGNED_EVERY_MS = 2000;
const lastUnsigned = new Map<string, number>();

function tooSoon(campaignId: string, result: string): boolean {
  const key = `${campaignId} ${result}`;
  const now = Date.now();
  if (now - (lastUnsigned.get(key) ?? 0) < UNSIGNED_EVERY_MS) return true;
  if (lastUnsigned.size > 1000) lastUnsigned.clear();
  lastUnsigned.set(key, now);
  return false;
}

/** Keep the call for the builder's page. Unsigned ones keep one row per kind, so they cannot push the app's calls out. */
async function noteCall(db: Db, campaignId: string, call: AppCall, signed: boolean): Promise<void> {
  await sql`
    UPDATE campaign SET app_calls = (
      SELECT jsonb_agg(x ORDER BY i) FROM (
        SELECT x, row_number() OVER (ORDER BY i) AS i
        FROM jsonb_array_elements(jsonb_build_array(${JSON.stringify(call)}::jsonb) || app_calls) WITH ORDINALITY AS t(x, i)
        WHERE ${signed}::boolean OR i = 1 OR x->>'result' <> ${call.result}
      ) kept WHERE i <= ${APP_CALLS_KEPT}
    ) WHERE id = ${campaignId}`.execute(db);
}

const MESSAGES: Record<AppConfirmStatus, string> = {
  confirmed: "Counted.",
  already_confirmed: "Already counted, so nothing changed.",
  early: "Kept. The tester has not started this step yet, and it counts the moment they do.",
  late: "Kept. The tester's time had run out, and it counts when they start the step again.",
  test_received: "The test arrived and its signature is right.",
};

function parseBody(raw: Buffer): AppConfirmBody {
  let json: unknown;
  try {
    json = JSON.parse(raw.toString("utf8"));
  } catch {
    throw badRequest("bad_body", 'The body has to be JSON, for example {"code":"K7MPQ4","event":"level_3"}.');
  }
  try {
    return AppConfirmBody.parse(json);
  } catch (err) {
    if (err instanceof ZodError) throw badRequest("bad_body", `${err.issues[0]!.path.join(".") || "body"}: ${err.issues[0]!.message}`);
    throw err;
  }
}

export async function receiveConfirmation(ctx: Ctx, campaignId: string, header: string | undefined, raw: Buffer, now: Date): Promise<AppConfirmDto> {
  const c = isUuid(campaignId) ? await findCampaign(ctx.db, campaignId) : null;
  if (!c?.app_key_sealed) throw new ApiError(404, "unknown_campaign", "No campaign takes confirmations at this address. Copy the address from Proba again.");
  let signed = false;
  let body: AppConfirmBody | null = null;
  const note = (ok: boolean, result: string, message: string) =>
    noteCall(ctx.db, c.id, { at: now.toISOString(), ok, result, message, code: signed ? (body?.code ?? null) : null, event: signed ? (body?.event ?? null) : null }, signed);
  try {
    const sig = checkSignature(header, raw, ctx.box.open(c.app_key_sealed).toString("utf8"), now);
    signed = true;
    body = parseBody(raw);
    const status = await take(ctx, c, body, sig, now);
    await note(true, status, MESSAGES[status]);
    // A builder watching the page sees each call arrive.
    ctx.bus.publish({ type: "campaign.app_called", campaignId: c.id });
    return { status, message: MESSAGES[status] };
  } catch (err) {
    if (err instanceof ApiError && (signed || !tooSoon(c.id, err.code))) {
      await note(false, err.code, err.message);
      ctx.bus.publish({ type: "campaign.app_called", campaignId: c.id });
    }
    throw err;
  }
}

async function take(ctx: Ctx, c: Campaign, body: AppConfirmBody, sig: { signedAt: Date; signature: string }, now: Date): Promise<AppConfirmStatus> {
  const steps = await campaignSteps(ctx.db, c.id);
  const events = campaignEvents(steps);
  const step = steps.find((s) => confirmProof(s.proofs)?.event === body.event);
  if (!step) {
    const waits = events.length ? `It waits for ${events.map((e) => e.event).join(", ")}.` : "No step of it waits for your app.";
    throw conflict("unknown_event", `This campaign has no event called ${body.event}. ${waits}`);
  }
  const code = body.code.toUpperCase();
  if (code === APP_TEST_CODE) {
    await sql`UPDATE campaign SET app_tests = app_tests || ${JSON.stringify({ [body.event]: now.toISOString() })}::jsonb WHERE id = ${c.id}`.execute(ctx.db);
    ctx.bus.publish({ type: "campaign.updated", campaignId: c.id });
    return "test_received";
  }
  const res = await ctx.db.transaction().execute((tx) => recordInTx(tx, c.id, step, code, body, sig, now));
  if (res.claim && res.status === "confirmed") {
    ctx.bus.publish({ type: "claim.confirmed", campaignId: c.id, claimId: res.claim.id, testerId: res.testerId });
    await finishConfirmed(ctx, res.claim.id, now);
  }
  return res.status;
}

async function recordInTx(tx: Tx, campaignId: string, step: StepDef, code: string, body: AppConfirmBody, sig: { signedAt: Date; signature: string }, now: Date): Promise<{ status: AppConfirmStatus; claim: Claim | null; testerId: string }> {
  // Claims lock the campaign, then the enrollment: the same order here, so the two cannot wait on each other.
  const campaign = await tx.selectFrom("campaign").select(["status", "clock_speed"]).where("id", "=", campaignId).forKeyShare().executeTakeFirstOrThrow();
  const found = await tx
    .selectFrom("claim")
    .innerJoin("enrollment", "enrollment.id", "claim.enrollment_id")
    .select(["claim.id", "claim.step_def_id", "claim.enrollment_id", "enrollment.tester_id", "enrollment.status"])
    .where("enrollment.campaign_id", "=", campaignId)
    .where("claim.session_code", "=", code)
    .executeTakeFirst();
  if (!found || found.status !== "active") throw new ApiError(404, "unknown_code", `No tester of this campaign has the code ${code}.`);
  await tx.selectFrom("enrollment").select("id").where("id", "=", found.enrollment_id).forUpdate().execute();
  const same = await tx.selectFrom("app_confirmation").select("id").where("campaign_id", "=", campaignId).where("code", "=", code).where("event", "=", body.event).executeTakeFirst();
  const testerId = found.tester_id;
  if (same) return { status: "already_confirmed", claim: null, testerId };

  const claim = await claimFor(tx, found, step, now);
  const active = claim !== null && claim.status === "active" && claim.expires_at.getTime() > now.getTime();
  if (!active && campaign.status !== "live") throw conflict("campaign_over", "This campaign has ended, so nothing more is counted.");
  const before = await tx
    .selectFrom("app_confirmation")
    .select("id")
    .where((eb) => (claim ? eb("claim_id", "=", claim.id) : eb.and([eb("enrollment_id", "=", found.enrollment_id), eb("step_def_id", "=", step.id)])))
    .executeTakeFirst();
  if (before) return { status: "already_confirmed", claim: null, testerId };
  // A daily step's proof is about its day. Within the day the tester can start again with the same code; after it, never.
  if (claim && !active && isDaily(step) && !(await isToday(tx, claim, campaign.clock_speed, now))) throw conflict("day_over", "The tester's day for this step is over, so this does not count. Every day of the step has its own code.");

  await tx
    .insertInto("app_confirmation")
    .values({
      campaign_id: campaignId,
      enrollment_id: found.enrollment_id,
      step_def_id: step.id,
      claim_id: claim?.id ?? null,
      code,
      event: body.event,
      note: body.note || null,
      signature: sig.signature,
      signed_at: sig.signedAt,
    })
    .execute();
  const status: AppConfirmStatus = active ? "confirmed" : claim ? "late" : "early";
  await appendLedger(tx, { campaignId, type: "app.confirmed", refId: claim?.id ?? null, data: { event: body.event, step: step.position, tester: testerRef(campaignId, testerId), when: status } });
  return { status, claim, testerId };
}

async function isToday(tx: Tx, claim: Claim, clockSpeed: number, now: Date): Promise<boolean> {
  const mine = await tx.selectFrom("claim").selectAll().where("enrollment_id", "=", claim.enrollment_id).where("step_def_id", "=", claim.step_def_id).execute();
  const { campaign_id } = await tx.selectFrom("enrollment").select("campaign_id").where("id", "=", claim.enrollment_id).executeTakeFirstOrThrow();
  return claim.occurrence_key === todayKey(mine, clockSpeed, now, await pausesOf(tx, campaign_id));
}

/**
 * The claim this event is about. The code names the tester and the event names the step: an app that still holds the code of
 * an earlier step means the same person. Null: a one-time step they have not started yet.
 */
async function claimFor(tx: Tx, found: { id: string; step_def_id: string; enrollment_id: string }, step: StepDef, now: Date): Promise<Claim | null> {
  if (found.step_def_id === step.id) return tx.selectFrom("claim").selectAll().where("id", "=", found.id).executeTakeFirstOrThrow();
  const mine = await tx.selectFrom("claim").selectAll().where("enrollment_id", "=", found.enrollment_id).where("step_def_id", "=", step.id).execute();
  const running = mine.find((x) => x.status === "active" && x.expires_at.getTime() > now.getTime());
  if (running) return running;
  if (step.max_per_tester === 1) return mine[0] ?? null;
  // Which time or day it belongs to cannot be told from another step's code.
  throw conflict("not_started", "This tester has not started that step. They open your app from the step on Proba, which gives it a new code.");
}

/**
 * When the app's word is all a step asks for, hand it in without the tester, who may have closed Proba long ago. Their
 * wallet signs the payout invoice when it is next open. Returns whether the step was handed in now.
 */
export async function finishConfirmed(ctx: Ctx, claimId: string, now: Date): Promise<boolean> {
  const claim = await ctx.db.selectFrom("claim").selectAll().where("id", "=", claimId).executeTakeFirst();
  if (!claim || claim.status !== "active" || claim.expires_at.getTime() <= now.getTime()) return false;
  const step = await ctx.db.selectFrom("step_def").selectAll().where("id", "=", claim.step_def_id).executeTakeFirstOrThrow();
  if (!appFinishes(step.proofs) || !(await claimConfirmation(ctx.db, claim.id))) return false;
  return submitConfirmed(ctx, claim, step, now);
}

/** Confirmed steps still open: the server stopped in between, or the tester had no wallet yet. */
export async function finishAllConfirmed(ctx: Ctx, now: Date): Promise<number> {
  const open = await ctx.db
    .selectFrom("claim")
    .innerJoin("app_confirmation", "app_confirmation.claim_id", "claim.id")
    .select("claim.id")
    .where("claim.status", "=", "active")
    .where("claim.expires_at", ">", now)
    .limit(200)
    .execute();
  let done = 0;
  for (const { id } of open) if (await finishConfirmed(ctx, id, now)) done++;
  return done;
}
