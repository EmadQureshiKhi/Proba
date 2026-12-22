/** Custom steps end to end over HTTP: writing them, doing them, every refusal, and who is paid when. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  MAX_WRONG_ANSWERS,
  customEvidenceSha256,
  paymentProofEvidenceSha256,
  type BuilderCampaignDto,
  type ClaimDto,
  type CreateCampaignBody,
  type EvidencePart,
  type ProofConfig,
  type StepDto,
  type StepInput,
  type SubmissionDetailDto,
  type SubmittedProof,
  type TaskFeedDetailDto,
} from "@proba/shared";
import { fakeInvoice, newPreimage } from "../src/fiber/fake-hub.js";
import { SampleMerchant } from "../src/services/merchant.js";
import { mcpRoutes } from "../src/http/routes/mcp.js";
import { runReviewTimeouts } from "../src/workers/review-timeouts.js";
import { ALL_ROUTES, CKB, call, claim, createDraft, enroll, errorCode, fakeWebm, liveCampaign, makeTester, setup, testerInvoice, upload, type Res, type TestEnv, type Tester, type User } from "./fixtures.js";

const APP_NODE = `02${"d".repeat(64)}`;
const HOUR = 3600;

let env: TestEnv;
let builder: User;

beforeAll(async () => {
  env = await setup({ routes: [...ALL_ROUTES, mcpRoutes] });
  env.h.ctx.paymentSteps = new SampleMerchant(env.h.hub, null);
  builder = await env.h.login("builder");
});
afterAll(async () => env.close());

// ---------- Writing steps ----------

type Custom = NonNullable<StepInput["custom"]>;

const text = (patch: Partial<Extract<ProofConfig, { type: "text" }>> = {}): ProofConfig => ({ id: "p1", type: "text", label: "Your order number", format: "free", ...patch });
const recording = (id = "p1", minS = 10, maxS = 60): ProofConfig => ({ id, type: "recording", label: `Recording ${id}`, minS, maxS, voice: false });
const payment = (patch: Partial<Extract<ProofConfig, { type: "payment" }>> = {}): ProofConfig => ({ id: "p1", type: "payment", label: "Pay for one play", requireCode: true, ...patch });

function step(proofs: ProofConfig[], custom: Partial<Custom> = {}, patch: Partial<StepInput> = {}): StepInput {
  return {
    kind: "custom",
    title: "Place an order",
    instructions: "Order anything in the test shop.",
    priceUsd: 0.5,
    maxPerTester: 1,
    custom: { doneRule: "The order page shows a number.", proofs, review: "builder", claimWindowS: 2 * HOUR, reviewWindowS: 24 * HOUR, device: "any", daily: false, ...custom },
    ...patch,
  };
}

const own = (steps: StepInput[], body: Partial<CreateCampaignBody> = {}): Partial<CreateCampaignBody> => ({ template: "custom", testers: 3, steps, ...body });
const live = (steps: StepInput[], body: Partial<CreateCampaignBody> = {}) => liveCampaign(env.h, builder, own(steps, body));
const draftRes = (body: Partial<CreateCampaignBody>) =>
  call<BuilderCampaignDto>(env.h, "POST", "/api/campaigns", { user: builder, body: { title: "Test shop", appUrl: "https://shop.example", testers: 3, demoClock: false, ...body } });

async function joined(c: BuilderCampaignDto): Promise<Tester> {
  const t = await makeTester(env.h);
  await enroll(env.h, t, c.id);
  return t;
}

// ---------- Handing in ----------

function partOf(p: SubmittedProof, config: ProofConfig, hashes: Record<string, string>): EvidencePart {
  if (config.type === "recording" || config.type === "screenshot") return { id: p.id, type: config.type, sha256: (p.uploadIds ?? []).map((id) => hashes[id]!) };
  if (config.type === "payment") return { id: p.id, type: "payment", ...p.payment! };
  if (config.type === "confirm") throw new Error("what an app confirms is tested in app-confirm.test.ts");
  return { id: p.id, type: config.type, value: p.text ?? "" };
}

async function submit(t: Tester, c: BuilderCampaignDto, s: StepDto, claimId: string, proofs: SubmittedProof[], hashes: Record<string, string> = {}, form: Record<string, unknown> = {}): Promise<Res<SubmissionDetailDto>> {
  const parts = proofs.flatMap((p) => {
    const config = s.proofs!.find((x) => x.id === p.id);
    return config ? [partOf(p, config, hashes)] : [];
  });
  const evidenceSha256 = await customEvidenceSha256(claimId, parts);
  const inv = testerInvoice(t, c.id, claimId, evidenceSha256, BigInt(s.payoutShannons));
  return call<SubmissionDetailDto>(env.h, "POST", `/api/claims/${claimId}/submit`, { user: t, body: { evidenceSha256, payoutInvoice: inv.invoice, proofs, form } });
}

async function answer(t: Tester, c: BuilderCampaignDto, value: string, n = 0): Promise<Res<SubmissionDetailDto>> {
  const cl = await claim(env.h, t, c.steps[n]!.id);
  return submit(t, c, c.steps[n]!, cl.id, [{ id: "p1", text: value }]);
}

const message = (r: Res<unknown>) => (r.body as { error?: { message?: string } }).error?.message ?? "";
const decide = (id: string, action: "approve" | "reject", body: Record<string, unknown> = {}) => call<SubmissionDetailDto>(env.h, "POST", `/api/submissions/${id}/${action}`, { user: builder, body });
const paid = async (submissionId: string) => {
  await env.h.payouts.settle();
  return (await env.h.db.selectFrom("payout").select("status").where("submission_id", "=", submissionId).execute()).map((p) => p.status);
};
const feedStep = async (t: Tester, stepId: string) => {
  const r = await call<TaskFeedDetailDto>(env.h, "GET", "/api/me/tasks", { user: t });
  return r.body.campaigns.flatMap((c) => c.steps).find((s) => s.step.id === stepId)!;
};

describe("writing a custom step", () => {
  it("keeps everything the builder chose", async () => {
    const s = step([text({ format: "list", answers: ["blue", "red"] }), recording("p2")], { review: "both", device: "phone", claimWindowS: HOUR, reviewWindowS: 12 * HOUR });
    const d = await createDraft(env.h, builder, own([s], { durationDays: 6 }));
    expect(d.durationDays).toBe(6);
    expect(d.steps[0]).toMatchObject({
      kind: "custom",
      reviewer: "automatic_then_builder",
      disputeRule: "one_appeal_operator",
      timeoutS: 12 * HOUR,
      claimWindowS: HOUR,
      device: "phone",
      daily: false,
      doneRule: "The order page shows a number.",
      proofs: s.custom!.proofs,
    });
  });

  it.each<[string, Partial<CreateCampaignBody>, RegExp]>([
    ["no steps", own([]), /at least one step/i],
    ["a custom step without its rules", own([{ ...step([text()]), custom: undefined }]), /custom step needs/],
    ["custom rules on a built-in step", own([{ ...step([text()]), kind: "first_run" }]), /custom step needs/],
    ["automatic review of a free answer", own([step([text()], { review: "automatic" })]), /cannot check/],
    ["too few single-use codes", own([step([text({ format: "codes", answers: ["AAAA11"] })])]), /needs 3 codes/],
    ["a payment with no app node", own([step([payment()])]), /Fiber node public key/],
    ["a daily step longer than the campaign", own([step([text()], { daily: true }, { maxPerTester: 5 })], { durationDays: 4 }), /runs for 4 days/],
    ["a seed phrase as proof", own([step([text({ label: "Your seed phrase" })])]), /never lets a step ask testers for "seed phrase"/],
    ["a paid review", own([step([text()], { doneRule: "You left a review on the app store." })]), /may reward a rating, a review/],
    ["days and review time that outlast a hold", own([step([text()], { reviewWindowS: 72 * HOUR })], { durationDays: 5 }), /run it for 4 days/],
  ])("refuses %s", async (_what, body, why) => {
    const r = await draftRes(body);
    expect(r.status).toBe(400);
    expect(message(r)).toMatch(why);
  });

  it("allows the longest campaign a hold can carry", async () => {
    for (const [reviewWindowS, days] of [[12 * HOUR, 6], [24 * HOUR, 6], [48 * HOUR, 5], [72 * HOUR, 4]] as const) {
      expect((await draftRes(own([step([text()], { reviewWindowS })], { durationDays: days }))).status).toBe(201);
      expect(errorCode(await draftRes(own([step([text()], { reviewWindowS })], { durationDays: days + 1 })))).toBe("too_long");
    }
  });

  it("holds a template's own days to it only for the review time the builder chose", async () => {
    const bug: StepInput = { kind: "bug_report", title: "Bug", instructions: "Find a bug.", priceUsd: 1, maxPerTester: 1 };
    expect((await draftRes({ template: "validation_pack", steps: [bug, step([text()], { reviewWindowS: 48 * HOUR })] })).status).toBe(201);
    expect(message(await draftRes({ template: "validation_pack", steps: [bug, step([text()], { reviewWindowS: 72 * HOUR })] }))).toMatch(/shorten the review time/);
  });

  it("checks an edited draft as strictly as a new one", async () => {
    const d = await createDraft(env.h, builder, own([step([text({ format: "codes", answers: ["AAAA11", "BBBB22", "CCCC33"] })], { review: "automatic" })]));
    const patch = (body: Record<string, unknown>) => call<BuilderCampaignDto>(env.h, "PATCH", `/api/campaigns/${d.id}`, { user: builder, body });
    // More testers than codes.
    expect(message(await patch({ testers: 4 }))).toMatch(/needs 4 codes/);
    expect((await patch({ testers: 2, durationDays: 2 })).body).toMatchObject({ testerCap: 2, durationDays: 2 });
    expect(errorCode(await patch({ durationDays: 9 }))).toBe("too_long");
  });

  it("follows the app's node when it changes on a draft", async () => {
    const pay: StepInput = { kind: "make_payment", title: "Pay", instructions: "Pay once.", priceUsd: 0.3, maxPerTester: 1 };
    const d = await createDraft(env.h, builder, own([pay], { appNodePubkey: APP_NODE }));
    expect(d.steps[0]).toMatchObject({ reviewer: "automatic", proofs: [{ type: "payment", requireCode: true }] });
    const by = await call<BuilderCampaignDto>(env.h, "PATCH", `/api/campaigns/${d.id}`, { user: builder, body: { steps: [{ ...pay, paymentCode: false }] } });
    expect(by.body.steps[0]).toMatchObject({ reviewer: "automatic_then_builder", timeoutS: 48 * HOUR, disputeRule: "one_appeal_operator", proofs: [{ requireCode: false }] });
  });
});

describe("what testers and the public can see", () => {
  it("never shows accepted answers or codes to anyone but the builder", async () => {
    const secret = ["ZEBRA-77", "OTTER-88", "HERON-99"];
    const c = await live([step([text({ format: "codes", answers: secret })], { review: "automatic" }), step([text({ format: "list", answers: ["MAGENTA"] })], { review: "both" })]);
    expect(JSON.stringify(c)).toContain("ZEBRA-77");
    const t = await joined(c);
    await answer(t, c, "ZEBRA-77");
    const cl = await claim(env.h, t, c.steps[1]!.id);
    await submit(t, c, c.steps[1]!, cl.id, [{ id: "p1", text: "teal" }]);
    const rpc = (name: string) => call(env.h, "POST", "/api/mcp", { headers: { accept: "application/json, text/event-stream" }, body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { slug: c.slug } } } });
    const seen = [
      await call(env.h, "GET", `/api/c/${c.slug}`, {}),
      await call(env.h, "GET", `/api/c/${c.slug}`, { user: t }),
      await call(env.h, "GET", "/api/me/tasks", { user: t }),
      await call(env.h, "GET", `/api/campaigns/${c.id}/report`, {}),
      await call(env.h, "GET", `/api/campaigns/${c.id}/report.csv`, {}),
      await rpc("get_campaign"),
      await rpc("get_public_report"),
    ];
    for (const r of seen) expect(r.status).toBe(200);
    for (const r of seen) for (const s of [...secret.slice(1), "MAGENTA"]) expect(r.raw).not.toContain(s);
    // The code this tester used is theirs to see, and nobody else's.
    for (const i of [0, 3, 4, 5, 6]) expect(seen[i]!.raw).not.toMatch(/zebra-77/i);
  });
});

describe("written answers", () => {
  it("go to the builder, who approves or rejects, with one appeal", async () => {
    const c = await live([step([text()])]);
    const [a, b] = [await joined(c), await joined(c)];
    // Two people may give the same answer.
    const ra = await answer(a, c, "  Order 4411 ");
    const rb = await answer(b, c, "Order 4411");
    expect([ra.status, rb.status]).toEqual([201, 201]);
    expect(ra.body).toMatchObject({ status: "pending_review", doneRule: "The order page shows a number.", proofs: [{ id: "p1", type: "text", label: "Your order number", text: "Order 4411", checks: [] }] });
    expect(ra.body.reviewDueAt).not.toBeNull();
    await decide(ra.body.id, "approve");
    expect(await paid(ra.body.id)).toEqual(["paid"]);
    await decide(rb.body.id, "reject", { reason: "step_not_completed" });
    const appeal = await call<SubmissionDetailDto>(env.h, "POST", `/api/submissions/${rb.body.id}/appeal`, { user: b, body: { note: "It shows." } });
    expect(appeal.status).toBeLessThan(300);
    expect(appeal.body.appeal?.route).toBe("operator");
  });

  it("are paid when the builder does not decide in time", async () => {
    const c = await live([step([text()], { reviewWindowS: 12 * HOUR })]);
    const r = await answer(await joined(c), c, "Order 1");
    const due = new Date(r.body.reviewDueAt!).getTime();
    expect(Math.abs(due - Date.now() - 12 * HOUR * 1000)).toBeLessThan(60_000);
    await runReviewTimeouts(env.h.ctx, new Date(due + 1000));
    expect(await paid(r.body.id)).toEqual(["paid"]);
  });

  it("with a fixed form say what is wrong, without costing a try", async () => {
    const c = await live([step([text({ format: "pattern", mask: "AA-999" })], { review: "both" })]);
    const t = await joined(c);
    for (let i = 0; i < MAX_WRONG_ANSWERS + 1; i++) {
      const r = await answer(t, c, "12-345");
      expect([r.status, errorCode(r)]).toEqual([400, "wrong_format"]);
      expect(message(r)).toMatch(/AB-123/);
    }
    expect((await answer(t, c, "ab-123")).body).toMatchObject({ status: "pending_review", proofs: [{ checks: [{ ok: true }] }] });
  });

  it("stop after five wrong tries at a listed answer", async () => {
    const c = await live([step([text({ format: "list", answers: ["Magenta"] })], { review: "both" })]);
    const t = await joined(c);
    for (let left = MAX_WRONG_ANSWERS - 1; left > 0; left--) {
      const r = await answer(t, c, `guess ${left}`);
      expect(errorCode(r)).toBe("wrong_answer");
      expect(message(r)).toContain(`${left} ${left === 1 ? "try" : "tries"} left`);
    }
    expect(errorCode(await answer(t, c, "guess"))).toBe("no_tries");
    // The right answer no longer helps, in this claim or a new one.
    const cl = await env.h.db.selectFrom("claim").select("id").where("step_def_id", "=", c.steps[0]!.id).executeTakeFirstOrThrow();
    expect(errorCode(await submit(t, c, c.steps[0]!, cl.id, [{ id: "p1", text: "magenta" }]))).toBe("no_tries");
    expect((await env.h.db.selectFrom("claim").select("status").where("id", "=", cl.id).executeTakeFirstOrThrow()).status).toBe("released");
    expect((await feedStep(t, c.steps[0]!.id)).blocked).toBe("no_tries");
    expect(errorCode(await call(env.h, "POST", "/api/claims", { user: t, body: { stepId: c.steps[0]!.id } }))).toBe("no_tries");
    // Another tester is not affected.
    expect((await answer(await joined(c), c, " MAGENTA ")).status).toBe(201);
  });

  it("sent at the same moment are compared one try each, never more than five", async () => {
    const c = await live([step([text({ format: "list", answers: ["Magenta"] })], { review: "both" })]);
    const t = await joined(c);
    const cl = await claim(env.h, t, c.steps[0]!.id);
    const res = await Promise.all(Array.from({ length: 12 }, (_, i) => submit(t, c, c.steps[0]!, cl.id, [{ id: "p1", text: `guess ${i}` }])));
    const codes = res.map((r) => errorCode(r));
    expect(codes.filter((x) => x === "wrong_answer").length).toBeLessThanOrEqual(MAX_WRONG_ANSWERS);
    expect(codes.every((x) => x === "wrong_answer" || x === "no_tries")).toBe(true);
    const row = await env.h.db.selectFrom("claim").select(["status", "wrong_answers"]).where("id", "=", cl.id).executeTakeFirstOrThrow();
    expect(row).toEqual({ status: "released", wrong_answers: MAX_WRONG_ANSWERS });
  });

  it("cost no try when they are right but something else is missing", async () => {
    const c = await live([step([text({ format: "list", answers: ["Magenta"] }), { id: "p2", type: "link", label: "Your public page", host: "example.com" }], { review: "both" })]);
    const t = await joined(c);
    const cl = await claim(env.h, t, c.steps[0]!.id);
    const send = (link: string) => submit(t, c, c.steps[0]!, cl.id, [{ id: "p1", text: "magenta" }, { id: "p2", text: link }]);
    for (let i = 0; i < MAX_WRONG_ANSWERS + 2; i++) expect(message(await send("https://evil.test/"))).toMatch(/on example.com/);
    expect((await env.h.db.selectFrom("claim").select("wrong_answers").where("id", "=", cl.id).executeTakeFirstOrThrow()).wrong_answers).toBe(0);
    expect((await send("https://me.example.com/a")).status).toBe(201);
  });

  it("that miss the list are noted, not refused, when only the builder reviews", async () => {
    const c = await live([step([text({ format: "list", answers: ["Magenta"] })])]);
    const r = await answer(await joined(c), c, "teal");
    expect(r.body).toMatchObject({ status: "pending_review", proofs: [{ text: "teal", checks: [{ ok: false }] }] });
  });

  it("refuse a submission that misses, repeats or invents a proof", async () => {
    const c = await live([step([text(), { id: "p2", type: "link", label: "Your public page", host: "example.com" }])]);
    const t = await joined(c);
    const cl = await claim(env.h, t, c.steps[0]!.id);
    const send = (proofs: SubmittedProof[]) => submit(t, c, c.steps[0]!, cl.id, proofs);
    expect(message(await send([{ id: "p1", text: "x" }]))).toMatch(/Your public page: this proof is still missing/);
    expect(errorCode(await send([{ id: "p1", text: "x" }, { id: "p1", text: "y" }]))).toBe("proofs_mismatch");
    expect(errorCode(await send([{ id: "p1", text: "x" }, { id: "p3", text: "y" }]))).toBe("proofs_mismatch");
    expect(message(await send([{ id: "p1", text: "x" }, { id: "p2", text: "https://evil.test/" }]))).toMatch(/on example.com/);
    const ok = await send([{ id: "p1", text: "x" }, { id: "p2", text: "https://me.example.com/a" }]);
    expect(ok.body.proofs![1]).toMatchObject({ type: "link", text: "https://me.example.com/a", checks: [{ ok: true }] });
  });

  it("refuse an evidence hash that does not cover what was handed in", async () => {
    const c = await live([step([text()])]);
    const t = await joined(c);
    const cl = await claim(env.h, t, c.steps[0]!.id);
    const evidenceSha256 = await customEvidenceSha256(cl.id, [{ id: "p1", type: "text", value: "something else" }]);
    const inv = testerInvoice(t, c.id, cl.id, evidenceSha256, BigInt(c.steps[0]!.payoutShannons));
    const r = await call(env.h, "POST", `/api/claims/${cl.id}/submit`, { user: t, body: { evidenceSha256, payoutInvoice: inv.invoice, proofs: [{ id: "p1", text: "this" }] } });
    expect(errorCode(r)).toBe("hash_mismatch");
  });
});

describe("single-use codes", () => {
  const codes = ["CODE-0001", "CODE-0002", "CODE-0003", "CODE-0004", "CODE-0005"];

  it("pay at once, and only once", async () => {
    const c = await live([step([text({ format: "codes", answers: codes })], { review: "automatic" })], { testers: 5 });
    expect(c.steps[0]).toMatchObject({ reviewer: "automatic", timeoutS: null, disputeRule: "none" });
    const [a, b] = [await joined(c), await joined(c)];
    const ra = await answer(a, c, "code-0001");
    expect(ra.body).toMatchObject({ status: "approved", decidedBy: "automatic" });
    expect(await paid(ra.body.id)).toEqual(["paid"]);
    const rb = await answer(b, c, "CODE-0001");
    expect(errorCode(rb)).toBe("wrong_answer");
    expect(message(rb)).toMatch(/already used/);
    // The refused try left no submission behind, and the right code still works.
    expect((await answer(b, c, "CODE-0002")).body.status).toBe("approved");
  });

  it("go to one tester when two send the same code at the same moment", async () => {
    const c = await live([step([text({ format: "codes", answers: codes })], { review: "automatic" })], { testers: 5 });
    const testers = await Promise.all(codes.map(() => joined(c)));
    const rs = await Promise.all(testers.map((t) => answer(t, c, "CODE-0003")));
    expect(rs.filter((r) => r.status === 201)).toHaveLength(1);
    expect(rs.filter((r) => errorCode(r) === "wrong_answer")).toHaveLength(4);
    const used = await env.h.db.selectFrom("step_code_used").select("code").where("step_def_id", "=", c.steps[0]!.id).execute();
    expect(used).toEqual([{ code: "code-0003" }]);
  });

  it("used twice are noted for a builder who reviews", async () => {
    const c = await live([step([text({ format: "codes", answers: codes })])], { testers: 5 });
    await answer(await joined(c), c, "CODE-0004");
    const again = await answer(await joined(c), c, "CODE-0004");
    const queue = await call(env.h, "GET", `/api/campaigns/${c.id}/review-queue`, { user: builder });
    expect(queue.raw).toContain("That code was already used.");
    expect(again.body.proofs![0]!.checks).toEqual([{ ok: false, note: "That code was already used." }]);
  });
});

describe("recordings", () => {
  const two = () => live([step([recording("p1", 10, 60), recording("p2", 20, 90)])]);

  async function record(t: Tester, claimId: string, proof: string, durationS: number, data: Buffer = fakeWebm(512)) {
    const r = await upload(env.h, t, claimId, data, { durationS, proof });
    if (r.status !== 201) throw new Error(r.raw);
    return r.body;
  }

  it("each answer their own proof, and are reviewed together", async () => {
    const c = await two();
    const t = await joined(c);
    const cl = await claim(env.h, t, c.steps[0]!.id);
    const a = await record(t, cl.id, "p1", 15);
    const b = await record(t, cl.id, "p2", 25);
    const hashes = { [a.uploadId]: a.sha256, [b.uploadId]: b.sha256 };
    const proofs = [{ id: "p1", uploadIds: [a.uploadId] }, { id: "p2", uploadIds: [b.uploadId] }];
    // Swapped files do not answer the right proofs.
    expect(errorCode(await submit(t, c, c.steps[0]!, cl.id, [{ id: "p1", uploadIds: [b.uploadId] }, { id: "p2", uploadIds: [a.uploadId] }], hashes))).toBe("upload_not_found");
    const r = await submit(t, c, c.steps[0]!, cl.id, proofs, hashes, { note: "Second one is on my tablet." });
    expect(r.body).toMatchObject({ status: "pending_review", durationS: 40, form: { note: "Second one is on my tablet." } });
    expect(r.body.proofs!.map((p) => p.files!.map((f) => [f.uploadId, f.sha256, f.durationS]))).toEqual([[[a.uploadId, a.sha256, 15]], [[b.uploadId, b.sha256, 25]]]);
    for (const f of r.body.proofs!.flatMap((p) => p.files!)) expect((await call(env.h, "GET", f.url!, { user: builder })).status).toBe(200);
    expect((await call(env.h, "GET", r.body.proofs![0]!.files![0]!.url!, { user: await joined(c) })).status).toBe(403);
    // The hash a tester sees on their submission finds every recording behind it for an operator.
    const op = await env.h.login("operator");
    const found = await call<{ recordings: Array<{ uploadId: string }> }>(env.h, "GET", `/api/ops/evidence?sha256=${r.body.evidenceSha256}`, { user: op });
    expect(found.body.recordings.map((x) => x.uploadId).sort()).toEqual([a.uploadId, b.uploadId].sort());
    // Once decided the tester can delete them, all together, and the hashes stay.
    expect((await call(env.h, "DELETE", `/api/me/submissions/${r.body.id}/recording`, { user: t })).status).toBe(409);
    await decide(r.body.id, "approve");
    expect((await call(env.h, "DELETE", `/api/me/submissions/${r.body.id}/recording`, { user: t })).status).toBeLessThan(300);
    const after = await call<{ submissions: SubmissionDetailDto[] }>(env.h, "GET", "/api/me/submissions", { user: t });
    expect(after.body.submissions[0]!.proofs!.flatMap((p) => p.files!).every((f) => f.url === null && f.deleted?.reason === "request" && f.sha256.length === 64)).toBe(true);
  });

  it("must be the right length, for a proof that takes one, and not the same file twice", async () => {
    const c = await two();
    const t = await joined(c);
    const cl = await claim(env.h, t, c.steps[0]!.id);
    expect(errorCode(await upload(env.h, t, cl.id, fakeWebm(64), { durationS: 15 }))).toBe("no_recording");
    expect(errorCode(await upload(env.h, t, cl.id, fakeWebm(64), { durationS: 15, proof: "p3" }))).toBe("no_recording");
    const same = fakeWebm(512);
    const a = await record(t, cl.id, "p1", 25, same);
    const b = await record(t, cl.id, "p2", 25, same);
    const short = await upload(env.h, t, cl.id, fakeWebm(512), { durationS: 12, proof: "p2" });
    expect(short.status).toBe(422);
    expect(message(short)).toBe("This recording is 12 seconds long. This step needs at least 20 seconds.");
    const hashes = { [a.uploadId]: a.sha256, [b.uploadId]: b.sha256 };
    expect(errorCode(await submit(t, c, c.steps[0]!, cl.id, [{ id: "p1", uploadIds: [a.uploadId] }, { id: "p2", uploadIds: [b.uploadId] }], hashes))).toBe("same_file_twice");
  });

  it("copied from anyone, in any proof, are rejected as duplicates and never paid", async () => {
    const c = await two();
    const [t, copycat] = [await joined(c), await joined(c)];
    const file = fakeWebm(512);
    const send = async (who: Tester, first: Buffer, second: Buffer) => {
      const cl = await claim(env.h, who, c.steps[0]!.id);
      const a = await record(who, cl.id, "p1", 25, first);
      const b = await record(who, cl.id, "p2", 25, second);
      return submit(who, c, c.steps[0]!, cl.id, [{ id: "p1", uploadIds: [a.uploadId] }, { id: "p2", uploadIds: [b.uploadId] }], { [a.uploadId]: a.sha256, [b.uploadId]: b.sha256 });
    };
    expect((await send(t, file, fakeWebm(512))).body.status).toBe("pending_review");
    const copy = await send(copycat, fakeWebm(512), file);
    expect(copy.body).toMatchObject({ status: "rejected", reasonCode: "duplicate_evidence", decidedBy: "automatic" });
    expect(await paid(copy.body.id)).toEqual([]);
  });
});

describe("payments to the app's own node", () => {
  const app = { appNodePubkey: APP_NODE };
  const pay = (description: string, amount = 5n * CKB) => {
    const p = newPreimage();
    return { invoice: fakeInvoice({ amount, paymentHash: p.paymentHash, preimage: p.preimage, payeePubkey: APP_NODE, description }), preimage: p.preimage };
  };
  const send = (t: Tester, c: BuilderCampaignDto, cl: ClaimDto, payment: { invoice: string; preimage: string }) => submit(t, c, c.steps[0]!, cl.id, [{ id: "p1", payment }]);

  it("count only with this tester's code in the invoice", async () => {
    const c = await live([step([payment({ minCkb: 5 })], { review: "automatic" })], app);
    const [t, other] = [await joined(c), await joined(c)];
    const [mine, theirs] = [await claim(env.h, t, c.steps[0]!.id), await claim(env.h, other, c.steps[0]!.id)];
    expect(mine.sessionCode).not.toBe(theirs.sessionCode);
    const check = (invoice: string) => call(env.h, "POST", `/api/claims/${mine.id}/payment-check`, { user: t, body: { invoice } });
    // Somebody else's payment, which used to count for whoever pasted it first.
    for (const bad of [pay("One play"), pay(`One play ${theirs.sessionCode}`)]) {
      expect(message(await check(bad.invoice))).toContain(`does not carry your code ${mine.sessionCode}`);
      expect(message(await send(t, c, mine, bad))).toContain(mine.sessionCode);
    }
    expect(message(await send(t, c, mine, pay(mine.sessionCode, 4n * CKB)))).toMatch(/5.* CKB or more, and this invoice is for 4/);
    const good = pay(`One play, proba:${mine.sessionCode.toLowerCase()}`);
    expect((await check(good.invoice)).status).toBe(200);
    const r = await send(t, c, mine, good);
    expect(r.body).toMatchObject({ status: "approved", proofs: [{ type: "payment", payment: { amountShannons: String(5n * CKB) }, checks: [{ ok: true }, { ok: true }] }] });
    expect(await paid(r.body.id)).toEqual(["paid"]);
    expect(message(await send(other, c, theirs, good))).toContain(theirs.sessionCode);
  });

  it("without a code go to the builder, with a note to look at who paid", async () => {
    const c = await live([step([payment({ requireCode: false })], { review: "both" })], app);
    const t = await joined(c);
    const r = await send(t, c, await claim(env.h, t, c.steps[0]!.id), pay("One play"));
    expect(r.body).toMatchObject({ status: "pending_review", proofs: [{ checks: [{ ok: true }, { ok: false }] }] });
  });

  it("of one invoice count once, across testers and steps", async () => {
    const c = await live([step([payment({ requireCode: false })], { review: "both" })], app);
    const p = pay("One play");
    const [t, other] = [await joined(c), await joined(c)];
    expect((await send(t, c, await claim(env.h, t, c.steps[0]!.id), p)).body.status).toBe("pending_review");
    expect((await send(other, c, await claim(env.h, other, c.steps[0]!.id), p)).body).toMatchObject({ status: "rejected", reasonCode: "duplicate_evidence" });
  });

  it("on the built-in payment step need the code too, unless the builder reviews them", async () => {
    const builtIn = (paymentCode?: boolean): StepInput => ({ kind: "make_payment", title: "Pay once", instructions: "Pay for one play.", priceUsd: 0.3, maxPerTester: 1, paymentCode });
    const submitPayment = async (c: BuilderCampaignDto, describe: (code: string) => string) => {
      const t = await joined(c);
      const cl = await claim(env.h, t, c.steps[0]!.id);
      const proof = pay(describe(cl.sessionCode));
      const evidenceSha256 = await paymentProofEvidenceSha256(proof);
      const inv = testerInvoice(t, c.id, cl.id, evidenceSha256, BigInt(c.steps[0]!.payoutShannons));
      return call<SubmissionDetailDto>(env.h, "POST", `/api/claims/${cl.id}/submit`, { user: t, body: { evidenceSha256, payoutInvoice: inv.invoice, paymentProof: proof } });
    };
    const coded = await live([builtIn()], app);
    expect(message(await submitPayment(coded, () => "One play"))).toMatch(/does not carry your code/);
    expect((await submitPayment(coded, (code) => `One play (${code})`)).body.status).toBe("approved");
    const reviewed = await live([builtIn(false)], app);
    const r = await submitPayment(reviewed, () => "One play");
    expect(r.body.status).toBe("pending_review");
    await decide(r.body.id, "approve");
    expect(await paid(r.body.id)).toEqual(["paid"]);
  });
});

describe("claiming", () => {
  it("keeps the step for the time the builder set, and the code across a second try", async () => {
    const c = await live([step([text()], { claimWindowS: 6 * HOUR })]);
    const t = await joined(c);
    const first = await claim(env.h, t, c.steps[0]!.id);
    expect(Math.abs(new Date(first.expiresAt).getTime() - Date.now() - 6 * HOUR * 1000)).toBeLessThan(60_000);
    await env.h.db.updateTable("claim").set({ expires_at: new Date(Date.now() - 1000) }).where("id", "=", first.id).execute();
    const again = await claim(env.h, t, c.steps[0]!.id);
    // An app may already have written the code into an invoice the tester paid.
    expect(again.sessionCode).toBe(first.sessionCode);
    expect(new Date(again.expiresAt).getTime()).toBeGreaterThan(Date.now() + 5 * HOUR * 1000);
  });

  it("asks for the right device", async () => {
    const c = await live([step([text()], { device: "phone" }), step([text()], { device: "desktop" })]);
    const t = await joined(c);
    const go = (i: number, device?: string) => call(env.h, "POST", "/api/claims", { user: t, body: { stepId: c.steps[i]!.id, ...(device ? { device } : {}) } });
    expect([errorCode(await go(0)), errorCode(await go(0, "desktop"))]).toEqual(["wrong_device", "wrong_device"]);
    expect(message(await go(1, "phone"))).toMatch(/computers only/);
    expect([(await go(0, "phone")).status, (await go(1, "desktop")).status]).toEqual([201, 201]);
  });

  it("counts days for a step done once a day", async () => {
    const c = await live([step([text()], { daily: true }, { maxPerTester: 3 })], { durationDays: 4 });
    const t = await joined(c);
    expect((await feedStep(t, c.steps[0]!.id)).nextOccurrenceKey).toBe("d1");
    expect((await answer(t, c, "day one")).status).toBe(201);
    const f = await feedStep(t, c.steps[0]!.id);
    expect(f).toMatchObject({ blocked: "wait_next_day", remaining: 2 });
    expect(errorCode(await call(env.h, "POST", "/api/claims", { user: t, body: { stepId: c.steps[0]!.id } }))).toBe("wait_next_day");
  });

  it("needs the real clock for that: a day on the demo clock is over before anybody could start", async () => {
    const r = await draftRes({ ...own([step([text()], { daily: true }, { maxPerTester: 2 })]), demoClock: true });
    expect([r.status, errorCode(r)]).toEqual([400, "daily_on_demo_clock"]);
    const ok = await draftRes({ ...own([step([text()], { daily: true }, { maxPerTester: 2 })]) });
    expect(ok.status).toBe(201);
    // Nor can it be switched on later.
    expect(errorCode(await call(env.h, "PATCH", `/api/campaigns/${ok.body.id}`, { user: builder, body: { demoClock: true } }))).toBe("daily_on_demo_clock");
  });

  it("lets a step be done several times", async () => {
    const c = await live([step([text()], {}, { maxPerTester: 2 })]);
    const t = await joined(c);
    expect((await answer(t, c, "one")).body.occurrenceKey).toBe("n1");
    expect((await answer(t, c, "one")).body.occurrenceKey).toBe("n2");
    expect((await feedStep(t, c.steps[0]!.id)).blocked).toBe("done");
  });
});

describe("a live campaign", () => {
  it("takes new wording for custom steps and nothing else", async () => {
    const s = step([text({ format: "list", answers: ["blue"] })], { review: "both" });
    const c = await live([s]);
    const patch = (custom: Partial<Custom>, rest: Partial<StepInput> = {}) =>
      call<BuilderCampaignDto>(env.h, "PATCH", `/api/campaigns/${c.id}`, { user: builder, body: { steps: [{ ...s, ...rest, custom: { ...s.custom!, ...custom } }] } });
    const ok = await patch({ doneRule: "A green tick is shown.", proofs: [text({ format: "list", answers: ["blue"], label: "The colour you see" })] });
    expect(ok.status).toBe(200);
    expect(ok.body.steps[0]).toMatchObject({ doneRule: "A green tick is shown.", proofs: [{ label: "The colour you see", answers: ["blue"] }] });
    for (const change of [{ proofs: [text({ format: "list", answers: ["red"] })] }, { proofs: [text()] }, { review: "builder" as const }, { claimWindowS: HOUR }, { reviewWindowS: 48 * HOUR }, { device: "phone" as const }, { daily: true }]) {
      expect(errorCode(await patch(change))).toBe("live_locked");
    }
    expect(errorCode(await call(env.h, "PATCH", `/api/campaigns/${c.id}`, { user: builder, body: { durationDays: 2 } }))).toBe("live_locked");
    expect(errorCode(await patch({ doneRule: "Send us your private key." }))).toBe("policy_breach");
    const log = await env.h.db.selectFrom("ledger_event").select("data").where("campaign_id", "=", c.id).where("type", "=", "campaign.reworded").execute();
    expect(JSON.stringify(log)).toContain("A green tick is shown.");
    expect(JSON.stringify(log)).not.toContain("blue");
  });
});
