/**
 * Taking in a tester's files. A file arrives whole or in parts; either way it ends in `takeIn`, which trusts nothing the
 * browser said: the type is read from the bytes, a recording's length is measured, and a picture loses everything that
 * is not the picture. What fits is stored as an evidence_upload; what does not is deleted at once with the reason.
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, readFile, rename, stat, truncate, writeFile } from "node:fs/promises";
import { sql } from "kysely";
import {
  IMAGE_MIME,
  MAX_IMAGE_BYTES,
  MAX_RECORDING_BYTES,
  STEP_RULES,
  UPLOAD_PART_BYTES,
  cleanImage,
  imageProblem,
  lengthProblem,
  type EvidenceUploadDto,
  type ProofOf,
  type UploadPartsDto,
} from "@proba/shared";
import type { Ctx } from "../context.js";
import type { Account, Claim, EvidenceUpload, StepDef, UploadSession } from "../db/types.js";
import { ApiError, badRequest, conflict, notFound } from "../http/errors.js";
import { claimOpen } from "./late.js";
import { deleteUploadInTx, partPath, removeFile, uploadDir, uploadPath } from "./evidence.js";
import { CONTAINER_MIME, sniffFile } from "./media.js";
import { stepProof } from "./proofs.js";
import { assertDiskRoom } from "./storage.js";

/** How often a tester can upload again for one recording before submitting. */
export const MAX_UPLOADS_PER_PROOF = 5;
/** What one tester may send in a day, deleted files included, so nobody can fill the disk or the line. */
export const MAX_DAY_BYTES = 3 * 1024 ** 3;
/** A photo's extra data goes, so the file may be larger on the way in than what is kept. */
const MAX_IMAGE_UPLOAD_BYTES = MAX_IMAGE_BYTES + 10 * 1024 * 1024;

export interface UploadTarget {
  kind: "recording" | "screenshot";
  proofId: string | null;
  /** Recordings: how long it has to be. */
  length: { minS: number; maxS: number } | null;
  maxBytes: number;
  maxFiles: number;
}

const mb = (bytes: number) => `${Math.round(bytes / 1024 / 1024)} MB`;
export const needsParts = () => new ApiError(413, "too_large", `Files over ${mb(UPLOAD_PART_BYTES)} are sent in parts.`);
export const tooLarge = (t: UploadTarget) => new ApiError(413, "too_large", `${t.kind === "recording" ? "Recordings" : "Pictures"} are limited to ${mb(t.kind === "recording" ? t.maxBytes : MAX_IMAGE_BYTES)}.`);

/** Which proof of the step a file answers (`proof=p1` on custom steps); a built-in step has one recording. */
export function uploadTarget(step: StepDef, proof: unknown, maxRecordingBytes = MAX_RECORDING_BYTES): UploadTarget {
  if (step.kind !== "custom") {
    const rule = STEP_RULES[step.kind].recording;
    if (!rule) throw badRequest("no_recording", "This step takes no recording.");
    const length = { minS: step.min_duration_s ?? rule.minS, maxS: step.max_duration_s ?? rule.maxS };
    return { kind: "recording", proofId: null, length, maxBytes: maxRecordingBytes, maxFiles: MAX_UPLOADS_PER_PROOF };
  }
  const p = stepProof(step, String(proof ?? ""));
  if (p?.type === "recording") return { kind: "recording", proofId: p.id, length: { minS: p.minS, maxS: p.maxS }, maxBytes: maxRecordingBytes, maxFiles: MAX_UPLOADS_PER_PROOF };
  if (p?.type === "screenshot") return { kind: "screenshot", proofId: p.id, length: null, maxBytes: MAX_IMAGE_UPLOAD_BYTES, maxFiles: picturesAllowed(p) };
  throw badRequest("no_recording", "This step takes no file here.");
}
const picturesAllowed = (p: ProofOf<"screenshot">) => p.max + MAX_UPLOADS_PER_PROOF;

export function assertOpenClaim(claim: Claim, step: StepDef, now: Date): void {
  if (!claimOpen(claim, step, now)) throw conflict("claim_not_active", "Your time for this step ran out or it was already submitted. Start the step again.");
}

