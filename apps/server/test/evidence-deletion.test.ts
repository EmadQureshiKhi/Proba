/**
 * Deleting a recording on request: the operator's lookup by evidence hash and delete, and a tester deleting their
 * own recording once the step is decided. The hash always stays on the report and ledger.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import type { BuilderCampaignDto, DeleteRecordingDto, OpsEvidenceDto, ReportDto, SubmissionDetailDto } from "@proba/shared";
import { BUG_FORM, call, enroll, errorCode, fakeWebm, liveCampaign, makeTester, recordAndSubmit, setup, sha256, stepOf, type Tester, type TestEnv, type User } from "./fixtures.js";

let env: TestEnv;
let operator: User;
let builder: User;
let live: BuilderCampaignDto;

beforeAll(async () => {
  env = await setup();
  operator = await env.h.login("operator");
  builder = await env.h.login("builder");
  live = await liveCampaign(env.h, builder, { testers: 50 });
});
afterAll(async () => env.close());

async function tester(): Promise<Tester> {
  const t = await makeTester(env.h);
  await enroll(env.h, t, live.id);
  return t;
}

const firstRun = (t: Tester, data?: Buffer) => recordAndSubmit(env.h, t, live, stepOf(live, "first_run"), { durationS: 90, data });
const thinkAloud = (t: Tester) => recordAndSubmit(env.h, t, live, stepOf(live, "think_aloud"), { durationS: 400 });
const lookup = (hash: string, user: User = operator) => call<{ recordings: OpsEvidenceDto[] }>(env.h, "GET", `/api/ops/evidence?sha256=${encodeURIComponent(hash)}`, { user });
const opsDelete = (uploadId: string, user: User = operator) => call<{ deleted: boolean; recording: OpsEvidenceDto }>(env.h, "DELETE", `/api/ops/evidence/${uploadId}`, { user });
const ownDelete = (submissionId: string, user: User) => call<DeleteRecordingDto>(env.h, "DELETE", `/api/me/submissions/${submissionId}/recording`, { user });
const approve = (id: string) => call(env.h, "POST", `/api/submissions/${id}/approve`, { user: builder });
const reject = (id: string) => call(env.h, "POST", `/api/submissions/${id}/reject`, { user: builder, body: { reason: "low_effort" } });
const appeal = (id: string, t: Tester) => call<SubmissionDetailDto>(env.h, "POST", `/api/submissions/${id}/appeal`, { user: t, body: { note: "Please watch it again." } });
const reportRow = async (submissionId: string) => (await call<ReportDto>(env.h, "GET", `/api/campaigns/${live.id}/report`)).body.rows.find((r) => r.submissionId === submissionId)!;
const ledger = (type: string, refId: string) => env.h.db.selectFrom("ledger_event").selectAll().where("type", "=", type).where("ref_id", "=", refId).execute();
const stored = (uploadId: string) => existsSync(path.join(env.uploadDir, uploadId));

describe("operator lookup by evidence hash", () => {
  it("is operator-only", async () => {
    const hash = "a".repeat(64);
    expect((await call(env.h, "GET", `/api/ops/evidence?sha256=${hash}`)).status).toBe(401);
    expect((await lookup(hash, builder)).status).toBe(403);
    expect((await lookup(hash, await env.h.login("tester"))).status).toBe(403);
  });

  it("refuses a malformed hash and answers 404 for an unknown one", async () => {
    for (const bad of ["", "xyz", "a".repeat(63), "g".repeat(64)]) {
      const res = await lookup(bad);
      expect(res.status).toBe(400);
      expect(errorCode(res)).toBe("invalid_hash");
    }
    const unknown = await lookup("b".repeat(64));
    expect(unknown.status).toBe(404);
    expect(errorCode(unknown)).toBe("not_found");
  });

  it("describes the recording as the public report names it, and accepts the hash as testers copy it", async () => {
    const t = await tester();
    const r = await firstRun(t);
    for (const form of [r.upload.sha256, ` ${r.upload.sha256.toUpperCase()} `, `0x${r.upload.sha256}`]) {
      const res = await lookup(form);
      expect(res.status).toBe(200);
      expect(res.body.recordings).toHaveLength(1);
    }
    const [rec] = (await lookup(r.upload.sha256)).body.recordings;
    expect(rec).toMatchObject({
      uploadId: r.upload.uploadId,
      sha256: r.upload.sha256,
      campaignId: live.id,
      campaignTitle: live.title,
      stepTitle: stepOf(live, "first_run").title,
      stepKind: "first_run",
      tester: (await reportRow(r.res.body.id)).tester,
      submissionId: r.res.body.id,
      submittedAt: r.res.body.createdAt,
      submissionStatus: "pending_review",
      underReview: true,
      deletedAt: null,
      deletedReason: null,
    });
    expect(rec!.tester).toMatch(/^Tester [0-9a-f]{4,}$/);
  });

  it("lists every recording that shares a hash (a rejected duplicate) with its own tester", async () => {
    const data = fakeWebm(3000);
    const [a, b] = [await tester(), await tester()];
    const first = await firstRun(a, data);
    const dup = await firstRun(b, data);
    expect(dup.res.body).toMatchObject({ status: "rejected", reasonCode: "duplicate_evidence" });
    const res = await lookup(sha256(data));
    expect(res.body.recordings.map((x) => x.submissionId)).toEqual([first.res.body.id, dup.res.body.id]);
    expect(res.body.recordings.map((x) => x.underReview)).toEqual([true, false]);
    expect(new Set(res.body.recordings.map((x) => x.tester)).size).toBe(2);
  });

  it("says so when the hash belongs to a step without a recording", async () => {
    const t = await tester();
    const r = await firstRun(t);
    // As a payment or daily-open submission: a hash and no upload.
    const hash = sha256(randomBytes(32));
    await env.h.db.updateTable("evidence_upload").set({ submission_id: null }).where("submission_id", "=", r.res.body.id).execute();
    await env.h.db.updateTable("submission").set({ evidence_upload_id: null, evidence_sha256: hash }).where("id", "=", r.res.body.id).execute();
    const res = await lookup(hash);
    expect(res.status).toBe(404);
    expect((res.body as unknown as { error: { message: string } }).error.message).toContain("without a recording");
  });
});

describe("operator delete", () => {
  it("is operator-only and 404s an unknown recording", async () => {
    const t = await tester();
    const r = await firstRun(t);
    expect((await opsDelete(r.upload.uploadId, builder)).status).toBe(403);
    expect((await opsDelete(r.upload.uploadId, t)).status).toBe(403);
    expect((await opsDelete("00000000-0000-4000-8000-0000000000ab")).status).toBe(404);
    expect(stored(r.upload.uploadId)).toBe(true);
  });

  it("deletes once, writes the ledger, keeps the hash on the report and shows the deleted state everywhere", async () => {
    const t = await tester();
    const r = await firstRun(t);
    await approve(r.res.body.id);
    const res = await opsDelete(r.upload.uploadId);
    expect(res.status).toBe(200);
    expect(res.body.deleted).toBe(true);
    expect(res.body.recording).toMatchObject({ uploadId: r.upload.uploadId, deletedReason: "request" });
    expect(res.body.recording.deletedAt).not.toBeNull();
    expect(stored(r.upload.uploadId)).toBe(false);
    // Repeating is a no-op.
    const again = await opsDelete(r.upload.uploadId);
    expect(again.status).toBe(200);
    expect(again.body.deleted).toBe(false);
    expect((await ledger("evidence.deleted", r.res.body.id)).map((e) => e.data)).toEqual([{ sha256: r.upload.sha256, reason: "request", requestedBy: "operator" }]);
    expect(await ledger("evidence.deleted_on_request", r.upload.uploadId)).toHaveLength(1);
    // Still found by its hash, now marked deleted.
    expect((await lookup(r.upload.sha256)).body.recordings[0]).toMatchObject({ deletedReason: "request", deletedAt: res.body.recording.deletedAt });
    expect((await reportRow(r.res.body.id)).evidenceSha256).toBe(r.upload.sha256);
    const queue = await call<{ submissions: SubmissionDetailDto[] }>(env.h, "GET", `/api/campaigns/${live.id}/review-queue`, { user: builder });
    const s = queue.body.submissions.find((x) => x.id === r.res.body.id)!;
    expect(s).toMatchObject({ evidenceUrl: null, evidenceSha256: r.upload.sha256, evidenceDeleted: { at: res.body.recording.deletedAt, reason: "request" } });
    // A tester asking again later learns it is already gone.
    const own = await ownDelete(r.res.body.id, t);
    expect(own.status).toBe(200);
    expect(own.body.deleted).toBe(false);
  });
});

describe("tester deletes their own recording", () => {
  it("only for their own submission, and only as a tester", async () => {
    const [a, b] = [await tester(), await tester()];
    const r = await firstRun(a);
    await approve(r.res.body.id);
    expect((await ownDelete(r.res.body.id, b)).status).toBe(404);
    expect((await ownDelete(r.res.body.id, builder)).status).toBe(403);
    expect((await ownDelete(r.res.body.id, operator)).status).toBe(404);
    expect((await ownDelete("00000000-0000-4000-8000-0000000000ab", a)).status).toBe(404);
    expect(stored(r.upload.uploadId)).toBe(true);
  });

  it("is refused while the step is in review", async () => {
    const t = await tester();
    const r = await firstRun(t);
    const res = await ownDelete(r.res.body.id, t);
    expect(res.status).toBe(409);
    expect(errorCode(res)).toBe("in_review");
    expect(stored(r.upload.uploadId)).toBe(true);
  });

  it("deletes an approved step's recording once, with a ledger event, and the hash stays on the report", async () => {
    const t = await tester();
    const r = await firstRun(t);
    await approve(r.res.body.id);
    const res = await ownDelete(r.res.body.id, t);
    expect(res.status).toBe(200);
    expect(res.body.deleted).toBe(true);
    expect(res.body.submission).toMatchObject({ id: r.res.body.id, status: "approved", evidenceUrl: null, evidenceSha256: r.upload.sha256, evidenceDeleted: { reason: "request" } });
    expect(stored(r.upload.uploadId)).toBe(false);
    expect((await call(env.h, "GET", `/api/evidence/${r.upload.uploadId}`, { user: builder })).status).toBe(410);
    const again = await ownDelete(r.res.body.id, t);
    expect(again.status).toBe(200);
    expect(again.body.deleted).toBe(false);
    expect((await ledger("evidence.deleted", r.res.body.id)).map((e) => e.data)).toEqual([{ sha256: r.upload.sha256, reason: "request", requestedBy: "tester" }]);
    expect((await reportRow(r.res.body.id)).evidenceSha256).toBe(r.upload.sha256);
    const mine = await call<{ submissions: SubmissionDetailDto[] }>(env.h, "GET", "/api/me/submissions", { user: t });
    expect(mine.body.submissions.find((s) => s.id === r.res.body.id)?.evidenceDeleted?.reason).toBe("request");
  });

  it("deletes a rejected think-aloud's recording, after which the operator appeal is refused", async () => {
    const t = await tester();
    const r = await thinkAloud(t);
    await reject(r.res.body.id);
    expect((await ownDelete(r.res.body.id, t)).body.deleted).toBe(true);
    const res = await appeal(r.res.body.id, t);
    expect(res.status).toBe(409);
    expect(errorCode(res)).toBe("evidence_deleted");
  });

  it("sets nothing aside for an appeal any more once an operator deleted the recording", async () => {
    const t = await tester();
    const r = await thinkAloud(t);
    await reject(r.res.body.id);
    const until = async () => (await env.h.db.selectFrom("submission").select("appeal_until").where("id", "=", r.res.body.id).executeTakeFirstOrThrow()).appeal_until;
    expect(await until()).not.toBeNull();
    expect((await opsDelete(r.upload.uploadId)).body.deleted).toBe(true);
    expect(await until()).toBeNull();
  });

  it("still lets a deleted bug report's rejection be appealed: a reproduction needs only the report", async () => {
    const bugs = await liveCampaign(env.h, builder, { template: "bug_bash", testers: 10 });
    const t = await makeTester(env.h);
    await enroll(env.h, t, bugs.id);
    const r = await recordAndSubmit(env.h, t, bugs, stepOf(bugs, "bug_report"), { form: BUG_FORM, durationS: 30 });
    await reject(r.res.body.id);
    expect((await ownDelete(r.res.body.id, t)).body.deleted).toBe(true);
    const res = await appeal(r.res.body.id, t);
    expect(res.status).toBe(201);
    expect(res.body.appeal?.route).toBe("reproduction");
  });

  it("is refused while an appeal is open, and allowed once the appeal is decided", async () => {
    const t = await tester();
    const r = await thinkAloud(t);
    await reject(r.res.body.id);
    expect((await appeal(r.res.body.id, t)).status).toBe(201);
    const refused = await ownDelete(r.res.body.id, t);
    expect(refused.status).toBe(409);
    expect(errorCode(refused)).toBe("appeal_open");
    expect((await lookup(r.upload.sha256)).body.recordings[0]).toMatchObject({ submissionStatus: "appealed", underReview: true });
    const a = await env.h.db.selectFrom("appeal").select("id").where("submission_id", "=", r.res.body.id).executeTakeFirstOrThrow();
    expect((await call(env.h, "POST", `/api/ops/appeals/${a.id}/decide`, { user: operator, body: { decision: "uphold" } })).status).toBe(200);
    const res = await ownDelete(r.res.body.id, t);
    expect(res.status).toBe(200);
    expect(res.body.deleted).toBe(true);
    expect(res.body.submission.appeal?.status).toBe("upheld");
  });

  it("answers no_recording for a step without one", async () => {
    const t = await tester();
    const r = await firstRun(t);
    await approve(r.res.body.id);
    await env.h.db.updateTable("evidence_upload").set({ submission_id: null }).where("submission_id", "=", r.res.body.id).execute();
    const res = await ownDelete(r.res.body.id, t);
    expect(res.status).toBe(409);
    expect(errorCode(res)).toBe("no_recording");
  });
});
