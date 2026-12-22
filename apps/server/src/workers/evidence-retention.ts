/**
 * Evidence retention (hourly). Deletes recordings 30 days (campaign time) after their campaign closed, and
 * uploads no submission ever used once their claim is over and a day has passed. Hashes always stay.
 */
import { sql } from "kysely";
import type { Ctx } from "../context.js";
import { EVIDENCE_RETENTION_S, systemNow, type Now } from "../services/clock.js";
import { deleteUpload } from "../services/evidence.js";
import type { Job } from "./runner.js";

const BATCH = 500;
const ORPHAN_AFTER_MS = 86_400_000;

export async function runEvidenceRetention(ctx: Ctx, now: Date): Promise<{ retention: number; orphans: number }> {
  const expired = await ctx.db
    .selectFrom("evidence_upload as u")
    .innerJoin("claim as c", "c.id", "u.claim_id")
    .innerJoin("enrollment as e", "e.id", "c.enrollment_id")
    .innerJoin("campaign as k", "k.id", "e.campaign_id")
    .select("u.id")
    .where("u.deleted_at", "is", null)
    .where("k.status", "=", "closed")
    .where(sql<boolean>`k.closed_at + make_interval(secs => ${EVIDENCE_RETENTION_S}::float8) <= ${now}`)
    .limit(BATCH)
    .execute();
  const orphans = await ctx.db
    .selectFrom("evidence_upload as u")
    .innerJoin("claim as c", "c.id", "u.claim_id")
    .select("u.id")
    .where("u.deleted_at", "is", null)
    .where("c.status", "<>", "active")
    .where("u.created_at", "<=", new Date(now.getTime() - ORPHAN_AFTER_MS))
    .where("u.submission_id", "is", null)
    .where((eb) => eb.not(eb.exists(eb.selectFrom("submission as s").select("s.id").whereRef("s.evidence_upload_id", "=", "u.id"))))
    .limit(BATCH)
    .execute();
  let retention = 0;
  let orphaned = 0;
  for (const { id } of expired) if (await deleteUpload(ctx, id, "retention", now)) retention++;
  for (const { id } of orphans) if (await deleteUpload(ctx, id, "orphan", now)) orphaned++;
  return { retention, orphans: orphaned };
}

export function evidenceRetentionJob(ctx: Ctx, opts: { now?: Now } = {}): Job {
  const now = opts.now ?? systemNow;
  return { name: "evidence-retention", everyMs: 3_600_000, run: () => runEvidenceRetention(ctx, now()) };
}