/** Before any bytes are read: this file may come in. */
export async function assertRoom(ctx: Ctx, account: Pick<Account, "id">, claim: Claim, t: UploadTarget, bytes: number): Promise<void> {
  if (bytes > t.maxBytes) throw tooLarge(t);
  const mine = await ctx.db
    .selectFrom("evidence_upload")
    .select((eb) => eb.fn.countAll<string>().as("n"))
    .where("claim_id", "=", claim.id)
    .where("proof_id", "is not distinct from", t.proofId)
    .where("deleted_at", "is", null)
    .executeTakeFirstOrThrow();
  if (Number(mine.n) >= t.maxFiles) throw conflict("too_many_uploads", "You have uploaded as many files as this step takes. Submit it with the last one, or remove a file first.");
  const day = await ctx.db
    .selectFrom("evidence_upload as u")
    .innerJoin("claim as c", "c.id", "u.claim_id")
    .innerJoin("enrollment as e", "e.id", "c.enrollment_id")
    .select((eb) => eb.fn.sum<string>("u.bytes").as("bytes"))
    .where("e.tester_id", "=", account.id)
    .where("u.created_at", ">", sql<Date>`now() - interval '1 day'`)
    .executeTakeFirstOrThrow();
  if (Number(day.bytes ?? 0) + bytes > MAX_DAY_BYTES) throw new ApiError(429, "upload_limit", "You have uploaded a lot today. You can upload again tomorrow.");
  await assertDiskRoom(ctx, bytes);
}

export function uploadDto(u: Pick<EvidenceUpload, "id" | "sha256" | "bytes" | "duration_s">): EvidenceUploadDto {
  return { uploadId: u.id, sha256: u.sha256, bytes: Number(u.bytes), durationS: u.duration_s === null ? null : Number(u.duration_s) };
}

type Facts = Pick<EvidenceUpload, "sha256" | "bytes" | "mime"> & Partial<Pick<EvidenceUpload, "copy_state" | "width" | "height" | "look">> & { duration_s?: number | null };

const NOT_A_VIDEO = () => new ApiError(415, "unsupported_type", "Proba cannot read this file as a video. Upload the MP4, MOV or WebM file your screen recorder saved.");
const NOT_A_PICTURE = () => new ApiError(415, "unsupported_type", "Proba cannot read this file as a picture. Upload a PNG, JPEG or WebP image.");

async function readRecordingFile(ctx: Ctx, file: string, t: UploadTarget, f: { sha256: string; bytes: number; declaredS: number | null }): Promise<Facts> {
  const { container } = await sniffFile(file);
  if (!container) throw NOT_A_VIDEO();
  const info = ctx.media ? await ctx.media.probe(file, container) : null;
  if (ctx.media && !info) throw NOT_A_VIDEO();
  const seconds = info?.durationS ?? f.declaredS;
  const wrong = seconds === null ? null : lengthProblem(seconds, t.length!);
  if (wrong) throw new ApiError(422, "duration_out_of_range", wrong, { ...t.length, durationS: seconds });
  return { sha256: f.sha256, bytes: BigInt(f.bytes), mime: CONTAINER_MIME[container], duration_s: seconds, copy_state: info?.copy ?? "none" };
}

async function readPictureFile(ctx: Ctx, file: string): Promise<Facts> {
  const img = cleanImage(await readFile(file));
  if (!img) throw NOT_A_PICTURE();
  const wrong = imageProblem(img);
  if (wrong) throw new ApiError(422, "picture_unusable", wrong);
  // Beside the file as it came, so an interrupted check can start again from that.
  const clean = `${file}.clean`;
  let look: Buffer | null;
  try {
    await writeFile(clean, img.bytes, { mode: 0o600 });
    look = ctx.media ? await ctx.media.look(clean, img.format) : null;
    if (ctx.media && !look) throw NOT_A_PICTURE();
    await rename(clean, file);
  } finally {
    await removeFile(clean);
  }
  return { sha256: createHash("sha256").update(img.bytes).digest("hex"), bytes: BigInt(img.bytes.length), mime: IMAGE_MIME[img.format], width: img.width, height: img.height, look };
}

/** The file itself is no good. Anything else, like a restart in the middle, is no reason to throw it away. */
const refusal = (err: unknown): boolean => err instanceof ApiError && err.statusCode < 500;

/** Check a whole file already on disk under its id and store it, or delete it and say why. When the check itself fails, the file stays. */
export async function takeIn(ctx: Ctx, claim: Claim, t: UploadTarget, f: { id: string; sha256: string; bytes: number; declaredS: number | null }): Promise<EvidenceUploadDto> {
  const file = uploadPath(uploadDir(ctx), f.id);
  try {
    const facts = t.kind === "recording" ? await readRecordingFile(ctx, file, t, f) : await readPictureFile(ctx, file);
    // The same file again (a retry after a lost answer) is the one already stored.
    const same = await ctx.db
      .selectFrom("evidence_upload")
      .selectAll()
      .where("claim_id", "=", claim.id)
      .where("proof_id", "is not distinct from", t.proofId)
      .where("sha256", "=", facts.sha256)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    if (same) {
      if (same.id !== f.id) await removeFile(file);
      return uploadDto(same);
    }
    const row = await ctx.db.insertInto("evidence_upload").values({ id: f.id, claim_id: claim.id, object_key: f.id, proof_id: t.proofId, ...facts }).returningAll().executeTakeFirstOrThrow();
    return uploadDto(row);
  } catch (err) {
    if (refusal(err)) await removeFile(file);
    throw err;
  }
}

