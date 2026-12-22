/**
 * Recordings as ffmpeg sees them: what kind of file it really is, how long it runs, whether it has sound, and a copy
 * every browser plays. Files come from strangers, so the container is told to ffmpeg from the file's own first bytes
 * (never guessed, which keeps playlists and other formats that open further files out), every run has a time limit,
 * and work runs one file at a time at low priority.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { open } from "node:fs/promises";
import type { ImageFormat } from "@proba/shared";
import { ApiError } from "../http/errors.js";

export type Container = "matroska" | "mp4" | "mov";
export const CONTAINER_MIME: Record<Container, string> = { matroska: "video/webm", mp4: "video/mp4", mov: "video/quicktime" };

export interface RecordingInfo {
  durationS: number;
  hasAudio: boolean;
  /** How to make the copy reviewers watch; null when every browser already plays the file as it is. */
  copy: "remux" | "convert" | null;
}

/** Reads and converts recordings. Null in the context where ffmpeg is missing: the browser's own numbers count then. */
export interface MediaTool {
  /** Null when the file has no picture ffmpeg can read. */
  probe(file: string, container: Container): Promise<RecordingInfo | null>;
  /** Write a copy that plays and seeks in every browser; returns its type. */
  makeCopy(file: string, container: Container, how: "remux" | "convert", out: string, seconds: number): Promise<{ mime: string }>;
  /** A picture as 32 by 32 grey levels, or null when ffmpeg cannot draw it. */
  look(file: string, format: ImageFormat): Promise<Buffer | null>;
  /** End the copies being made: the server is going down. */
  stop(): void;
}

/** Saving a phone screenshot again, smaller, shifts its 1,024 averages by 2 levels, up to 7 on a small picture with hard edges; one other word in it shifts one by 16. */
const SAME_LOOK_MAX_DIFF = 8;
export function sameLook(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && a.length > 0 && a.every((v, i) => Math.abs(v - b[i]!) <= SAME_LOOK_MAX_DIFF);
}

/** The container by its first bytes; null for anything that is not a video file we take. */
export function sniffContainer(b: Uint8Array): Container | null {
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return "matroska";
  const text = (at: number) => String.fromCharCode(...b.subarray(at, at + 4));
  if (b.length < 12) return null;
  if (text(4) === "ftyp") {
    const brand = text(8);
    // The same box also opens still pictures (HEIC, AVIF) and audio files.
    if (/^(heic|heix|hevc|heim|heis|mif1|msf1|avif|avis|M4A |M4B )$/.test(brand)) return null;
    return brand === "qt  " ? "mov" : "mp4";
  }
  // QuickTime files from before the ftyp box.
  return ["moov", "mdat", "wide", "free", "skip"].includes(text(4)) ? "mov" : null;
}

export async function sniffFile(file: string): Promise<{ container: Container | null; head: Uint8Array }> {
  const f = await open(file, "r");
  try {
    const { buffer, bytesRead } = await f.read(Buffer.alloc(64), 0, 64, 0);
    const head = buffer.subarray(0, bytesRead);
    return { container: sniffContainer(head), head };
  } finally {
    await f.close();
  }
}

class MediaError extends Error {}
/** The work was cut short, by a restart or a busy machine: it says nothing about the file. */
const interrupted = () => new ApiError(503, "busy", "Proba was interrupted while it checked this file. Try again in a moment.");

/** Copies being made. They start again after a restart; a check somebody waits for is left to finish. */
const copying = new Set<ChildProcess>();

/**
 * Conversions share the machine with the hub and the payouts, so they run at the lowest priority. On Linux a crafted file
 * can also not take the memory: each process is limited, and is the first the system ends when memory runs short.
 */
const WRAP = process.platform === "linux" ? ["choom", "-n", "1000", "--", "prlimit", "--as=1610612736", "nice", "-n", "15"] : ["nice", "-n", "15"];

/** Output as bytes in a string: ffprobe prints ASCII, and raw pixels survive latin1. */
function run(bin: string, args: string[], timeoutMs: number, { maxOut = 1_000_000, copy = false } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn(WRAP[0]!, [...WRAP.slice(1), bin, ...args], { stdio: ["ignore", "pipe", "pipe"], timeout: timeoutMs, killSignal: "SIGKILL" });
    if (copy) copying.add(p);
    let out = "";
    let err = "";
    p.stdout.on("data", (d: Buffer) => {
      if (out.length < maxOut) out += d.toString("latin1");
    });
    p.stderr.on("data", (d: Buffer) => {
      err = (err + d.toString("latin1")).slice(-2000);
    });
    p.on("error", reject);
    p.on("close", () => copying.delete(p));
    // Ended from outside (out of time, a restart); a program that crashes on a file ends with another signal.
    const cut = (signal: NodeJS.Signals | null) => signal === "SIGKILL" || signal === "SIGTERM" || signal === "SIGINT";
    p.on("close", (code, signal) => (code === 0 ? resolve(out) : reject(cut(signal) ? interrupted() : new MediaError(`${bin} ${signal ? `ended with ${signal}` : `exited ${code}`}: ${err.trim().split("\n").at(-1) ?? ""}`))));
  });
}

