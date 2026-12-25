/**
 * Evidence retention (hourly). Deletes files 30 days after their campaign closed, and uploads no submission ever used
 * once their claim is over and a day has passed. Hashes always stay. Also drops uploads nobody finished, and files on
 * disk that no row knows (left by a crash between writing and recording).
 */
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { sql } from "kysely";
import { LATE_WINDOW_S } from "@proba/shared";
import type { Ctx } from "../context.js";
import { EVIDENCE_RETENTION_S, systemNow, type Now } from "../services/clock.js";
import { forgetOldBrowsers } from "../services/devices.js";
import { forgetVisitors } from "../services/moderation.js";
import { deleteUpload, removeFile, uploadDir } from "../services/evidence.js";
import { STALE_UPLOAD_MS, dropUpload } from "../services/uploads.js";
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
    // Work can be handed in for a while after the time ran out.
    .where((eb) => eb.or([eb("c.status", "<>", "expired"), eb("c.expires_at", "<=", new Date(now.getTime() - LATE_WINDOW_S * 1000))]))
    .where("u.created_at", "<=", new Date(now.getTime() - ORPHAN_AFTER_MS))
    .where("u.submission_id", "is", null)
    .where((eb) => eb.not(eb.exists(eb.selectFrom("submission as s").select("s.id").whereRef("s.evidence_upload_id", "=", "u.id"))))
    .limit(BATCH)
    .execute();
  let retention = 0;
  let orphaned = 0;
  for (const { id } of expired) if (await deleteUpload(ctx, id, "retention", now)) retention++;
  for (const { id } of orphans) if (await deleteUpload(ctx, id, "orphan", now)) orphaned++;
  const stale = await ctx.db.selectFrom("upload_session").select("id").where("updated_at", "<=", new Date(now.getTime() - STALE_UPLOAD_MS)).limit(BATCH).execute();
  for (const { id } of stale) await dropUpload(ctx, id);
  await sweepUnknownFiles(ctx, now);
  // Addresses are only there to compare testers while a campaign runs.
  await sql`UPDATE enrollment e SET ip = NULL FROM campaign k WHERE k.id = e.campaign_id AND e.ip IS NOT NULL AND k.closed_at + make_interval(secs => ${EVIDENCE_RETENTION_S}::float8) <= ${now}`.execute(ctx.db);
  // Google accounts were needed to be on the test's list.
  await sql`DELETE FROM tester_email t USING campaign k WHERE k.id = t.campaign_id AND k.closed_at + make_interval(secs => ${EVIDENCE_RETENTION_S}::float8) <= ${now}`.execute(ctx.db);
  await forgetOldBrowsers(ctx.db, now);
  await forgetVisitors(ctx.db, now);
  return { retention, orphans: orphaned };
}

/** Files named after an upload (`<id>`, `<id>.part`, `<id>.copy`) that neither table lists, once a day old. */
async function sweepUnknownFiles(ctx: Ctx, now: Date): Promise<void> {
  const dir = uploadDir(ctx);
  const names = (await readdir(dir).catch(() => [])).filter((n) => /^[0-9a-f-]{36}(\.|$)/.test(n));
  for (let i = 0; i < names.length; i += BATCH) {
    const batch = names.slice(i, i + BATCH);
    const ids = [...new Set(batch.map((n) => n.slice(0, 36)))];
    const [stored, arriving] = await Promise.all([
      ctx.db.selectFrom("evidence_upload").select("object_key").where("object_key", "in", ids).execute(),
      ctx.db.selectFrom("upload_session").select("id").where("id", "in", ids).execute(),
    ]);
    const known = new Set([...stored.map((r) => r.object_key), ...arriving.map((r) => r.id)]);
    for (const n of batch) {
      if (known.has(n.slice(0, 36))) continue;
      const file = path.join(dir, n);
      const st = await stat(file).catch(() => null);
      if (st && now.getTime() - st.mtimeMs > ORPHAN_AFTER_MS) await removeFile(file);
    }
  }
}

export function evidenceRetentionJob(ctx: Ctx, opts: { now?: Now } = {}): Job {
  const now = opts.now ?? systemNow;
  return { name: "evidence-retention", everyMs: 3_600_000, run: () => runEvidenceRetention(ctx, now()) };
}
