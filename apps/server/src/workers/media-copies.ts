/**
 * Copies of recordings that not every browser plays or seeks: an iPhone's HEVC becomes H.264, a MOV with H.264 inside
 * only changes its wrapper, and a recording made in the page gets the length its header lacks. One at a time, those a
 * reviewer is waiting for first. The file as handed in stays, because its hash is the evidence.
 */
import { rename } from "node:fs/promises";
import type { Ctx } from "../context.js";
import { copyPath, removeFile, uploadDir, uploadPath } from "../services/evidence.js";
import { sniffFile } from "../services/media.js";
import { hasDiskRoom } from "../services/storage.js";
import type { Job } from "./runner.js";

const MAX_TRIES = 3;

/** Make the next waiting copy. False when none is waiting. */
export async function makeNextCopy(ctx: Ctx): Promise<boolean> {
  if (!ctx.media) return false;
  const u = await ctx.db
    .selectFrom("evidence_upload")
    .select(["id", "object_key", "bytes", "copy_state", "copy_tries", "submission_id", "duration_s"])
    .where("copy_state", "in", ["remux", "convert"])
    .where("deleted_at", "is", null)
    .orderBy((eb) => eb("submission_id", "is", null))
    .orderBy("copy_tries")
    .orderBy("created_at")
    .executeTakeFirst();
  if (!u?.object_key) return false;
  const dir = uploadDir(ctx);
  const from = uploadPath(dir, u.object_key);
  const tmp = `${copyPath(dir, u.object_key)}.part`;
  // A full disk says nothing about the file, so it costs no try.
  if (!(await hasDiskRoom(ctx, Number(u.bytes)))) return false;
  // Counted before the work, so a file that brings the process down is not tried for ever.
  await ctx.db.updateTable("evidence_upload").set({ copy_tries: u.copy_tries + 1 }).where("id", "=", u.id).execute();
  try {
    const { container } = await sniffFile(from);
    const { mime } = await ctx.media.makeCopy(from, container!, u.copy_state as "remux" | "convert", tmp, Number(u.duration_s ?? 0));
    await rename(tmp, copyPath(dir, u.object_key));
    const kept = await ctx.db.updateTable("evidence_upload").set({ copy_state: "ready", copy_mime: mime }).where("id", "=", u.id).where("deleted_at", "is", null).returning("id").executeTakeFirst();
    // Deleted while the copy was being made: the copy goes too.
    if (!kept) await removeFile(copyPath(dir, u.object_key));
  } catch (err) {
    await removeFile(tmp);
    if (u.copy_tries + 1 >= MAX_TRIES) await ctx.db.updateTable("evidence_upload").set({ copy_state: "failed" }).where("id", "=", u.id).execute();
    throw err;
  }
  return true;
}

export function mediaCopiesJob(ctx: Ctx): Job {
  return {
    name: "media-copies",
    everyMs: 3000,
    run: async () => {
      while (await makeNextCopy(ctx));
    },
  };
}