/** A tester takes back a file they have not submitted: it is deleted for good. */
export async function withdrawUpload(ctx: Ctx, accountId: string, uploadId: string, now: Date): Promise<void> {
  const u = await ctx.db
    .selectFrom("evidence_upload as u")
    .innerJoin("claim as c", "c.id", "u.claim_id")
    .innerJoin("enrollment as e", "e.id", "c.enrollment_id")
    .select(["u.id", "e.tester_id"])
    .where("u.id", "=", uploadId)
    .executeTakeFirst();
  if (!u || u.tester_id !== accountId) throw notFound("File not found");
  await ctx.db.transaction().execute(async (tx) => {
    // Under the lock a submission takes too: once handed in, it is the reviewer's evidence.
    const { submission_id } = await tx.selectFrom("evidence_upload").select("submission_id").where("id", "=", u.id).forUpdate().executeTakeFirstOrThrow();
    if (submission_id) throw conflict("submitted", "This file was already submitted. You can delete it from your submissions once the step is decided.");
    await deleteUploadInTx(ctx, tx, u.id, "request", now);
  });
}

// ---------- In parts ----------

/** An unfinished file nobody added to for this long is dropped. */
export const STALE_UPLOAD_MS = 86_400_000;
/** Work on one upload runs in order: a part sent again while its first copy is still being written must wait. */
const queues = new Map<string, Promise<unknown>>();
function inOrder<T>(id: string, work: () => Promise<T>): Promise<T> {
  const next = (queues.get(id) ?? Promise.resolve()).catch(() => undefined).then(work);
  queues.set(id, next);
  void next.catch(() => undefined).then(() => {
    if (queues.get(id) === next) queues.delete(id);
  });
  return next;
}

const partsDto = (s: Pick<UploadSession, "id" | "received">): UploadPartsDto => ({ uploadId: s.id, received: Number(s.received), partBytes: UPLOAD_PART_BYTES });

/** Start a file, or pick up the unfinished one with the same hash. */
export async function startUpload(ctx: Ctx, account: Account, claim: Claim, t: UploadTarget, f: { bytes: number; sha256: string; durationS?: number }): Promise<UploadPartsDto> {
  const find = () => ctx.db.selectFrom("upload_session").selectAll().where("claim_id", "=", claim.id).where("proof_id", "is not distinct from", t.proofId).where("sha256", "=", f.sha256).executeTakeFirst();
  const before = await find();
  if (before) {
    if (Number(before.bytes) !== f.bytes) throw badRequest("size_mismatch", "This file changed while it was uploading. Choose it again.");
    // Whole, but the server stopped while checking it: then it lies under its final name, and only the check is left.
    const size = (path: string) => stat(path).then((x) => x.size, () => 0);
    const have = Math.max(await size(partPath(uploadDir(ctx), before.id)), await size(uploadPath(uploadDir(ctx), before.id)));
    if (have >= Number(before.received)) return partsDto(before);
    await ctx.db.updateTable("upload_session").set({ received: 0n }).where("id", "=", before.id).execute();
    return partsDto({ id: before.id, received: 0n });
  }
  await assertRoom(ctx, account, claim, t, f.bytes);
  // One unfinished file per proof: choosing another one drops what was sent of the first.
  const others = await ctx.db.selectFrom("upload_session").select("id").where("claim_id", "=", claim.id).where("proof_id", "is not distinct from", t.proofId).execute();
  for (const o of others) await dropUpload(ctx, o.id);
  const row = await ctx.db
    .insertInto("upload_session")
    .values({ claim_id: claim.id, proof_id: t.proofId, sha256: f.sha256, bytes: f.bytes, duration_s: f.durationS ?? null })
    .onConflict((oc) => oc.doNothing())
    .returningAll()
    .executeTakeFirst();
  // Two tabs with the same file share one upload.
  return partsDto(row ?? (await find())!);
}

