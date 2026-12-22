import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import type { BuilderCampaignDto } from "@proba/shared";
import { ALL_ROUTES, call, claim, enroll, errorCode, fakeMp4, fakeWebm, liveCampaign, makeTester, recordAndSubmit, setup, sha256, stepOf, upload, type Tester, type TestEnv, type User } from "./fixtures.js";
import { campaignRoutes } from "../src/http/routes/campaigns.js";
import { testerRoutes } from "../src/http/routes/tester.js";
import { evidenceRoutesWith } from "../src/http/routes/evidence.js";
import { reportRoutes } from "../src/http/routes/reports.js";
import { opsRoutes } from "../src/http/routes/ops.js";
import { runEvidenceRetention } from "../src/workers/evidence-retention.js";
import { parseRange } from "../src/services/evidence.js";

const MAX = 64 * 1024;
let env: TestEnv;
let builder: User;
let live: BuilderCampaignDto;
let tester: Tester;

beforeAll(async () => {
  env = await setup({ routes: [campaignRoutes, testerRoutes, evidenceRoutesWith({ maxBytes: MAX }), reportRoutes, opsRoutes], env: { PROBA_DEMO_CLOCK_SPEED: "3600" } });
  builder = await env.h.login("builder");
  live = await liveCampaign(env.h, builder);
  tester = await makeTester(env.h);
  await enroll(env.h, tester, live.id);
});
afterAll(async () => env.close());

async function freshClaim(t: Tester = tester) {
  const fr = stepOf(live, "first_run");
  await env.h.db
    .updateTable("claim")
    .set({ status: "released", starts: 0 })
    .where("status", "<>", "submitted")
    .where("enrollment_id", "in", (eb) => eb.selectFrom("enrollment").select("id").where("tester_id", "=", t.accountId))
    .execute();
  return claim(env.h, t, fr.id);
}

describe("upload", () => {
  it("streams the body to disk, hashes it and records the declared duration", async () => {
    const c = await freshClaim();
    const data = fakeWebm(40_000);
    const res = await upload(env.h, tester, c.id, data, { mime: "video/webm;codecs=vp9,opus", durationS: 75.5 });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ sha256: sha256(data), bytes: data.length, durationS: 75.5 });
    const file = path.join(env.uploadDir, res.body.uploadId);
    expect(statSync(file).size).toBe(data.length);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const row = await env.h.db.selectFrom("evidence_upload").selectAll().where("id", "=", res.body.uploadId).executeTakeFirstOrThrow();
    expect(row).toMatchObject({ claim_id: c.id, sha256: sha256(data), mime: "video/webm", duration_s: "75.50" });
  });

  it("rejects unsupported types, bad durations and empty bodies", async () => {
    const c = await freshClaim();
    const png = await upload(env.h, tester, c.id, fakeWebm(100), { mime: "application/pdf" });
    expect(png.status).toBe(415);
    expect(errorCode(png)).toBe("unsupported_type");
    expect(errorCode(await upload(env.h, tester, c.id, fakeWebm(100), { durationS: -3 }))).toBe("bad_duration");
    expect(errorCode(await upload(env.h, tester, c.id, Buffer.alloc(0)))).toBe("empty_upload");
  });

  it("enforces the size cap from Content-Length and while streaming, leaving no partial file", async () => {
    const c = await freshClaim();
    const declared = await upload(env.h, tester, c.id, fakeWebm(MAX + 1));
    expect(declared.status).toBe(413);
    expect(errorCode(declared)).toBe("too_large");
    const chunks = Array.from({ length: 20 }, () => randomBytes(8 * 1024));
    const streamed = await call(env.h, "POST", `/api/claims/${c.id}/evidence`, {
      user: tester,
      headers: { "content-type": "video/mp4" },
      payload: Readable.from(chunks),
    });
    expect(streamed.status).toBe(413);
    expect(readdirSync(env.uploadDir).filter((f) => f.endsWith(".part"))).toEqual([]);
  });

  it("accepts uploads only on the tester's own active recording claim", async () => {
    const c = await freshClaim();
    const other = await makeTester(env.h);
    await enroll(env.h, other, live.id);
    expect((await upload(env.h, other, c.id, fakeWebm(10))).status).toBe(404);
    expect((await upload(env.h, builder as Tester, c.id, fakeWebm(10))).status).toBe(403);
    // A day after the time ran out, not even late work is taken.
    await env.h.db.updateTable("claim").set({ expires_at: new Date(Date.now() - 86_401_000) }).where("id", "=", c.id).execute();
    expect(errorCode(await upload(env.h, tester, c.id, fakeWebm(10)))).toBe("claim_not_active");
  });

  it("caps uploads per claim", async () => {
    const c = await freshClaim();
    for (let i = 0; i < 5; i++) expect((await upload(env.h, tester, c.id, fakeWebm(64))).status).toBe(201);
    expect(errorCode(await upload(env.h, tester, c.id, fakeWebm(64)))).toBe("too_many_uploads");
  });
});

