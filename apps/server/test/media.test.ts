/**
 * Files testers hand in, with the real ffmpeg: lengths measured rather than believed, recordings turned into something
 * every browser plays, pictures stripped and compared, large files in parts, and a disk that is not allowed to fill up.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { UPLOAD_PART_BYTES, customEvidenceSha256, type BuilderCampaignDto, type ClaimDto, type CreateCampaignBody, type EvidenceUploadDto, type OpsOverviewDto, type ProofConfig, type SubmissionDetailDto, type UploadPartsDto } from "@proba/shared";
import { call, claim, enroll, errorCode, fakeWebm, liveCampaign, makeTester, setup, sha256, stepOf, testerInvoice, upload, type Res, type TestEnv, type Tester, type User } from "./fixtures.js";
import { exif, png } from "./pictures.js";
import { Ffmpeg, sameLook, sniffContainer } from "../src/services/media.js";
import { watchStorage } from "../src/services/storage.js";
import { ApiError } from "../src/http/errors.js";
import { runEvidenceRetention } from "../src/workers/evidence-retention.js";
import { makeNextCopy } from "../src/workers/media-copies.js";

const tool = await Ffmpeg.detect();
let dir: string;
const at = (f: string) => path.join(dir, f);
/** Let ffmpeg write a file from its test pattern. */
/** A browser records in real time too; the encoder's own default takes seconds on a busy machine. */
const FAST_VP8 = ["-deadline", "realtime", "-cpu-used", "8"];
function make(name: string, args: string[], s = 12): Buffer {
  execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `testsrc=duration=${s}:size=320x240:rate=10`, "-f", "lavfi", "-i", `sine=duration=${s}`, ...args, at(name)]);
  return readFileSync(at(name));
}
function picture(name: string, args: string[] = [], source = "testsrc=size=400x800"): Buffer {
  execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", source, "-frames:v", "1", ...args, at(name)]);
  return readFileSync(at(name));
}
const message = (r: Res<unknown>) => (r.body as { error?: { message?: string } }).error?.message ?? "";

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "proba-media-"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("what a file is", () => {
  it.each([
    ["WebM", Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0]), "matroska"],
    ["MP4", Buffer.from("\0\0\0\x18ftypisom", "latin1"), "mp4"],
    ["an Android recording", Buffer.from("\0\0\0\x18ftypmp42", "latin1"), "mp4"],
    ["an iPhone recording", Buffer.from("\0\0\0\x14ftypqt  ", "latin1"), "mov"],
    ["a 3GP", Buffer.from("\0\0\0\x14ftyp3gp4", "latin1"), "mp4"],
    ["a HEIC photo", Buffer.from("\0\0\0\x18ftypheic", "latin1"), null],
    ["an audio file", Buffer.from("\0\0\0\x18ftypM4A ", "latin1"), null],
    ["a playlist", Buffer.from("#EXTM3U\n#EXTINF:1,\nfile:///etc/passwd"), null],
    ["a program", Buffer.from("MZ\x90\0\x03\0\0\0\x04\0\0\0", "latin1"), null],
    ["a web page", Buffer.from("<!doctype html><script>"), null],
    ["nothing", Buffer.alloc(0), null],
  ])("%s", (_what, bytes, expected) => expect(sniffContainer(bytes)).toBe(expected));
});

