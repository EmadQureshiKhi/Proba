/**
 * Evidence files (recordings, screenshots, photos) on local disk. They are personal data: files are private to the
 * campaign's builder, the submitting tester and operators, contents are never logged, and files are deleted 30 days
 * after the campaign closes, or on request. Hashes are kept for good.
 */
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rename, unlink } from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";
import type { Ctx } from "../context.js";
import type { OpsEvidenceDto } from "@proba/shared";
import type { Db, Tx } from "../db/index.js";
import type { EvidenceDeletedReason } from "../db/types.js";
import { conflict, notFound } from "../http/errors.js";
import { DATA_DIR } from "../config/paths.js";
import { appendLedger } from "./ledger.js";
import { isUuid } from "./campaigns.js";
import { testerLabels } from "./pseudonym.js";

export function uploadDir(ctx: Ctx): string {
  return ctx.env.PROBA_UPLOAD_DIR ?? path.join(DATA_DIR, "uploads");
}

/** Absolute path of a stored object; object keys are server-generated UUIDs, never user input. */
export function uploadPath(dir: string, objectKey: string): string {
  if (!isUuid(objectKey)) throw new Error("bad object key");
  return path.join(dir, objectKey);
}
/** The copy of a stored object that every browser plays. */
export const copyPath = (dir: string, objectKey: string): string => `${uploadPath(dir, objectKey)}.copy`;
/** A file still arriving. */
export const partPath = (dir: string, id: string): string => `${uploadPath(dir, id)}.part`;

export async function removeFile(file: string): Promise<void> {
  await unlink(file).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "ENOENT") throw err;
  });
}

export class UploadTooLarge extends Error {
  constructor() {
    super("upload too large");
    this.name = "UploadTooLarge";
  }
}

/**
 * Stream `body` to disk while hashing it. Past `maxBytes` it stops reading (without destroying the request,
 * so the caller can still answer 413), removes the partial file and throws UploadTooLarge.
 */
export async function writeUpload(body: Readable, dir: string, maxBytes: number): Promise<{ id: string; sha256: string; bytes: number }> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const id = randomUUID();
  const tmp = partPath(dir, id);
  const hash = createHash("sha256");
  let bytes = 0;
  const sink = createWriteStream(tmp, { flags: "wx", mode: 0o600 });
  const outcome = await new Promise<"ok" | "too_large" | Error>((resolve) => {
    let settled = false;
    const done = (v: "ok" | "too_large" | Error) => {
      if (settled) return;
      settled = true;
      body.off("data", onData);
      body.off("end", onEnd);
      body.off("error", onFail);
      body.off("close", onClose);
      if (v !== "ok") {
        body.pause();
        sink.destroy();
      }
      resolve(v);
    };
    const onData = (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > maxBytes) return done("too_large");
      hash.update(chunk);
      if (!sink.write(chunk)) {
        body.pause();
        sink.once("drain", () => body.resume());
      }
    };
    const onEnd = () => sink.end();
    const onFail = (err: Error) => done(err);
    const onClose = () => {
      if (!body.readableEnded) done(new Error("upload aborted"));
    };
    body.on("data", onData);
    body.once("end", onEnd);
    body.once("error", onFail);
    body.once("close", onClose);
    sink.once("finish", () => done("ok"));
    sink.once("error", onFail);
  });
  if (outcome !== "ok") {
    await unlink(tmp).catch(() => undefined);
    if (outcome === "too_large") throw new UploadTooLarge();
    throw outcome;
  }
  if (bytes === 0) {
    await unlink(tmp).catch(() => undefined);
    return { id, sha256: hash.digest("hex"), bytes };
  }
  await rename(tmp, uploadPath(dir, id));
  return { id, sha256: hash.digest("hex"), bytes };
}

/**
 * Delete one upload's file and mark it deleted, keeping its hash. Uploads a submission referenced get a
 * ledger event. Returns false if it was already deleted. `requestedBy` says who asked, for "request" deletions.
 */
