/** Findings: what testers wrote, what a builder marked in their recordings, and who may read it. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MAX_MARKS, customEvidenceSha256, type BuilderCampaignDto, type FindingsDto, type MarkDto, type ReportDto, type StepInput, type SubmissionDetailDto } from "@proba/shared";
import { BUG_FORM, call, claim, enroll, errorCode, fakeWebm, liveCampaign, makeTester, recordAndSubmit, setup, stepOf, testerInvoice, upload, type TestEnv, type Tester, type User } from "./fixtures.js";

let env: TestEnv;
let builder: User;
beforeAll(async () => {
  env = await setup();
  builder = await env.h.login("builder");
});
afterAll(async () => env.close());

const findings = async (c: { id: string }, u: User = builder) => (await call<FindingsDto>(env.h, "GET", `/api/campaigns/${c.id}/findings`, { user: u })).body.findings;
const mark = (submissionId: string, body: unknown, u: User = builder) => call<MarkDto>(env.h, "POST", `/api/submissions/${submissionId}/marks`, { user: u, body });
const decide = (id: string, how: "approve" | "reject", body: unknown = {}) => call(env.h, "POST", `/api/submissions/${id}/${how}`, { user: builder, body });
async function joined(c: { id: string }, name?: string): Promise<Tester> {
  const t = await makeTester(env.h, name);
  await enroll(env.h, t, c.id);
  return t;
}

describe("the findings page", () => {
  it("has every bug with how often it was reproduced, and leaves rejected ones out", async () => {
    const c = await liveCampaign(env.h, builder, { template: "bug_bash", testers: 5 });
    const [a, b, d] = [await joined(c, "Amina"), await joined(c), await joined(c)];
    const bug = await recordAndSubmit(env.h, a, c, stepOf(c, "bug_report"), { form: BUG_FORM });
    const bad = await recordAndSubmit(env.h, b, c, stepOf(c, "bug_report"), { form: { ...BUG_FORM, title: "Not a bug" } });
    expect((await decide(bad.res.body.id, "reject", { reason: "low_effort" })).status).toBe(200);
    await recordAndSubmit(env.h, d, c, stepOf(c, "reproduction"), { occurrenceKey: bug.res.body.id, form: { reproduced: true, notes: "Also with two items" } });
    expect((await decide(bug.res.body.id, "approve")).status).toBe(200);

    const list = await findings(c);
    expect(list.map((f) => [f.kind, f.title ?? f.text])).toEqual([
      ["note", "Also with two items"],
      ["bug", BUG_FORM.title],
    ]);
    const report = (await call<ReportDto>(env.h, "GET", `/api/campaigns/${c.id}/report`)).body;
    expect(list[1]).toMatchObject({ status: "approved", testerName: "Amina", tester: report.rows.find((r) => r.submissionId === bug.res.body.id)!.tester, recording: true, bug: { steps: BUG_FORM.steps, device: BUG_FORM.device, severity: "medium", reproduced: 1, notReproduced: 0 } });
  });

  it("has free answers and notes, and no checked answers", async () => {
    const step: StepInput = {
      kind: "custom",
      title: "First look",
      instructions: "Open the app and look around for a minute.",
      priceUsd: 0.5,
      maxPerTester: 1,
      custom: {
        proofs: [
          { id: "p1", type: "text", label: "What was unclear?", format: "free" },
          { id: "p2", type: "text", label: "Your account name", format: "email" },
        ],
        doneRule: "Two sentences about the first screen.",
        review: "builder",
        reviewWindowS: 86_400,
        claimWindowS: 7200,
        device: "any",
        daily: false,
      },
    };
    const c = await liveCampaign(env.h, builder, { template: "custom", testers: 3, steps: [step] });
    const t = await joined(c);
    const k = await claim(env.h, t, c.steps[0]!.id);
    const texts = { p1: "The price on the second screen.", p2: "amina@example.com" };
    const sha = await customEvidenceSha256(k.id, [{ id: "p1", type: "text", value: texts.p1 }, { id: "p2", type: "text", value: texts.p2 }]);
    const s = await call(env.h, "POST", `/api/claims/${k.id}/submit`, { user: t, body: { evidenceSha256: sha, payoutInvoice: testerInvoice(t, c.id, k.id, sha, BigInt(c.steps[0]!.payoutShannons)).invoice, proofs: [{ id: "p1", text: texts.p1 }, { id: "p2", text: texts.p2 }], form: { note: "Nice colours." } } });
    expect(s.status, s.raw).toBe(201);
    const list = await findings(c);
    expect(list.map((f) => [f.kind, f.title, f.text, f.status, f.recording]).sort()).toEqual([
      ["answer", "What was unclear?", texts.p1, "pending_review", false],
      ["note", null, "Nice colours.", "pending_review", false],
    ]);
    expect(JSON.stringify(list)).not.toContain("amina@example.com");
  });
});

describe("moments marked in a recording", () => {
  let c: BuilderCampaignDto;
  let t: Tester;
  let sub: SubmissionDetailDto;
  let uploadId: string;
  beforeAll(async () => {
    c = await liveCampaign(env.h, builder, { testers: 5 });
    t = await joined(c);
    const r = await recordAndSubmit(env.h, t, c, stepOf(c, "first_run"), { durationS: 90 });
    [sub, uploadId] = [r.res.body, r.upload.uploadId];
  });

  it("are kept with their second and note, also when the work is rejected, and can be removed", async () => {
    const m = await mark(sub.id, { uploadId, atS: 41.26, note: "  Taps the logo twice " });
    expect([m.status, m.body]).toEqual([201, expect.objectContaining({ submissionId: sub.id, uploadId, atS: 41.3, note: "Taps the logo twice" })]);
    expect((await decide(sub.id, "reject", { reason: "low_effort" })).status).toBe(200);
    expect(await findings(c)).toEqual([expect.objectContaining({ id: m.body.id, kind: "mark", text: "Taps the logo twice", status: "rejected", mark: { id: m.body.id, uploadId, atS: 41.3 } })]);
    const all = await call<{ marks: MarkDto[] }>(env.h, "GET", `/api/campaigns/${c.id}/marks`, { user: builder });
    expect(all.body.marks).toEqual([m.body]);
    const del = () => call(env.h, "DELETE", `/api/submissions/${sub.id}/marks/${m.body.id}`, { user: builder });
    expect([(await del()).status, (await del()).status]).toEqual([204, 404]);
    expect(await findings(c)).toEqual([]);
  });

  it("belong to a recording of that submission, inside its length", async () => {
    const other = await joined(c);
    const theirs = await recordAndSubmit(env.h, other, c, stepOf(c, "first_run"), { durationS: 60 });
    const loose = await upload(env.h, other, (await claim(env.h, other, stepOf(c, "think_aloud").id)).id, fakeWebm(2048), { durationS: 400 });
    for (const id of [theirs.upload.uploadId, loose.body.uploadId]) expect(errorCode(await mark(sub.id, { uploadId: id, atS: 3, note: "x" }))).toBe("no_recording");
    expect(errorCode(await mark(sub.id, { uploadId, atS: 92, note: "x" }))).toBe("past_the_end");
    expect((await mark(sub.id, { uploadId, atS: 90.6, note: "The end" })).status).toBe(201);
    for (const bad of [{ atS: -1 }, { note: " " }, { note: "x".repeat(301) }, { uploadId: "nothing" }]) expect((await mark(sub.id, { uploadId, atS: 1, note: "x", ...bad })).status).toBe(400);
    for (let i = 1; i < MAX_MARKS; i++) await mark(sub.id, { uploadId, atS: i, note: `m${i}` });
    expect(errorCode(await mark(sub.id, { uploadId, atS: 1, note: "one more" }))).toBe("too_many_marks");
  });

  it("stay when the recording is deleted, and no new one can be made", async () => {
    const n = (await findings(c)).filter((f) => f.kind === "mark").length;
    await env.h.db.updateTable("evidence_upload").set({ deleted_at: new Date(), deleted_reason: "retention" }).where("id", "=", uploadId).execute();
    expect(errorCode(await mark(sub.id, { uploadId, atS: 1, note: "x" }))).toBe("recording_deleted");
    const left = (await findings(c)).filter((f) => f.kind === "mark");
    expect([left.length, left.some((f) => f.recording)]).toEqual([n, false]);
  });

  it("are the builder's alone, like the page", async () => {
    const rival = await env.h.login("builder");
    for (const u of [rival, t]) {
      expect((await call(env.h, "GET", `/api/campaigns/${c.id}/findings`, { user: u })).status).toBe(403);
      expect((await call(env.h, "GET", `/api/campaigns/${c.id}/marks`, { user: u })).status).toBe(403);
      expect((await mark(sub.id, { uploadId, atS: 1, note: "x" }, u)).status).toBe(403);
      expect((await call(env.h, "DELETE", `/api/submissions/${sub.id}/marks/${sub.id}`, { user: u })).status).toBe(403);
    }
    expect((await call(env.h, "GET", `/api/campaigns/${c.id}/findings`)).status).toBe(401);
    const mine = await call(env.h, "GET", "/api/me/submissions", { user: t });
    expect(mine.raw).toContain(sub.id);
    expect(mine.raw).not.toContain("The end");
    expect((await call(env.h, "GET", `/api/campaigns/${c.id}/report`)).raw).not.toContain("The end");
  });
});