describe("playback", () => {
  let uploadId: string;
  let data: Buffer;

  beforeAll(async () => {
    const c = await freshClaim();
    data = fakeMp4(10_000);
    uploadId = (await upload(env.h, tester, c.id, data, { mime: "video/mp4" })).body.uploadId;
  });

  it("lets the builder, the tester and operators play it, and no one else", async () => {
    const op = await env.h.login("operator");
    for (const u of [builder, tester, op]) {
      const res = await call(env.h, "GET", `/api/evidence/${uploadId}`, { user: u });
      expect(res.status).toBe(200);
      expect(res.headers["content-type"]).toBe("video/mp4");
      expect(res.headers["accept-ranges"]).toBe("bytes");
      expect(res.headers["cache-control"]).toBe("private, no-store");
      expect(Buffer.from(res.raw, "binary").length).toBeGreaterThan(0);
    }
    const otherTester = await makeTester(env.h);
    const otherBuilder = await env.h.login("builder");
    expect((await call(env.h, "GET", `/api/evidence/${uploadId}`, { user: otherTester })).status).toBe(403);
    expect((await call(env.h, "GET", `/api/evidence/${uploadId}`, { user: otherBuilder })).status).toBe(403);
    expect((await call(env.h, "GET", `/api/evidence/${uploadId}`)).status).toBe(401);
    expect((await call(env.h, "GET", `/api/evidence/00000000-0000-4000-8000-0000000000aa`, { user: builder })).status).toBe(404);
  });

  it("serves byte ranges", async () => {
    const get = (range: string) => env.h.app.inject({ method: "GET", url: `/api/evidence/${uploadId}`, headers: { cookie: builder.cookie, range } });
    const first = await get("bytes=0-99");
    expect(first.statusCode).toBe(206);
    expect(first.headers["content-range"]).toBe(`bytes 0-99/${data.length}`);
    expect(first.rawPayload.equals(data.subarray(0, 100))).toBe(true);
    const open = await get("bytes=9000-");
    expect(open.statusCode).toBe(206);
    expect(open.rawPayload.equals(data.subarray(9000))).toBe(true);
    const suffix = await get("bytes=-50");
    expect(suffix.headers["content-range"]).toBe(`bytes ${data.length - 50}-${data.length - 1}/${data.length}`);
    expect(suffix.rawPayload.equals(data.subarray(data.length - 50))).toBe(true);
    const beyond = await get(`bytes=${data.length}-`);
    expect(beyond.statusCode).toBe(416);
    expect(beyond.headers["content-range"]).toBe(`bytes */${data.length}`);
    const full = await env.h.app.inject({ method: "GET", url: `/api/evidence/${uploadId}`, headers: { cookie: builder.cookie } });
    expect(full.statusCode).toBe(200);
    expect(full.headers["content-length"]).toBe(String(data.length));
    expect(full.rawPayload.equals(data)).toBe(true);
  });

  it("parses ranges strictly", () => {
    expect(parseRange(undefined, 10)).toBeNull();
    expect(parseRange("bytes=0-1,4-5", 10)).toBeNull();
    expect(parseRange("items=0-1", 10)).toBeNull();
    expect(parseRange("bytes=5-2", 10)).toBe("invalid");
    expect(parseRange("bytes=-", 10)).toBe("invalid");
    expect(parseRange("bytes=-0", 10)).toBe("invalid");
    expect(parseRange("bytes=2-100", 10)).toEqual({ start: 2, end: 9 });
    expect(parseRange("bytes=-100", 10)).toEqual({ start: 0, end: 9 });
  });
});