export async function deleteUpload(ctx: Ctx, uploadId: string, reason: EvidenceDeletedReason, now: Date, requestedBy?: "tester" | "operator"): Promise<boolean> {
  return ctx.db.transaction().execute(async (tx) => {
    const used = await tx.selectFrom("submission as s").innerJoin("evidence_upload as u", "u.submission_id", "s.id").select(["s.id", "s.step_def_id"]).where("u.id", "=", uploadId).forUpdate("s").executeTakeFirst();
    const deleted = await deleteUploadInTx(ctx, tx, uploadId, reason, now, requestedBy);
    if (used) await nothingToAppealOn(tx, used);
    return deleted;
  });
}

/** An operator would have nothing to look at, so nothing waits for an appeal any more. Another tester can still reproduce a bug. */
async function nothingToAppealOn(tx: Tx, s: { id: string; step_def_id: string }): Promise<void> {
  const { dispute_rule } = await tx.selectFrom("step_def").select("dispute_rule").where("id", "=", s.step_def_id).executeTakeFirstOrThrow();
  if (dispute_rule !== "one_appeal_reproduction") await tx.updateTable("submission").set({ appeal_until: null }).where("id", "=", s.id).execute();
}

/** deleteUpload inside the caller's transaction (lock order: submission, then upload, then ledger). */
export async function deleteUploadInTx(ctx: Ctx, tx: Tx, uploadId: string, reason: EvidenceDeletedReason, now: Date, requestedBy?: "tester" | "operator"): Promise<boolean> {
  const row = await tx.selectFrom("evidence_upload").selectAll().where("id", "=", uploadId).forUpdate().executeTakeFirst();
  if (!row || row.deleted_at) return false;
  if (row.object_key) {
    await removeFile(uploadPath(uploadDir(ctx), row.object_key));
    await removeFile(copyPath(uploadDir(ctx), row.object_key));
  }
  await tx.updateTable("evidence_upload").set({ deleted_at: now, deleted_reason: reason, object_key: null, look: null }).where("id", "=", row.id).execute();
  const used = row.submission_id ? await tx.selectFrom("submission").select(["id", "campaign_id"]).where("id", "=", row.submission_id).executeTakeFirst() : undefined;
  if (used) {
    await appendLedger(tx, {
      campaignId: used.campaign_id,
      type: "evidence.deleted",
      refId: used.id,
      data: { sha256: row.sha256, reason, ...(requestedBy ? { requestedBy } : {}) },
    });
  }
  return true;
}

/**
 * A tester deletes their own files for one submission. Only once the submission is decided and no appeal is open: until
 * then a reviewer still needs it. The submission row lock orders this against approvals and appeals.
 */
export async function deleteOwnRecording(ctx: Ctx, testerId: string, submissionId: string, now: Date): Promise<boolean> {
  return ctx.db.transaction().execute(async (tx) => {
    const s = await tx.selectFrom("submission").select(["id", "tester_id", "status", "step_def_id"]).where("id", "=", submissionId).forUpdate().executeTakeFirst();
    if (!s || s.tester_id !== testerId) throw notFound("Submission not found");
    const files = await tx.selectFrom("evidence_upload").select("id").where("submission_id", "=", s.id).orderBy("id").execute();
    if (!files.length) throw conflict("no_recording", "This step has no files to delete.");
    if (s.status === "pending_review") throw conflict("in_review", "This step is still in review. You can delete its files once it is decided.");
    const appeal = await tx.selectFrom("appeal").select("status").where("submission_id", "=", s.id).executeTakeFirst();
    if (s.status === "appealed" || appeal?.status === "open") {
      throw conflict("appeal_open", "Your appeal is still open and its reviewer needs these files. You can delete them once the appeal is decided.");
    }
    let deleted = false;
    for (const f of files) deleted = (await deleteUploadInTx(ctx, tx, f.id, "request", now, "tester")) || deleted;
    await nothingToAppealOn(tx, s);
    return deleted;
  });
}