async function sessionOf(ctx: Ctx, claim: Claim, id: string): Promise<UploadSession | undefined> {
  return ctx.db.selectFrom("upload_session").selectAll().where("id", "=", id).where("claim_id", "=", claim.id).executeTakeFirst();
}
const gone = () => new ApiError(404, "upload_gone", "This upload is no longer open. Start it again.");

/** Add one part. A part that does not start where the file ends answers with where it does. */
export function addPart(ctx: Ctx, claim: Claim, id: string, offset: number, part: Buffer): Promise<UploadPartsDto> {
  return inOrder(id, async () => {
    const s = await sessionOf(ctx, claim, id);
    if (!s) throw gone();
    const received = Number(s.received);
    if (offset !== received) throw new ApiError(409, "wrong_offset", "Continue from where the upload stopped.", { received });
    if (received + part.length > Number(s.bytes)) throw badRequest("size_mismatch", "This file changed while it was uploading. Choose it again.");
    await assertDiskRoom(ctx, part.length);
    const dir = uploadDir(ctx);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const file = await open(partPath(dir, id), received === 0 ? "w" : "r+", 0o600);
    try {
      let at = 0;
      while (at < part.length) at += (await file.write(part, at, part.length - at, received + at)).bytesWritten;
    } finally {
      await file.close();
    }
    const now = received + part.length;
    await ctx.db.updateTable("upload_session").set({ received: now, updated_at: new Date() }).where("id", "=", id).execute();
    return partsDto({ id, received: BigInt(now) });
  });
}

function hashFile(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash("sha256");
    createReadStream(file).on("data", (d) => h.update(d)).on("error", reject).on("end", () => resolve(h.digest("hex")));
  });
}

/** Every part is here: check the whole file. Asking again after a lost answer returns the same result. */
export function finishUpload(ctx: Ctx, claim: Claim, step: StepDef, id: string): Promise<EvidenceUploadDto> {
  return inOrder(id, async () => {
    const s = await sessionOf(ctx, claim, id);
    const over = () => ctx.db.deleteFrom("upload_session").where("id", "=", id).execute();
    // Stored already: the answer was lost, or the server stopped before it could close the upload.
    const done = await ctx.db.selectFrom("evidence_upload").selectAll().where("id", "=", id).where("claim_id", "=", claim.id).executeTakeFirst();
    if (done) await over();
    if (done && !done.deleted_at) return uploadDto(done);
    if (!s || done) throw gone();
    const bytes = Number(s.bytes);
    if (Number(s.received) !== bytes) throw new ApiError(409, "wrong_offset", "Continue from where the upload stopped.", { received: Number(s.received) });
    const dir = uploadDir(ctx);
    const part = partPath(dir, id);
    const file = uploadPath(dir, id);
    const isThere = (path: string) => stat(path).then(() => true, () => false);
    // An earlier check of the whole file was interrupted. Nothing is stored for it (looked up above), so it starts again.
    if (!(await isThere(part)) && (await isThere(file))) await rename(file, part);
    if (!(await isThere(part))) {
      await ctx.db.updateTable("upload_session").set({ received: 0n }).where("id", "=", id).execute();
      throw new ApiError(409, "wrong_offset", "Continue from where the upload stopped.", { received: 0 });
    }
    // A crash in the middle of a part can leave bytes past the end.
    await truncate(part, bytes);
    if ((await hashFile(part)) !== s.sha256) {
      await drop(ctx, id);
      throw badRequest("hash_mismatch", "The file did not arrive whole. Upload it again.");
    }
    await rename(part, file);
    try {
      const dto = await takeIn(ctx, claim, uploadTarget(step, s.proof_id), { id, sha256: s.sha256, bytes, declaredS: s.duration_s === null ? null : Number(s.duration_s) });
      await over();
      return dto;
    } catch (err) {
      // Otherwise everything stays as it is: it may even be stored already, and asking again finds out.
      if (refusal(err)) await over();
      throw err;
    }
  });
}

async function drop(ctx: Ctx, id: string): Promise<void> {
  await ctx.db.deleteFrom("upload_session").where("id", "=", id).execute();
  await removeFile(partPath(uploadDir(ctx), id));
  // Whole but never stored: the server stopped while it was being checked, and nobody asked again.
  await removeUnstored(ctx, id);
}
/** Delete a whole file, unless it is stored already and only the answer to that was lost. */
export async function removeUnstored(ctx: Ctx, id: string): Promise<void> {
  if (!(await ctx.db.selectFrom("evidence_upload").select("id").where("id", "=", id).executeTakeFirst())) await removeFile(uploadPath(uploadDir(ctx), id));
}
export const dropUpload = (ctx: Ctx, id: string): Promise<void> => inOrder(id, () => drop(ctx, id));