describe.skipIf(!tool)("with ffmpeg", () => {
  let env: TestEnv;
  let builder: User;

  beforeAll(async () => {
    env = await setup({ media: tool });
    builder = await env.h.login("builder");
  });
  afterAll(async () => env.close());

  const recording = (minS = 10, maxS = 60): ProofConfig => ({ id: "p1", type: "recording", label: "A recording of the finished order", minS, maxS, voice: false });
  const pictures = (min = 1, max = 3): ProofConfig => ({ id: "p1", type: "screenshot", label: "The order page", min, max, showCode: true });
  const step = (proofs: ProofConfig[]): Partial<CreateCampaignBody> => ({
    template: "custom",
    testers: 5,
    steps: [{ kind: "custom", title: "Place an order", instructions: "Order anything.", priceUsd: 0.5, maxPerTester: 2, custom: { doneRule: "The order page shows a number.", proofs, review: "builder", claimWindowS: 7200, reviewWindowS: 86_400, device: "any", daily: false } }],
  });
  async function start(proofs: ProofConfig[], c?: BuilderCampaignDto): Promise<{ c: BuilderCampaignDto; t: Tester; cl: ClaimDto }> {
    c ??= await liveCampaign(env.h, builder, step(proofs));
    const t = await makeTester(env.h);
    await enroll(env.h, t, c.id);
    return { c, t, cl: await claim(env.h, t, c.steps[0]!.id) };
  }
  async function handIn(s: { c: BuilderCampaignDto; t: Tester; cl: ClaimDto }, type: "recording" | "screenshot", files: EvidenceUploadDto[]) {
    const evidenceSha256 = await customEvidenceSha256(s.cl.id, [{ id: "p1", type, sha256: files.map((f) => f.sha256) }]);
    const inv = testerInvoice(s.t, s.c.id, s.cl.id, evidenceSha256, BigInt(s.c.steps[0]!.payoutShannons));
    return call<SubmissionDetailDto>(env.h, "POST", `/api/claims/${s.cl.id}/submit`, { user: s.t, body: { evidenceSha256, payoutInvoice: inv.invoice, proofs: [{ id: "p1", uploadIds: files.map((f) => f.uploadId) }] } });
  }
  const filesOnDisk = (id: string) => readdirSync(env.uploadDir).filter((f) => f.startsWith(id)).sort();
  const get = (id: string, user: User, query = "") => env.h.app.inject({ method: "GET", url: `/api/evidence/${id}${query}`, headers: { cookie: user.cookie } });

  describe("recordings", () => {
    it("counts the length it measures, not the one the browser declares", async () => {
      const s = await start([recording(10, 60)]);
      const short = await upload(env.h, s.t, s.cl.id, make("short.mp4", ["-pix_fmt", "yuv420p"], 4), { proof: "p1", mime: "video/mp4", durationS: 30 });
      expect(short.status).toBe(422);
      expect(message(short)).toBe("This recording is 4 seconds long. This step needs at least 10 seconds.");
      const ok = await upload(env.h, s.t, s.cl.id, make("ok.mp4", ["-pix_fmt", "yuv420p"]), { proof: "p1", mime: "video/mp4", durationS: 55 });
      expect(ok.body.durationS).toBeCloseTo(12, 0);
      expect(readdirSync(env.uploadDir)).toEqual([ok.body.uploadId]);
    });

    it("does not believe a header that claims more than the file holds", async () => {
      const honest = make("honest.mp4", ["-pix_fmt", "yuv420p", "-an"], 3);
      // mvhd holds the length in the movie's own units; the same value also sits in the track headers.
      const forged = Buffer.from(honest);
      for (let i = forged.indexOf("mvhd"); i > 0; i = forged.indexOf("mvhd", i + 4)) forged.writeUInt32BE(3_600_000, i + 4 + 16);
      writeFileSync(at("forged.mp4"), forged);
      const info = await tool!.probe(at("forged.mp4"), "mp4");
      expect(info!.durationS).toBeLessThan(5);
    });

    it("refuses sound without a picture, damaged files, and anything dressed as a video", async () => {
      const s = await start([recording()]);
      const send = (data: Buffer, mime = "video/mp4") => upload(env.h, s.t, s.cl.id, data, { proof: "p1", mime, durationS: 20 });
      execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=duration=12", "-c:a", "aac", "-f", "mp4", at("sound.mp4")]);
      for (const bad of [readFileSync(at("sound.mp4")), fakeWebm(5000), make("ok.mp4", ["-pix_fmt", "yuv420p"]).subarray(0, 600), Buffer.from("#EXTM3U\n#EXTINF:20,\nfile:///etc/passwd\n"), Buffer.from("MZ this is a program")]) {
        const r = await send(bad);
        expect([r.status, errorCode(r)]).toEqual([415, "unsupported_type"]);
      }
      expect(filesOnDisk("")).toHaveLength(readdirSync(env.uploadDir).length);
      expect(await env.h.db.selectFrom("evidence_upload").select("id").where("claim_id", "=", s.cl.id).execute()).toEqual([]);
    });

    it("turns an iPhone's HEVC into a copy every browser plays, keeps the file as handed in, and deletes both", async () => {
      const s = await start([recording()]);
      const data = make("iphone.mov", ["-c:v", "libx265", "-x265-params", "log-level=none", "-tag:v", "hvc1", "-c:a", "aac", "-metadata", "location=+31.5-074.3/"]);
      const up = (await upload(env.h, s.t, s.cl.id, data, { proof: "p1", mime: "video/quicktime" })).body;
      expect(up).toMatchObject({ sha256: sha256(data), bytes: data.length });
      const sub = (await handIn(s, "recording", [up])).body;
      expect(sub.proofs![0]!.files![0]).toMatchObject({ mime: "video/quicktime", preparing: true });
      expect((await get(up.uploadId, builder)).headers["content-type"]).toBe("video/quicktime");

      expect(await makeNextCopy(env.h.ctx)).toBe(true);
      expect(await makeNextCopy(env.h.ctx)).toBe(false);
      const seen = await call<{ submissions: SubmissionDetailDto[] }>(env.h, "GET", "/api/me/submissions", { user: s.t });
      expect(JSON.stringify(seen.body)).toContain('"preparing":false');
      const copy = await get(up.uploadId, builder);
      expect(copy.headers["content-type"]).toBe("video/mp4");
      writeFileSync(at("copy.mp4"), copy.rawPayload);
      expect(await tool!.probe(at("copy.mp4"), "mp4")).toMatchObject({ hasAudio: true, copy: null });
      expect(copy.rawPayload.includes("+31.5")).toBe(false);
      const original = await get(up.uploadId, builder, "?original=1");
      expect(sha256(original.rawPayload)).toBe(up.sha256);
      expect(original.headers["content-disposition"]).toBe(`attachment; filename="proba-${up.sha256.slice(0, 12)}.mov"`);

      expect(filesOnDisk(up.uploadId)).toEqual([up.uploadId, `${up.uploadId}.copy`]);
      expect((await call(env.h, "POST", `/api/submissions/${sub.id}/approve`, { user: builder })).status).toBe(200);
      expect((await call(env.h, "DELETE", `/api/me/submissions/${sub.id}/recording`, { user: s.t })).status).toBe(200);
      expect(filesOnDisk(up.uploadId)).toEqual([]);
      expect((await get(up.uploadId, builder)).statusCode).toBe(410);
    });

    it("gives a recording made in the page its length, and leaves alone what already plays", { timeout: 120_000 }, async () => {
      const s = await start([recording()]);
      const live = (await upload(env.h, s.t, s.cl.id, make("page.webm", ["-c:v", "libvpx", ...FAST_VP8, "-an", "-live", "1", "-f", "webm"]), { proof: "p1" })).body;
      expect(live.durationS).toBeCloseTo(12, 0);
      const plain = (await upload(env.h, s.t, s.cl.id, make("plain.webm", ["-c:v", "libvpx", ...FAST_VP8, "-c:a", "libopus"]), { proof: "p1" })).body;
      const state = (id: string) => env.h.db.selectFrom("evidence_upload").select(["copy_state", "copy_mime"]).where("id", "=", id).executeTakeFirstOrThrow();
      expect((await state(plain.uploadId)).copy_state).toBe("none");
      await makeNextCopy(env.h.ctx);
      expect(await state(live.uploadId)).toEqual({ copy_state: "ready", copy_mime: "video/webm" });
    });

    it("waits for room on the disk without giving up on a copy", async () => {
      const s = await start([recording()]);
      const up = (await upload(env.h, s.t, s.cl.id, make("room.mp4", ["-pix_fmt", "yuv420p", "-metadata", "title=room"]), { proof: "p1", mime: "video/mp4" })).body;
      await env.h.db.updateTable("evidence_upload").set({ copy_state: "convert" }).where("id", "=", up.uploadId).execute();
      const full = { ...env.h.ctx, env: { ...env.h.ctx.env, PROBA_DISK_RESERVE_GB: 1_000_000 } };
      for (let i = 0; i < 5; i++) expect(await makeNextCopy(full)).toBe(false);
      expect(await makeNextCopy(env.h.ctx)).toBe(true);
      expect(filesOnDisk(up.uploadId)).toEqual([up.uploadId, `${up.uploadId}.copy`]);
    });

    it("keeps a file whose check was cut short, and takes it on the next try", async () => {
      const s = await start([recording()]);
      const bytes = make("cut.mp4", ["-pix_fmt", "yuv420p", "-metadata", "title=cut"]);
      const media = env.h.ctx.media;
      const cut = { ...tool!, probe: () => Promise.reject(new ApiError(503, "busy", "interrupted")) } as unknown as Ffmpeg;
      const begun = (await call<UploadPartsDto>(env.h, "POST", `/api/claims/${s.cl.id}/uploads`, { user: s.t, body: { bytes: bytes.length, sha256: sha256(bytes), proof: "p1" } })).body;
      await call(env.h, "PUT", `/api/claims/${s.cl.id}/uploads/${begun.uploadId}?offset=0`, { user: s.t, headers: { "content-type": "application/octet-stream" }, payload: bytes });
      const finish = () => call<EvidenceUploadDto>(env.h, "POST", `/api/claims/${s.cl.id}/uploads/${begun.uploadId}/finish`, { user: s.t });
      try {
        env.h.ctx.media = cut;
        expect([(await finish()).status, (await finish()).status]).toEqual([503, 503]);
        expect(filesOnDisk(begun.uploadId)).toEqual([begun.uploadId]);
        // Pressing Upload again sends nothing again: every byte is here.
        const again = await call<UploadPartsDto>(env.h, "POST", `/api/claims/${s.cl.id}/uploads`, { user: s.t, body: { bytes: bytes.length, sha256: sha256(bytes), proof: "p1" } });
        expect(again.body).toMatchObject({ uploadId: begun.uploadId, received: bytes.length });
        // Sent in one piece, it comes again whole, so nothing is kept.
        const before = readdirSync(env.uploadDir).length;
        expect((await upload(env.h, s.t, s.cl.id, bytes, { proof: "p1", mime: "video/mp4" })).status).toBe(503);
        expect(readdirSync(env.uploadDir)).toHaveLength(before);
      } finally {
        env.h.ctx.media = media;
      }
      // Stored, but the upload could not be closed: asking again gives the same file, and it stays where it is.
      const session = await env.h.db.selectFrom("upload_session").selectAll().where("id", "=", begun.uploadId).executeTakeFirstOrThrow();
      for (let i = 0; i < 2; i++) {
        expect((await finish()).body).toMatchObject({ uploadId: begun.uploadId, sha256: sha256(bytes) });
        expect(filesOnDisk(begun.uploadId)).toEqual([begun.uploadId]);
        if (i === 0) await env.h.db.insertInto("upload_session").values(session).execute();
      }
    });

    it("does not take a killed ffmpeg for a broken file", async () => {
      const f = at("killed.mp4");
      writeFileSync(f, make("killed-src.mp4", ["-pix_fmt", "yuv420p"], 30));
      const hang = path.join(dir, "bin");
      mkdirSync(hang, { recursive: true });
      writeFileSync(path.join(hang, "ffprobe"), "#!/bin/sh\nkill -TERM $$\n", { mode: 0o755 });
      const PATH = process.env.PATH;
      try {
        process.env.PATH = `${hang}:${PATH}`;
        await expect(tool!.probe(f, "mp4")).rejects.toMatchObject({ statusCode: 503 });
      } finally {
        process.env.PATH = PATH;
      }
      expect(await tool!.probe(f, "mp4")).toMatchObject({ durationS: expect.closeTo(30, 0) as number });
    });

    it("gives up on a file it cannot convert after three tries, and still serves it", async () => {
      const s = await start([recording()]);
      const up = (await upload(env.h, s.t, s.cl.id, make("ok2.mp4", ["-pix_fmt", "yuv420p", "-metadata", "title=2"]), { proof: "p1", mime: "video/mp4" })).body;
      await env.h.db.updateTable("evidence_upload").set({ copy_state: "convert" }).where("id", "=", up.uploadId).execute();
      const broken = { ...env.h.ctx, media: { ...tool!, makeCopy: () => Promise.reject(new Error("no such codec")) } as unknown as Ffmpeg };
      for (let i = 0; i < 3; i++) await expect(makeNextCopy(broken)).rejects.toThrow("no such codec");
      expect(await makeNextCopy(broken)).toBe(false);
      expect((await get(up.uploadId, builder)).statusCode).toBe(200);
      expect(filesOnDisk(up.uploadId)).toEqual([up.uploadId]);
    });
  });

  describe("pictures", () => {
    /** ffmpeg writes no Exif, so it goes in by hand, right after the start of the file. */
    const located = (jpg: Buffer) => Buffer.concat([jpg.subarray(0, 2), exif(1, "GPS 31.5204 N 74.3587 E"), jpg.subarray(2)]);

    it("are stored without where they were taken, and the hash is of what is stored", async () => {
      const s = await start([pictures()]);
      const clean = picture("a.jpg");
      const up = await upload(env.h, s.t, s.cl.id, located(clean), { proof: "p1", mime: "image/jpeg" });
      expect(up.status).toBe(201);
      const stored = readFileSync(path.join(env.uploadDir, up.body.uploadId));
      expect(stored.includes("GPS")).toBe(false);
      expect(up.body).toMatchObject({ sha256: sha256(stored), bytes: stored.length, durationS: null });
      expect((await get(up.body.uploadId, s.t)).headers["content-type"]).toBe("image/jpeg");
      // Sent again after a lost answer: the same file, not a second one.
      expect((await upload(env.h, s.t, s.cl.id, clean, { proof: "p1", mime: "image/jpeg" })).body.uploadId).toBe(up.body.uploadId);
      expect(filesOnDisk(up.body.uploadId)).toHaveLength(1);
    });

    it("are handed in together, as many as the step asks for, each a different one", async () => {
      const s = await start([pictures(2, 3)]);
      const send = async (n: string, source: string) => (await upload(env.h, s.t, s.cl.id, picture(n, [], source), { proof: "p1", mime: "image/png" })).body;
      const files = [await send("1.png", "color=red:size=400x800"), await send("2.png", "color=blue:size=400x800"), await send("3.png", "color=green:size=400x800"), await send("4.png", "color=white:size=400x800")];
      expect(errorCode(await handIn(s, "screenshot", files.slice(0, 1)))).toBe("proof_missing");
      expect(errorCode(await handIn(s, "screenshot", files))).toBe("too_many_files");
      expect(errorCode(await handIn(s, "screenshot", [files[0]!, files[0]!]))).toBe("proof_missing");
      const sub = await handIn(s, "screenshot", files.slice(0, 3));
      expect(sub.status).toBe(201);
      expect(sub.body.proofs![0]!.files).toHaveLength(3);
      expect(sub.body.proofs![0]!.files![0]).toMatchObject({ mime: "image/png", width: 400, height: 800, preparing: false });
      expect(sub.body.proofs![0]!.checks).toEqual([{ ok: true, note: "3 pictures, saved without location or camera details" }]);
    });

    it("notes one that is another tester's saved again, and rejects an exact copy", async () => {
      const first = await start([pictures()]);
      const png1 = picture("orig.png");
      await handIn(first, "screenshot", [(await upload(env.h, first.t, first.cl.id, png1, { proof: "p1", mime: "image/png" })).body]);

      const again = await start([], first.c);
      execFileSync("ffmpeg", ["-v", "error", "-y", "-i", at("orig.png"), "-q:v", "8", "-vf", "scale=300:600", at("again.jpg")]);
      const resaved = await handIn(again, "screenshot", [(await upload(env.h, again.t, again.cl.id, readFileSync(at("again.jpg")), { proof: "p1", mime: "image/jpeg" })).body]);
      expect(resaved.body.status).toBe("pending_review");
      expect(resaved.body.proofs![0]!.checks[1]).toEqual({ ok: false, note: "Looks almost the same as a picture another tester handed in, so compare the two" });

      const other = await start([], first.c);
      execFileSync("ffmpeg", ["-v", "error", "-y", "-i", at("orig.png"), "-vf", "drawbox=x=100:y=300:w=120:h=60:color=black:t=fill", at("other.png")]);
      const different = await handIn(other, "screenshot", [(await upload(env.h, other.t, other.cl.id, readFileSync(at("other.png")), { proof: "p1", mime: "image/png" })).body]);
      expect(different.body.proofs![0]!.checks).toHaveLength(1);

      const thief = await start([], first.c);
      const exact = await handIn(thief, "screenshot", [(await upload(env.h, thief.t, thief.cl.id, png1, { proof: "p1", mime: "image/png" })).body]);
      expect(exact.body).toMatchObject({ status: "rejected", reasonCode: "duplicate_evidence" });
    });

    it("refuses what is not a picture, is too small, or cannot be drawn, and takes no video here", async () => {
      const s = await start([pictures()]);
      const send = (data: Buffer, mime = "image/png") => upload(env.h, s.t, s.cl.id, data, { proof: "p1", mime });
      expect(errorCode(await send(Buffer.from("<svg><script>alert(1)</script></svg>"), "image/svg+xml"))).toBe("unsupported_type");
      expect(errorCode(await send(make("v.mp4", ["-pix_fmt", "yuv420p"]), "video/mp4"))).toBe("unsupported_type");
      expect(errorCode(await send(picture("tiny.png", [], "testsrc=size=64x64")))).toBe("picture_unusable");
      expect(message(await send(png(400, 400, {})))).toMatch(/cannot read this file as a picture/);
      expect((await send(Buffer.alloc(100), "application/pdf")).status).toBe(415);
      expect(await env.h.db.selectFrom("evidence_upload").select("id").where("claim_id", "=", s.cl.id).execute()).toEqual([]);
    });

    it("can be taken back before submitting, by their tester only, and are gone then", async () => {
      const s = await start([pictures()]);
      const other = await start([], s.c);
      const up = (await upload(env.h, s.t, s.cl.id, picture("back.png", [], "color=orange:size=300x300"), { proof: "p1", mime: "image/png" })).body;
      expect((await call(env.h, "DELETE", `/api/evidence/${up.uploadId}`, { user: other.t })).status).toBe(404);
      expect((await call(env.h, "DELETE", `/api/evidence/${up.uploadId}`, { user: builder })).status).toBe(403);
      expect((await call(env.h, "DELETE", `/api/evidence/${up.uploadId}`, { user: s.t })).status).toBe(204);
      expect(filesOnDisk(up.uploadId)).toEqual([]);
      const kept = (await upload(env.h, s.t, s.cl.id, picture("keep.png", [], "color=pink:size=300x300"), { proof: "p1", mime: "image/png" })).body;
      await handIn(s, "screenshot", [kept]);
      expect(errorCode(await call(env.h, "DELETE", `/api/evidence/${kept.uploadId}`, { user: s.t }))).toBe("submitted");
      expect(filesOnDisk(kept.uploadId)).toHaveLength(1);
      // Handed in and taken back at the same moment: one of them wins, and what was handed in is never gone.
      const roomy = await liveCampaign(env.h, builder, step([pictures()]));
      for (let i = 0; i < 4; i++) {
        const r = await start([], roomy);
        const f = (await upload(env.h, r.t, r.cl.id, picture(`race${i}.png`, [], `color=0x${(i * 40 + 16).toString(16)}9030:size=300x300`), { proof: "p1", mime: "image/png" })).body;
        const [sent, taken] = await Promise.all([handIn(r, "screenshot", [f]), call(env.h, "DELETE", `/api/evidence/${f.uploadId}`, { user: r.t })]);
        expect(sent.status === 201 ? [errorCode(taken), filesOnDisk(f.uploadId).length] : [taken.status, filesOnDisk(f.uploadId).length]).toEqual(sent.status === 201 ? ["submitted", 1] : [204, 0]);
      }
    });

    it("cannot be left to Proba alone to check", async () => {
      const body = step([pictures()]);
      body.steps![0]!.custom!.review = "automatic";
      const r = await call(env.h, "POST", "/api/campaigns", { user: builder, body: { title: "Test shop", appUrl: "https://shop.example", demoClock: false, ...body } });
      expect(r.status).toBe(400);
      expect(r.raw).toMatch(/Proba cannot check/);
    });
  });

  it("sees a saved-again picture as the same and a changed one as different", () => {
    const a = Buffer.alloc(1024, 100);
    expect(sameLook(a, Buffer.alloc(1024, 103))).toBe(true);
    const b = Buffer.from(a);
    b[500] = 140;
    expect(sameLook(a, b)).toBe(false);
  });
});