/**
 * Every upload with this hash, its own or its submission's evidence hash, which testers see (a duplicate submission
 * shares its hash with the original, and a step with several proofs has one hash for all of them), with what an
 * operator needs to recognise it. Testers appear under the pseudonym their campaign's public report uses.
 */
export async function lookupEvidence(db: Db, sha256: string): Promise<OpsEvidenceDto[]> {
  const rows = await db
    .selectFrom("evidence_upload")
    .innerJoin("claim", "claim.id", "evidence_upload.claim_id")
    .innerJoin("step_def", "step_def.id", "claim.step_def_id")
    .innerJoin("campaign", "campaign.id", "step_def.campaign_id")
    .innerJoin("enrollment", "enrollment.id", "claim.enrollment_id")
    .leftJoin("submission", "submission.id", "evidence_upload.submission_id")
    .leftJoin("appeal", "appeal.submission_id", "submission.id")
    .select([
      "evidence_upload.id as upload_id",
      "evidence_upload.sha256",
      "evidence_upload.mime",
      "evidence_upload.created_at as uploaded_at",
      "evidence_upload.deleted_at",
      "evidence_upload.deleted_reason",
      "campaign.id as campaign_id",
      "campaign.title as campaign_title",
      "step_def.title as step_title",
      "step_def.kind as step_kind",
      "enrollment.tester_id",
      "submission.id as submission_id",
      "submission.created_at as submitted_at",
      "submission.status as submission_status",
      "appeal.status as appeal_status",
    ])
    .where((eb) => eb.or([eb("evidence_upload.sha256", "=", sha256), eb("submission.evidence_sha256", "=", sha256)]))
    .orderBy("evidence_upload.created_at")
    .orderBy("evidence_upload.id")
    .execute();
  const labels = new Map<string, Map<string, string>>();
  for (const campaignId of new Set(rows.map((r) => r.campaign_id))) {
    // The same tester set as buildReport, so the label matches the public report even when prefixes collide.
    const [enrolled, submitted] = await Promise.all([
      db.selectFrom("enrollment").select("tester_id").where("campaign_id", "=", campaignId).execute(),
      db.selectFrom("submission").select("tester_id").where("campaign_id", "=", campaignId).execute(),
    ]);
    labels.set(campaignId, testerLabels(campaignId, new Set([...enrolled, ...submitted].map((r) => r.tester_id))));
  }
  return rows.map((r) => ({
    uploadId: r.upload_id,
    sha256: r.sha256,
    picture: r.mime.startsWith("image/"),
    campaignId: r.campaign_id,
    campaignTitle: r.campaign_title,
    stepTitle: r.step_title,
    stepKind: r.step_kind,
    tester: labels.get(r.campaign_id)!.get(r.tester_id)!,
    uploadedAt: r.uploaded_at.toISOString(),
    submissionId: r.submission_id,
    submittedAt: r.submitted_at?.toISOString() ?? null,
    submissionStatus: r.submission_status,
    underReview: r.submission_status === "pending_review" || r.submission_status === "appealed" || r.appeal_status === "open",
    deletedAt: r.deleted_at?.toISOString() ?? null,
    deletedReason: r.deleted_reason,
  }));
}

export type ByteRange = { start: number; end: number };

/**
 * Parse a single-range `Range: bytes=...` header. Null means serve the whole file (no header, another
 * unit, or a multi-range request, which a server may ignore); "invalid" means 416.
 */
export function parseRange(header: string | undefined, size: number): ByteRange | "invalid" | null {
  if (!header) return null;
  const h = header.trim();
  if (!h.startsWith("bytes=") || h.includes(",")) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(h);
  if (!m) return "invalid";
  const [, a = "", b = ""] = m;
  if (a === "" && b === "") return "invalid";
  if (a === "") {
    const suffix = Number(b);
    if (suffix === 0 || size === 0) return "invalid";
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(a);
  const end = b === "" ? size - 1 : Math.min(Number(b), size - 1);
  if (start >= size || start > end) return "invalid";
  return { start, end };
}