describe("deletion and retention", () => {
  it("deletes one recording on an operator's request and keeps its hash", async () => {
    const t = await makeTester(env.h);
    await enroll(env.h, t, live.id);
    const r = await recordAndSubmit(env.h, t, live, stepOf(live, "first_run"), { durationS: 90 });
    const id = r.upload.uploadId;
    expect((await call(env.h, "DELETE", `/api/ops/evidence/${id}`, { user: builder })).status).toBe(403);
    const op = await env.h.login("operator");
    const res = await call<{ deleted: boolean }>(env.h, "DELETE", `/api/ops/evidence/${id}`, { user: op });
    expect(res.body.deleted).toBe(true);
    expect((await call<{ deleted: boolean }>(env.h, "DELETE", `/api/ops/evidence/${id}`, { user: op })).body.deleted).toBe(false);
    expect(existsSync(path.join(env.uploadDir, id))).toBe(false);
    const row = await env.h.db.selectFrom("evidence_upload").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
    expect(row.deleted_at).not.toBeNull();
    expect(row.sha256).toBe(r.upload.sha256);
    const play = await call(env.h, "GET", `/api/evidence/${id}`, { user: builder });
    expect(play.status).toBe(410);
    expect(errorCode(play)).toBe("evidence_deleted");
    const queue = await call<{ submissions: Array<{ id: string; evidenceUrl: string | null; evidenceSha256: string }> }>(env.h, "GET", `/api/campaigns/${live.id}/review-queue`, { user: builder });
    const s = queue.body.submissions.find((x) => x.id === r.res.body.id)!;
    expect(s.evidenceUrl).toBeNull();
    expect(s.evidenceSha256).toBe(r.upload.sha256);
    const ev = await env.h.db.selectFrom("ledger_event").selectAll().where("type", "=", "evidence.deleted").where("ref_id", "=", r.res.body.id).executeTakeFirst();
    expect(ev?.data).toMatchObject({ reason: "request", sha256: r.upload.sha256 });
  });

  it("deletes recordings 30 real days after close (never on the demo clock), and abandoned uploads after a day", async () => {
    const demoOld = await liveCampaign(env.h, builder, { demoClock: true });
    const demoRecent = await liveCampaign(env.h, builder, { demoClock: true });
    const t = await makeTester(env.h);
    await enroll(env.h, t, demoOld.id);
    await enroll(env.h, t, demoRecent.id);
    await enroll(env.h, t, live.id);
    const now = new Date();
    const oldClaim = await claim(env.h, t, stepOf(demoOld, "first_run").id);
    const oldUp = (await upload(env.h, t, oldClaim.id, fakeWebm(500))).body;
    const recentClaim = await claim(env.h, t, stepOf(demoRecent, "first_run").id);
    const recentUp = (await upload(env.h, t, recentClaim.id, fakeWebm(500))).body;
    // Retention is privacy policy, so it is 30 real days even for demo-clock campaigns.
    await env.h.db.updateTable("campaign").set({ status: "closed", closed_at: new Date(now.getTime() - 30 * 86_400_000 - 1000) }).where("id", "=", demoOld.id).execute();
    await env.h.db.updateTable("campaign").set({ status: "closed", closed_at: new Date(now.getTime() - 721_000) }).where("id", "=", demoRecent.id).execute();
    // An abandoned upload on the main campaign: claim expired, never submitted, two days old.
    const orphanClaim = await freshClaim(t);
    const orphan = (await upload(env.h, t, orphanClaim.id, fakeWebm(300))).body;
    await env.h.db.updateTable("claim").set({ status: "expired", expires_at: new Date(now.getTime() - 86_400_000) }).where("id", "=", orphanClaim.id).execute();
    await env.h.db.updateTable("evidence_upload").set({ created_at: new Date(now.getTime() - 2 * 86_400_000) }).where("id", "=", orphan.uploadId).execute();
    // The same, but its time ran out an hour ago, so the tester can still hand it in late.
    const slow = await makeTester(env.h);
    await enroll(env.h, slow, live.id);
    const lateClaim = await freshClaim(slow);
    const lateUp = (await upload(env.h, slow, lateClaim.id, fakeWebm(300))).body;
    await env.h.db.updateTable("claim").set({ status: "expired", expires_at: new Date(now.getTime() - 3_600_000) }).where("id", "=", lateClaim.id).execute();
    await env.h.db.updateTable("evidence_upload").set({ created_at: new Date(now.getTime() - 2 * 86_400_000) }).where("id", "=", lateUp.uploadId).execute();

    const res = await runEvidenceRetention(env.h.ctx, now);
    expect(res.retention).toBeGreaterThanOrEqual(1);
    expect(res.orphans).toBeGreaterThanOrEqual(1);
    const deleted = async (id: string) => (await env.h.db.selectFrom("evidence_upload").select("deleted_at").where("id", "=", id).executeTakeFirstOrThrow()).deleted_at !== null;
    expect(await deleted(oldUp.uploadId)).toBe(true);
    expect(existsSync(path.join(env.uploadDir, oldUp.uploadId))).toBe(false);
    expect(await deleted(recentUp.uploadId)).toBe(false);
    expect(existsSync(path.join(env.uploadDir, recentUp.uploadId))).toBe(true);
    expect(await deleted(orphan.uploadId)).toBe(true);
    expect(await deleted(lateUp.uploadId)).toBe(false);
  });
});

describe("default upload route", () => {
  let real: TestEnv;
  beforeAll(async () => {
    real = await setup({ routes: ALL_ROUTES });
  });
  afterAll(async () => real.close());

  it("accepts recordings far above the 1 MB JSON body limit", async () => {
    const b = await real.h.login("builder");
    const c = await liveCampaign(real.h, b);
    const t = await makeTester(real.h);
    await enroll(real.h, t, c.id);
    const cl = await claim(real.h, t, stepOf(c, "first_run").id);
    const data = fakeWebm(3 * 1024 * 1024);
    const res = await upload(real.h, t, cl.id, data, { mime: "video/webm;codecs=vp9,opus", durationS: 90 });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ bytes: data.length, sha256: sha256(data) });
    const streamed = await call(real.h, "POST", `/api/claims/${cl.id}/evidence`, {
      user: t,
      headers: { "content-type": "video/mp4" },
      payload: Readable.from([fakeMp4(1024), ...Array.from({ length: 24 }, () => randomBytes(128 * 1024))]),
    });
    expect(streamed.status).toBe(201);
  });
});