const DEMUXER: Record<Container, string> = { matroska: "matroska", mp4: "mov", mov: "mov" };
/** Local files only, one container, and no frame larger than 8K. */
const input = (file: string, c: Container) => ["-protocol_whitelist", "file", "-f", DEMUXER[c], "-i", `file:${file}`];
const MAX_PIXELS = "33177600";
/** An iPhone's 60 frames a second at full size take three times their length on the hosted machine's two cores. */
const CONVERT_LIMIT = 8;

interface ProbeOut {
  streams?: Array<{ codec_type?: string; codec_name?: string; pix_fmt?: string; width?: number; height?: number; duration?: string; disposition?: { attached_pic?: number } }>;
  format?: { duration?: string };
}

const PLAYS_EVERYWHERE = { matroska: { video: ["vp8", "vp9", "av1"], audio: ["opus", "vorbis"] }, mp4: { video: ["h264"], audio: ["aac", "mp3"] } };

export class Ffmpeg implements MediaTool {
  constructor(
    private readonly ffmpeg = "ffmpeg",
    private readonly ffprobe = "ffprobe",
  ) {}

  /** The tool when both programs are installed, else null. */
  static async detect(): Promise<Ffmpeg | null> {
    try {
      await Promise.all([run("ffmpeg", ["-version"], 5000), run("ffprobe", ["-version"], 5000)]);
      return new Ffmpeg();
    } catch {
      return null;
    }
  }

  async probe(file: string, container: Container): Promise<RecordingInfo | null> {
    let info: ProbeOut;
    try {
      const fields = "stream=codec_type,codec_name,pix_fmt,width,height,duration:stream_disposition=attached_pic:format=duration";
      info = JSON.parse(await run(this.ffprobe, ["-v", "error", "-max_pixels", MAX_PIXELS, ...input(file, container), "-show_entries", fields, "-of", "json"], 30_000)) as ProbeOut;
    } catch (err) {
      if (err instanceof MediaError || err instanceof SyntaxError) return null;
      throw err;
    }
    const video = info.streams?.find((s) => s.codec_type === "video" && !s.disposition?.attached_pic && s.width && s.height);
    if (!video) return null;
    const audio = info.streams!.find((s) => s.codec_type === "audio");
    // The header can claim any length, and a recording made in the page has none in it, so the last packet's time counts.
    // Sound counts too: a screen where nothing moves sends no new pictures.
    const end = await this.lastPacket(file, container);
    if (!end) return null;
    const stated = Number(info.format?.duration ?? video.duration);
    const durationS = stated > 0 ? Math.min(stated, end + 1) : end;
    const plays = container === "matroska" ? PLAYS_EVERYWHERE.matroska : PLAYS_EVERYWHERE.mp4;
    const known = plays.video.includes(video.codec_name ?? "") && (!audio || plays.audio.includes(audio.codec_name ?? "")) && !/10|12/.test(video.pix_fmt ?? "");
    const copy = !known ? "convert" : container === "mov" || !(stated > 0) ? "remux" : null;
    return { durationS: Math.round(durationS * 100) / 100, hasAudio: Boolean(audio), copy };
  }

  async look(file: string, format: ImageFormat): Promise<Buffer | null> {
    try {
      const args = ["-v", "error", "-nostdin", "-threads", "1", "-protocol_whitelist", "file", "-f", `${format}_pipe`, "-i", `file:${file}`, "-frames:v", "1", "-vf", "scale=32:32:flags=area,format=gray", "-f", "rawvideo", "pipe:1"];
      const out = Buffer.from(await run(this.ffmpeg, args, 20_000), "latin1");
      return out.length === 32 * 32 ? out : null;
    } catch (err) {
      if (err instanceof MediaError) return null;
      throw err;
    }
  }

  stop(): void {
    for (const p of copying) p.kill("SIGKILL");
  }

  private async lastPacket(file: string, container: Container): Promise<number | null> {
    try {
      const out = await run(this.ffprobe, ["-v", "error", ...input(file, container), "-show_entries", "packet=pts_time", "-of", "csv=p=0"], 60_000, { maxOut: 20_000_000 });
      const times = out.split("\n").map(Number).filter((t) => Number.isFinite(t));
      return times.length ? times.reduce((a, b) => Math.max(a, b)) : null;
    } catch (err) {
      if (err instanceof MediaError) return null;
      throw err;
    }
  }

  async makeCopy(file: string, container: Container, how: "remux" | "convert", out: string, seconds: number): Promise<{ mime: string }> {
    // Only the first picture and sound track, no metadata (a phone writes its location into the file).
    const common = ["-map", "0:v:0", "-map", "0:a:0?", "-map_metadata", "-1", "-map_chapters", "-1", "-dn", "-sn"];
    const webm = how === "remux" && container === "matroska";
    const codecs = how === "remux" ? ["-c", "copy"] : ["-vf", "fps=30,scale='min(1280,iw)':'min(1280,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,format=yuv420p", "-c:v", "libx264", "-preset", "veryfast", "-crf", "27", "-c:a", "aac", "-b:a", "96k"];
    const target = webm ? ["-f", "webm"] : ["-movflags", "+faststart", "-f", "mp4"];
    await run(this.ffmpeg, ["-v", "error", "-nostdin", "-y", "-threads", "2", "-max_pixels", MAX_PIXELS, ...input(file, container), ...common, ...codecs, "-threads", "2", ...target, `file:${out}`], how === "remux" ? 120_000 : 300_000 + seconds * CONVERT_LIMIT * 1000, { copy: true });
    return { mime: webm ? "video/webm" : "video/mp4" };
  }
}