describe("large files in parts", () => {
  let env: TestEnv;
  let c: BuilderCampaignDto;
  beforeAll(async () => {
    env = await setup({ env: { PROBA_UPLOAD_ORIGIN: "https://app.example", PROBA_UPLOAD_BASE_URL: "https://api.example" } });
    c = await liveCampaign(env.h, await env.h.login("builder"));
  });
  afterAll(async () => env.close());

  async function start() {
    const t = await makeTester(env.h);
    await enroll(env.h, t, c.id);
    return { t, cl: await claim(env.h, t, stepOf(c, "first_run").id) };
  }
  const begin = (t: User, id: string, data: Buffer, patch: Record<string, unknown> = {}) => call<UploadPartsDto>(env.h, "POST", `/api/claims/${id}/uploads`, { user: t, body: { bytes: data.length, sha256: sha256(data), durationS: 90, ...patch } });
  const part = (t: User, id: string, uploadId: string, offset: number, data: Buffer) =>
    call<UploadPartsDto>(env.h, "PUT", `/api/claims/${id}/uploads/${uploadId}?offset=${offset}`, { user: t, headers: { "content-type": "application/octet-stream" }, payload: data });
  const finish = (t: User, id: string, uploadId: string) => call<EvidenceUploadDto>(env.h, "POST", `/api/claims/${id}/uploads/${uploadId}/finish`, { user: t });

  it("arrive whole through lost answers, repeated parts and a new page, and count once", async () => {
    const { t, cl } = await start();
    const data = fakeWebm(UPLOAD_PART_BYTES + 5000);
    const u = (await begin(t, cl.id, data)).body;
    expect(u).toMatchObject({ received: 0, partBytes: UPLOAD_PART_BYTES });
    const first = data.subarray(0, UPLOAD_PART_BYTES);
    // The same part twice at once, as when a browser retries while the first try is still being written.
    const both = await Promise.all([part(t, cl.id, u.uploadId, 0, first), part(t, cl.id, u.uploadId, 0, first)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(both.find((r) => r.status === 409)!.body).toMatchObject({ error: { code: "wrong_offset", details: { received: UPLOAD_PART_BYTES } } });
    expect(errorCode(await finish(t, cl.id, u.uploadId))).toBe("wrong_offset");
    // Another visit with the same file goes on where this one stopped.
    expect((await begin(t, cl.id, data)).body).toMatchObject({ uploadId: u.uploadId, received: UPLOAD_PART_BYTES });
    expect((await part(t, cl.id, u.uploadId, UPLOAD_PART_BYTES, data.subarray(UPLOAD_PART_BYTES))).body.received).toBe(data.length);
    const [a, b] = await Promise.all([finish(t, cl.id, u.uploadId), finish(t, cl.id, u.uploadId)]);
    expect(a.body).toEqual({ uploadId: u.uploadId, sha256: sha256(data), bytes: data.length, durationS: 90 });
    expect(b.body).toEqual(a.body);
    expect(readFileSync(path.join(env.uploadDir, u.uploadId)).equals(data)).toBe(true);
    expect(await env.h.db.selectFrom("upload_session").selectAll().execute()).toEqual([]);
    expect(await env.h.db.selectFrom("evidence_upload").select("id").where("claim_id", "=", cl.id).execute()).toHaveLength(1);
  });

  it("belong to one tester's open claim", async () => {
    const a = await start();
    const b = await start();
    const data = fakeWebm(500);
    const u = (await begin(a.t, a.cl.id, data)).body;
    expect((await part(b.t, a.cl.id, u.uploadId, 0, data)).status).toBe(404);
    expect((await part(b.t, b.cl.id, u.uploadId, 0, data)).status).toBe(404);
    expect((await finish(b.t, b.cl.id, u.uploadId)).status).toBe(404);
    expect((await call(env.h, "PUT", `/api/claims/${a.cl.id}/uploads/${u.uploadId}?offset=0`, { headers: { "content-type": "application/octet-stream" }, payload: data })).status).toBe(401);
    await env.h.db.updateTable("claim").set({ expires_at: new Date(Date.now() - 86_401_000) }).where("id", "=", a.cl.id).execute();
    expect(errorCode(await part(a.t, a.cl.id, u.uploadId, 0, data))).toBe("claim_not_active");
  });

  it("are refused when they change, overflow, do not match their hash, or are too big from the start", async () => {
    const { t, cl } = await start();
    const data = fakeWebm(1000);
    expect((await begin(t, cl.id, data, { bytes: 251 * 1024 * 1024 })).raw).toMatch(/250 MB/);
    const u = (await begin(t, cl.id, data)).body;
    expect(errorCode(await begin(t, cl.id, data, { bytes: 999 }))).toBe("size_mismatch");
    expect(errorCode(await part(t, cl.id, u.uploadId, 0, randomBytes(1001)))).toBe("size_mismatch");
    expect(errorCode(await part(t, cl.id, u.uploadId, -1, data))).toBe("bad_offset");
    expect((await part(t, cl.id, u.uploadId, 0, randomBytes(UPLOAD_PART_BYTES + 1))).status).toBe(413);
    await part(t, cl.id, u.uploadId, 0, randomBytes(1000));
    expect(errorCode(await finish(t, cl.id, u.uploadId))).toBe("hash_mismatch");
    expect(readdirSync(env.uploadDir).filter((f) => f.startsWith(u.uploadId))).toEqual([]);
    expect(errorCode(await finish(t, cl.id, u.uploadId))).toBe("upload_gone");
  });

  it("keep the file when the server stopped after storing it, whoever asks next", async () => {
    const { t, cl } = await start();
    const data = fakeWebm(2000);
    const u = (await begin(t, cl.id, data)).body;
    await part(t, cl.id, u.uploadId, 0, data);
    const session = await env.h.db.selectFrom("upload_session").selectAll().where("id", "=", u.uploadId).executeTakeFirstOrThrow();
    const first = await finish(t, cl.id, u.uploadId);
    await env.h.db.insertInto("upload_session").values(session).execute();
    const again = await finish(t, cl.id, u.uploadId);
    expect([again.status, again.body]).toEqual([200, first.body]);
    expect(readFileSync(path.join(env.uploadDir, u.uploadId)).equals(data)).toBe(true);
    expect(await env.h.db.selectFrom("upload_session").select("id").where("id", "=", u.uploadId).execute()).toEqual([]);
    // Taken back since: it does not come to life again.
    await env.h.db.insertInto("upload_session").values(session).execute();
    expect((await call(env.h, "DELETE", `/api/evidence/${u.uploadId}`, { user: t })).status).toBe(204);
    expect(errorCode(await finish(t, cl.id, u.uploadId))).toBe("upload_gone");
  });

  it("are the only way to send more than one part's worth", async () => {
    const { t, cl } = await start();
    const before = readdirSync(env.uploadDir).length;
    const big = await upload(env.h, t, cl.id, fakeWebm(UPLOAD_PART_BYTES + 1), { durationS: 90 });
    expect([big.status, errorCode(big)]).toEqual([413, "too_large"]);
    expect(readdirSync(env.uploadDir)).toHaveLength(before);
    expect((await upload(env.h, t, cl.id, fakeWebm(UPLOAD_PART_BYTES), { durationS: 90 })).status).toBe(201);
  });

  it("start over when the server lost what it had", async () => {
    const { t, cl } = await start();
    const data = fakeWebm(2000);
    const u = (await begin(t, cl.id, data)).body;
    await part(t, cl.id, u.uploadId, 0, data);
    rmSync(path.join(env.uploadDir, `${u.uploadId}.part`));
    expect((await finish(t, cl.id, u.uploadId)).body).toMatchObject({ error: { code: "wrong_offset", details: { received: 0 } } });
    await part(t, cl.id, u.uploadId, 0, data);
    expect((await finish(t, cl.id, u.uploadId)).status).toBe(200);
  });

  it("keep one unfinished file per proof, and drop it after a day", async () => {
    const { t, cl } = await start();
    const one = (await begin(t, cl.id, fakeWebm(500))).body;
    await part(t, cl.id, one.uploadId, 0, randomBytes(100));
    const two = (await begin(t, cl.id, fakeWebm(500))).body;
    expect(existsSync(path.join(env.uploadDir, `${one.uploadId}.part`))).toBe(false);
    await part(t, cl.id, two.uploadId, 0, randomBytes(100));
    await runEvidenceRetention(env.h.ctx, new Date(Date.now() + 23 * 3_600_000));
    expect(existsSync(path.join(env.uploadDir, `${two.uploadId}.part`))).toBe(true);
    await runEvidenceRetention(env.h.ctx, new Date(Date.now() + 25 * 3_600_000));
    expect(existsSync(path.join(env.uploadDir, `${two.uploadId}.part`))).toBe(false);
    expect(errorCode(await part(t, cl.id, two.uploadId, 100, randomBytes(100)))).toBe("upload_gone");
  });

  it("go straight to the API host with a ticket, from the app's own site", async () => {
    const { t, cl } = await start();
    const ticket = (await call<{ partsUrl: string; token: string }>(env.h, "POST", `/api/claims/${cl.id}/upload-ticket`, { user: t, body: {} })).body;
    expect(ticket.partsUrl).toBe(`https://api.example/api/claims/${cl.id}/uploads`);
    const pre = await env.h.app.inject({ method: "OPTIONS", url: `/api/claims/${cl.id}/uploads/${randomUUID()}?offset=0`, headers: { origin: "https://app.example" } });
    expect(pre.headers["access-control-allow-origin"]).toBe("https://app.example");
    expect(pre.headers["access-control-allow-methods"]).toContain("PUT");
    const data = fakeWebm(700);
    const auth = { authorization: `Bearer ${ticket.token}`, origin: "https://app.example" };
    const u = (await call<UploadPartsDto>(env.h, "POST", `/api/claims/${cl.id}/uploads`, { headers: auth, body: { bytes: 700, sha256: sha256(data), durationS: 90 } })).body;
    const p = await call(env.h, "PUT", `/api/claims/${cl.id}/uploads/${u.uploadId}?offset=0`, { headers: { ...auth, "content-type": "application/octet-stream" }, payload: data });
    expect(p.headers["access-control-allow-origin"]).toBe("https://app.example");
    expect((await call(env.h, "POST", `/api/claims/${cl.id}/uploads/${u.uploadId}/finish`, { headers: auth })).status).toBe(200);
    expect(errorCode(await call(env.h, "POST", `/api/claims/${cl.id}/uploads`, { headers: { authorization: "Bearer a.b" }, body: { bytes: 700, sha256: sha256(data) } }))).toBe("bad_ticket");
  });
});

describe("the disk", () => {
  let env: TestEnv;
  beforeAll(async () => {
    env = await setup();
  });
  afterAll(async () => env.close());

  it("stops taking files before it is full, tells an operator once, and says when it is over", async () => {
    const c = await liveCampaign(env.h, await env.h.login("builder"));
    const t = await makeTester(env.h);
    await enroll(env.h, t, c.id);
    const cl = await claim(env.h, t, stepOf(c, "first_run").id);
    const full = { ...env.h.ctx.env, PROBA_DISK_RESERVE_GB: 1_000_000 };
    const roomy = env.h.ctx.env;
    const alerts = () => env.h.db.selectFrom("ops_alert").select(["message", "resolved_at"]).where("kind", "=", "storage").execute();
    const op = await env.h.login("operator");
    const accepts = async () => (await call<OpsOverviewDto>(env.h, "GET", "/api/ops/overview", { user: op })).body.storage!.acceptsUploads;
    try {
      env.h.ctx.env = full;
      const r = await upload(env.h, t, cl.id, fakeWebm(100), { durationS: 90 });
      expect([r.status, errorCode(r)]).toEqual([507, "storage_full"]);
      await watchStorage(env.h.ctx);
      await watchStorage(env.h.ctx);
      expect(await alerts()).toEqual([{ message: expect.stringMatching(/GB left on the disk/) as string, resolved_at: null }]);
      expect(await accepts()).toBe(false);
    } finally {
      env.h.ctx.env = roomy;
    }
    await watchStorage(env.h.ctx);
    expect((await alerts())[0]!.resolved_at).not.toBeNull();
    expect(await accepts()).toBe(true);
    expect((await upload(env.h, t, cl.id, fakeWebm(100), { durationS: 90 })).status).toBe(201);
  });

  it("takes no more than a day's share from one tester, deleted files included", async () => {
    const c = await liveCampaign(env.h, await env.h.login("builder"));
    const t = await makeTester(env.h);
    await enroll(env.h, t, c.id);
    const cl = await claim(env.h, t, stepOf(c, "first_run").id);
    const up = (await upload(env.h, t, cl.id, fakeWebm(100), { durationS: 90 })).body;
    await call(env.h, "DELETE", `/api/evidence/${up.uploadId}`, { user: t });
    await env.h.db.updateTable("evidence_upload").set({ bytes: 3 * 1024 ** 3 }).where("id", "=", up.uploadId).execute();
    expect(errorCode(await upload(env.h, t, cl.id, fakeWebm(100), { durationS: 90 }))).toBe("upload_limit");
    await env.h.db.updateTable("evidence_upload").set({ created_at: new Date(Date.now() - 25 * 3_600_000) }).where("id", "=", up.uploadId).execute();
    expect((await upload(env.h, t, cl.id, fakeWebm(100), { durationS: 90 })).status).toBe(201);
  });

  it("is swept of files nobody recorded, once they are a day old", async () => {
    const [old, fresh] = [randomUUID(), randomUUID()].map((id) => path.join(env.uploadDir, id)) as [string, string];
    for (const f of [old, `${old}.copy`, fresh]) writeFileSync(f, "x");
    writeFileSync(path.join(env.uploadDir, "README"), "x");
    const long = new Date(Date.now() - 2 * 86_400_000);
    for (const f of [old, `${old}.copy`, path.join(env.uploadDir, "README")]) utimesSync(f, long, long);
    await runEvidenceRetention(env.h.ctx, new Date());
    expect([old, `${old}.copy`, fresh, path.join(env.uploadDir, "README")].map((f) => existsSync(f))).toEqual([false, false, true, true]);
  });
});
