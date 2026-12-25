/**
 * The disk that holds testers' files is shared with the database and the Fiber nodes, so files stop coming in long
 * before it is full, and an operator hears about it before that.
 */
import { mkdir, statfs } from "node:fs/promises";
import type { OpsOverviewDto } from "@proba/shared";
import type { Ctx } from "../context.js";
import { ApiError } from "../http/errors.js";
import type { Job } from "../workers/runner.js";
import { setAlert } from "./alerts.js";
import { uploadDir } from "./evidence.js";

const GB = 1024 ** 3;

const reserveBytes = (ctx: Ctx) => ctx.env.PROBA_DISK_RESERVE_GB * GB;

async function disk(ctx: Ctx): Promise<{ freeBytes: number; totalBytes: number }> {
  const dir = uploadDir(ctx);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const s = await statfs(dir);
  return { freeBytes: s.bavail * s.bsize, totalBytes: s.blocks * s.bsize };
}

export const hasDiskRoom = async (ctx: Ctx, bytes: number): Promise<boolean> => (await disk(ctx)).freeBytes - bytes >= reserveBytes(ctx);

/** Refuse a file that would eat into the reserve. */
export async function assertDiskRoom(ctx: Ctx, bytes: number): Promise<void> {
  if (!(await hasDiskRoom(ctx, bytes))) {
    throw new ApiError(507, "storage_full", "Proba cannot take new files right now. We have been told and are making room. Try again in an hour.");
  }
}

export async function storageOverview(ctx: Ctx): Promise<OpsOverviewDto["storage"]> {
  const [d, files] = await Promise.all([
    disk(ctx),
    ctx.db.selectFrom("evidence_upload").select((eb) => [eb.fn.countAll<string>().as("n"), eb.fn.sum<string>("bytes").as("bytes")]).where("deleted_at", "is", null).executeTakeFirstOrThrow(),
  ]);
  return { ...d, files: Number(files.n), filesBytes: Number(files.bytes ?? 0), acceptsUploads: d.freeBytes > reserveBytes(ctx) };
}

/** An alert while space is short (three times the reserve), closed by itself once there is room again. */
export async function watchStorage(ctx: Ctx): Promise<void> {
  const { freeBytes } = await disk(ctx);
  const short = freeBytes < 3 * reserveBytes(ctx);
  await setAlert(ctx.db, "storage", short ? `${(freeBytes / GB).toFixed(1)} GB left on the disk that holds testers' files. New files are refused below ${ctx.env.PROBA_DISK_RESERVE_GB} GB.` : null, { freeBytes });
}

export const storageJob = (ctx: Ctx): Job => ({ name: "storage", everyMs: 10 * 60_000, run: () => watchStorage(ctx) });
