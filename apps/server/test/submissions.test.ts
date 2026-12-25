import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import {
  CLAIM_WINDOW_S,
  REFERENCE_CKB_USD_RATE,
  attestationEvidenceSha256,
  dailyBonusEvidenceSha256,
  paymentProofEvidenceSha256,
  payoutDescription,
  usdToShannons,
  type AttestationDto,
  type BuilderCampaignDto,
  type ClaimDto,
  type InvoiceRequestDto,
  type PaymentInvoiceDto,
  type ReportDto,
  type SubmissionDetailDto,
} from "@proba/shared";
import {
  BUG_FORM,
  CKB,
  call,
  claim,
  enroll,
  errorCode,
  fakeWebm, liveCampaign,
  makeTester,
  recordAndSubmit,
  setup,
  stepOf,
  testerInvoice,
  upload,
  type Tester,
  type TestEnv,
  type User,
} from "./fixtures.js";
import { fakeInvoice, newPreimage } from "../src/fiber/fake-hub.js";
import { campaignBudget } from "../src/services/budget.js";
import type { PaymentProof, PaymentSteps } from "../src/services/funding.js";
import type { Campaign } from "../src/db/types.js";

const APP_NODE = `02${"d".repeat(64)}`;

class FakePaymentSteps implements PaymentSteps {
  readonly used = new Set<string>();
  async invoiceForClaim(_c: Campaign, claimId: string) {
    return { invoice: `fake-app-invoice:${claimId}`, amountShannons: 1n * CKB };
  }
  async checkInvoice(): Promise<never> {
    throw new Error("not used here");
  }
  async verifyProof(_c: Campaign, _claim: { id: string }, proof: PaymentProof) {
    if (!proof.invoice.startsWith("fake-app-invoice:")) return { ok: false as const, code: "other_app", reason: "not the app's invoice" };
    const hash = `0x${createHash("sha256").update(Buffer.from(proof.preimage.slice(2), "hex")).digest("hex")}`;
    if (this.used.has(hash)) return { ok: false as const, code: "already_used", reason: "payment already used" };
    this.used.add(hash);
    return { ok: true as const, paymentHash: hash, amountShannons: 1n * CKB, description: null };
  }
}

let env: TestEnv;
let pay: TestEnv;
let builder: User;
let live: BuilderCampaignDto;

beforeAll(async () => {
  env = await setup();
  pay = await setup({ paymentSteps: new FakePaymentSteps() });
  builder = await env.h.login("builder");
  live = await liveCampaign(env.h, builder, { testers: 200 });
});
afterAll(async () => {
  await env.close();
  await pay.close();
});

async function freshTester(e: TestEnv = env, campaignId = live.id, opts: { node?: boolean } = {}): Promise<Tester> {
  const t = await makeTester(e.h, undefined, opts);
  await enroll(e.h, t, campaignId);
  return t;
}

/** Claim and upload, leaving the submit to the test. */
async function prepared(t: Tester, durationS = 90) {
  const fr = stepOf(live, "first_run");
  const c = await claim(env.h, t, fr.id);
  const data = fakeWebm(4096);
  const up = (await upload(env.h, t, c.id, data, { durationS })).body;
  const inv = testerInvoice(t, live.id, c.id, up.sha256, BigInt(fr.payoutShannons));
  const body = { uploadId: up.uploadId, evidenceSha256: up.sha256, durationS, payoutInvoice: inv.invoice };
  return { c, up, inv, body, step: fr };
}

const submit = (e: TestEnv, t: User, claimId: string, body: unknown) => call<SubmissionDetailDto>(e.h, "POST", `/api/claims/${claimId}/submit`, { user: t, body });

describe("submit", () => {
  it("records a first run for review with the payout invoice bound to the claim and evidence hash", async () => {
    const t = await freshTester();
    const p = await prepared(t);
    const before = Date.now();
    const res = await submit(env, t, p.c.id, { ...p.body, form: { note: "Smooth sign-up" } });
    const after = Date.now();
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ status: "pending_review", decidedBy: null, stepKind: "first_run", occurrenceKey: "once", evidenceSha256: p.up.sha256, durationS: 90, payout: null, sessionCode: p.c.sessionCode });
    expect(res.body.form).toEqual({ note: "Smooth sign-up" });
    expect(res.body.evidenceUrl).toBe(`/api/evidence/${p.up.uploadId}`);
    const due = new Date(res.body.reviewDueAt!).getTime();
    expect(due).toBeGreaterThanOrEqual(before + 48 * 3600_000);
    expect(due).toBeLessThanOrEqual(after + 48 * 3600_000);
    const row = await env.h.db.selectFrom("submission").selectAll().where("id", "=", res.body.id).executeTakeFirstOrThrow();
    expect(row).toMatchObject({ payout_invoice: p.inv.invoice, payout_payment_hash: p.inv.paymentHash, payout_amount_shannons: BigInt(p.step.payoutShannons), payout_payee_pubkey: t.pubkey });
    expect((await env.h.db.selectFrom("claim").select("status").where("id", "=", p.c.id).executeTakeFirstOrThrow()).status).toBe("submitted");
    const ev = await env.h.db.selectFrom("ledger_event").selectAll().where("ref_id", "=", res.body.id).executeTakeFirstOrThrow();
    expect(ev.type).toBe("submission.created");
    expect(JSON.stringify(ev.data)).not.toContain(t.accountId);
    // The reservation holds while the submission waits for review.
    const claimRow = await env.h.db.selectFrom("claim").selectAll().where("id", "=", p.c.id).executeTakeFirstOrThrow();
    expect(claimRow.reserved_shannons).toBe(BigInt(p.step.payoutShannons));
  });

  it("rejects an evidence hash that does not match the upload", async () => {
    const t = await freshTester();
    const p = await prepared(t);
    const res = await submit(env, t, p.c.id, { ...p.body, evidenceSha256: "f".repeat(64) });
    expect(res.status).toBe(400);
    expect(errorCode(res)).toBe("hash_mismatch");
  });

  it("goes by the length known from the upload, and by the body's own only when the upload has none", async () => {
    const t = await freshTester();
    const p = await prepared(t);
    await env.h.db.updateTable("evidence_upload").set({ duration_s: 50 }).where("id", "=", p.body.uploadId as string).execute();
    const short = await submit(env, t, p.c.id, { ...p.body, durationS: 90 });
    expect(errorCode(short)).toBe("duration_out_of_range");
    expect((short.body as unknown as { error: { message: string } }).error.message).toBe("This recording is 50 seconds long. This step needs at least 60 seconds.");
    await env.h.db.updateTable("evidence_upload").set({ duration_s: null }).where("id", "=", p.body.uploadId as string).execute();
    const { durationS: _omit, ...unknown } = p.body;
    expect(errorCode(await submit(env, t, p.c.id, unknown))).toBe("duration_out_of_range");
    expect(errorCode(await submit(env, t, p.c.id, { ...p.body, durationS: 130 }))).toBe("duration_out_of_range");
    // Two programs measuring one file may differ by a moment.
    expect((await submit(env, t, p.c.id, { ...p.body, durationS: 59.4 })).status).toBe(201);
  });

  it("requires the recording on recording steps", async () => {
    const t = await freshTester();
    const p = await prepared(t);
    const { uploadId: _omit, ...noUpload } = p.body;
    expect(errorCode(await submit(env, t, p.c.id, noUpload))).toBe("evidence_required");
  });

  it.each([
    ["wrong_amount", { amount: 1n }],
    ["wrong_payee", { payeePubkey: `03${"e".repeat(64)}` }],
    ["wrong_description", { description: "proba:v1:base:other" }],
    ["wrong_network", { currency: "Fibb" }],
    ["expiring", { expiresInS: 2 * 86_400 }],
  ])("rejects a payout invoice with %s", async (code, patch) => {
    const t = await freshTester();
    const p = await prepared(t);
    const bad = testerInvoice(t, live.id, p.c.id, p.up.sha256, BigInt(p.step.payoutShannons), patch);
    const res = await submit(env, t, p.c.id, { ...p.body, payoutInvoice: bad.invoice });
    expect(res.status).toBe(400);
    expect(errorCode(res)).toBe(code);
  });

  it("rejects an invoice bound to another claim or another evidence hash", async () => {
    const t = await freshTester();
    const p = await prepared(t);
    const otherClaim = testerInvoice(t, live.id, "00000000-0000-4000-8000-000000000123", p.up.sha256, BigInt(p.step.payoutShannons));
    expect(errorCode(await submit(env, t, p.c.id, { ...p.body, payoutInvoice: otherClaim.invoice }))).toBe("wrong_description");
    const otherEvidence = testerInvoice(t, live.id, p.c.id, "a".repeat(64), BigInt(p.step.payoutShannons));
    expect(errorCode(await submit(env, t, p.c.id, { ...p.body, payoutInvoice: otherEvidence.invoice }))).toBe("wrong_description");
  });

  it("needs a registered wallet", async () => {
    const t = await freshTester(env, live.id, { node: false });
    const fr = stepOf(live, "first_run");
    const c = await claim(env.h, t, fr.id);
    const up = (await upload(env.h, t, c.id, fakeWebm(100), { durationS: 90 })).body;
    const inv = testerInvoice(t, live.id, c.id, up.sha256, BigInt(fr.payoutShannons));
    const res = await submit(env, t, c.id, { uploadId: up.uploadId, evidenceSha256: up.sha256, durationS: 90, payoutInvoice: inv.invoice });
    expect(res.status).toBe(400);
    expect(errorCode(res)).toBe("no_node");
  });

  it("refuses expired, foreign and already submitted claims", async () => {
    const t = await freshTester();
    const p = await prepared(t);
    const other = await freshTester();
    expect((await submit(env, other, p.c.id, p.body)).status).toBe(404);
    await env.h.db.updateTable("claim").set({ expires_at: new Date(Date.now() - 86_401_000) }).where("id", "=", p.c.id).execute();
    const expired = await submit(env, t, p.c.id, p.body);
    expect(expired.status).toBe(409);
    expect(errorCode(expired)).toBe("claim_expired");
    await env.h.db.updateTable("claim").set({ expires_at: new Date(Date.now() + CLAIM_WINDOW_S * 1000) }).where("id", "=", p.c.id).execute();
    expect((await submit(env, t, p.c.id, p.body)).status).toBe(201);
    expect(errorCode(await submit(env, t, p.c.id, p.body))).toBe("claim_not_active");
  });

  it("validates the bug form", async () => {
    const bugs = await liveCampaign(env.h, builder, { template: "bug_bash" });
    const t = await freshTester(env, bugs.id);
    const r = await recordAndSubmit(env.h, t, bugs, stepOf(bugs, "bug_report"), { form: { title: "x" } });
    expect(r.res.status).toBe(400);
    expect(errorCode(r.res)).toBe("invalid_form");
  });

  it("records reused evidence as a rejected duplicate, pays nothing, keeps it unappealable and shows it on the report", async () => {
    const bugs = await liveCampaign(env.h, builder, { template: "bug_bash" });
    const bug = stepOf(bugs, "bug_report");
    const [a, b] = [await freshTester(env, bugs.id), await freshTester(env, bugs.id)];
    const data = fakeWebm(3000);
    const first = await recordAndSubmit(env.h, a, bugs, bug, { form: BUG_FORM, data, durationS: 30 });
    expect(first.res.body.status).toBe("pending_review");
    const dup = await recordAndSubmit(env.h, b, bugs, bug, { form: BUG_FORM, data, durationS: 30 });
    expect(dup.res.status).toBe(201);
    expect(dup.res.body).toMatchObject({ status: "rejected", reasonCode: "duplicate_evidence", decidedBy: "automatic" });
    expect(await env.h.db.selectFrom("payout").select("id").where("submission_id", "=", dup.res.body.id).execute()).toEqual([]);
    const budget = await campaignBudget(env.h.db, bugs.id);
    expect(budget.reserved).toBe(BigInt(bug.payoutShannons));
    const appeal = await call(env.h, "POST", `/api/submissions/${dup.res.body.id}/appeal`, { user: b, body: { note: "I recorded this myself." } });
    expect(appeal.status).toBe(409);
    expect(errorCode(appeal)).toBe("appeal_not_allowed");
    const report = await call<ReportDto>(env.h, "GET", `/api/campaigns/${bugs.slug}/report`);
    const row = report.body.rows.find((r) => r.submissionId === dup.res.body.id)!;
    expect(row).toMatchObject({ status: "rejected", reason: "duplicate_evidence", paymentHash: null, amountShannons: null });
    expect(report.body.metrics.rejectionsByReason).toEqual({ duplicate_evidence: 1 });
  });
});

describe("make_payment", () => {
  let payLive: BuilderCampaignDto;
  let payBuilder: User;

  beforeAll(async () => {
    payBuilder = await pay.h.login("builder");
    payLive = await liveCampaign(pay.h, payBuilder, { appNodePubkey: APP_NODE });
  });

  async function proofFlow(t: Tester, e: TestEnv, campaign: BuilderCampaignDto) {
    const step = stepOf(campaign, "make_payment");
    const c = await claim(e.h, t, step.id);
    return { c, step };
  }

  it("is unavailable without a payment-step service", async () => {
    const noPay = await liveCampaign(env.h, builder, { appNodePubkey: APP_NODE });
    const t = await freshTester(env, noPay.id);
    const { c, step } = await proofFlow(t, env, noPay);
    expect(errorCode(await call(env.h, "POST", `/api/claims/${c.id}/payment-invoice`, { user: t }))).toBe("payment_steps_unavailable");
    const proof = { invoice: "fake-app-invoice:x", preimage: newPreimage().preimage };
    const evidenceSha256 = await paymentProofEvidenceSha256(proof);
    const inv = testerInvoice(t, noPay.id, c.id, evidenceSha256, BigInt(step.payoutShannons));
    const res = await submit(env, t, c.id, { evidenceSha256, payoutInvoice: inv.invoice, paymentProof: proof });
    expect(errorCode(res)).toBe("payment_steps_unavailable");
  });

  it("verifies the payment proof, approves automatically and pays the tester", async () => {
    const t = await freshTester(pay, payLive.id);
    const { c, step } = await proofFlow(t, pay, payLive);
    const appInv = await call<PaymentInvoiceDto>(pay.h, "POST", `/api/claims/${c.id}/payment-invoice`, { user: t });
    expect(appInv.body.invoice).toBe(`fake-app-invoice:${c.id}`);
    const proof = { invoice: appInv.body.invoice, preimage: newPreimage().preimage };
    const evidenceSha256 = await paymentProofEvidenceSha256(proof);
    const mismatch = await submit(pay, t, c.id, { evidenceSha256: "0".repeat(64), payoutInvoice: testerInvoice(t, payLive.id, c.id, "0".repeat(64), BigInt(step.payoutShannons)).invoice, paymentProof: proof });
    expect(errorCode(mismatch)).toBe("hash_mismatch");
    expect(errorCode(await submit(pay, t, c.id, { evidenceSha256, payoutInvoice: testerInvoice(t, payLive.id, c.id, evidenceSha256, BigInt(step.payoutShannons)).invoice }))).toBe("payment_proof_required");
    const inv = testerInvoice(t, payLive.id, c.id, evidenceSha256, BigInt(step.payoutShannons));
    const res = await submit(pay, t, c.id, { evidenceSha256, payoutInvoice: inv.invoice, paymentProof: proof });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ status: "approved", decidedBy: "automatic", reviewDueAt: null });
    expect(["ready", "sending", "paid"]).toContain(res.body.payout?.status);
    await pay.h.payouts.settle();
    const payout = await pay.h.db.selectFrom("payout").selectAll().where("submission_id", "=", res.body.id).executeTakeFirstOrThrow();
    expect(payout).toMatchObject({ status: "paid", payment_hash: inv.paymentHash, preimage: inv.preimage });
    const stored = await pay.h.db.selectFrom("submission").select("payment_proof").where("id", "=", res.body.id).executeTakeFirstOrThrow();
    expect(stored.payment_proof).toMatchObject({ invoice: proof.invoice, preimage: proof.preimage });
  });

  it("rejects a proof the verifier refuses", async () => {
    const t = await freshTester(pay, payLive.id);
    const { c, step } = await proofFlow(t, pay, payLive);
    const proof = { invoice: "someone-elses-invoice", preimage: newPreimage().preimage };
    const evidenceSha256 = await paymentProofEvidenceSha256(proof);
    const res = await submit(pay, t, c.id, { evidenceSha256, payoutInvoice: testerInvoice(t, payLive.id, c.id, evidenceSha256, BigInt(step.payoutShannons)).invoice, paymentProof: proof });
    expect(res.status).toBe(400);
    expect(errorCode(res)).toBe("payment_not_verified");
  });
});

describe("daily_open (simulated Play Integrity)", () => {
  let play: BuilderCampaignDto;
  const DAYS = 3;

  beforeAll(async () => {
    play = await liveCampaign(env.h, builder, {
      template: "validation_pack",
      steps: [{ kind: "daily_open", title: "Daily open", instructions: "Open the app every day.", priceUsd: 0.12, maxPerTester: DAYS }],
    });
    // A Play pass on the demo clock, with a day that is a day.
    await env.h.db.updateTable("campaign").set({ template: "play_pass", demo: true }).where("id", "=", play.id).execute();
  });

  /** One day passes: daily days run from each tester's first open. */
  async function nextDay() {
    const c = await env.h.db.selectFrom("campaign").select("published_at").where("id", "=", play.id).executeTakeFirstOrThrow();
    await env.h.db.updateTable("campaign").set({ published_at: new Date(c.published_at!.getTime() - 86_400_000) }).where("id", "=", play.id).execute();
    await env.h.db
      .updateTable("enrollment")
      .set((eb) => ({ created_at: eb("created_at", "-", sql<Date>`interval '1 day'`) }))
      .where("campaign_id", "=", play.id)
      .execute();
    await env.h.db
      .updateTable("claim")
      .set((eb) => ({ created_at: eb("created_at", "-", sql<Date>`interval '1 day'`) }))
      .where("enrollment_id", "in", (eb) => eb.selectFrom("enrollment").select("id").where("campaign_id", "=", play.id))
      .execute();
  }

  async function openToday(t: Tester): Promise<{ c: ClaimDto; att: AttestationDto; res: Awaited<ReturnType<typeof submit>> }> {
    const step = stepOf(play, "daily_open");
    const c = await claim(env.h, t, step.id);
    const att = (await call<AttestationDto>(env.h, "POST", `/api/claims/${c.id}/attest`, { user: t })).body;
    const inv = testerInvoice(t, play.id, c.id, att.evidenceSha256, BigInt(step.payoutShannons));
    const res = await submit(env, t, c.id, { evidenceSha256: att.evidenceSha256, payoutInvoice: inv.invoice, attestation: att.token });
    return { c, att, res };
  }

  it("approves a valid attestation automatically and labels it simulated", async () => {
    const t = await freshTester(env, play.id);
    const { att, res } = await openToday(t);
    expect(att.simulated).toBe(true);
    expect(att.evidenceSha256).toBe(await attestationEvidenceSha256(att.token));
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ status: "approved", decidedBy: "automatic", occurrenceKey: "d1" });
    expect(res.body.form).toMatchObject({ integrity: "play_integrity_simulated", simulated: true, day: 1 });
  });

  it("rejects missing, tampered, foreign and mismatched attestations", async () => {
    const t = await freshTester(env, play.id);
    const other = await freshTester(env, play.id);
    const step = stepOf(play, "daily_open");
    const c = await claim(env.h, t, step.id);
    const oc = await claim(env.h, other, step.id);
    const att = (await call<AttestationDto>(env.h, "POST", `/api/claims/${c.id}/attest`, { user: t })).body;
    const foreign = (await call<AttestationDto>(env.h, "POST", `/api/claims/${oc.id}/attest`, { user: other })).body;
    const inv = (h: string) => testerInvoice(t, play.id, c.id, h, BigInt(step.payoutShannons)).invoice;
    expect(errorCode(await submit(env, t, c.id, { evidenceSha256: att.evidenceSha256, payoutInvoice: inv(att.evidenceSha256) }))).toBe("attestation_required");
    const [body, sig] = att.token.split(".") as [string, string];
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, "base64url").toString()), day: 2 })).toString("base64url");
    const tampered = `${forged}.${sig}`;
    const th = await attestationEvidenceSha256(tampered);
    expect(errorCode(await submit(env, t, c.id, { evidenceSha256: th, payoutInvoice: inv(th), attestation: tampered }))).toBe("attestation_invalid");
    expect(errorCode(await submit(env, t, c.id, { evidenceSha256: foreign.evidenceSha256, payoutInvoice: inv(foreign.evidenceSha256), attestation: foreign.token }))).toBe("attestation_invalid");
    expect(errorCode(await submit(env, t, c.id, { evidenceSha256: "b".repeat(64), payoutInvoice: inv("b".repeat(64)), attestation: att.token }))).toBe("hash_mismatch");
    expect(errorCode(await call(env.h, "POST", `/api/claims/${c.id}/attest`, { user: other }))).toBe("not_found");
  });

  it("queues the completion bonus after the last day, reserved up front and bound to the day hashes", async () => {
    const t = await freshTester(env, play.id);
    const step = stepOf(play, "daily_open");
    const hashes: string[] = [];
    let lastClaim: ClaimDto | null = null;
    for (let day = 1; day <= DAYS; day++) {
      if (day > 1) await nextDay();
      const { c, att, res } = await openToday(t);
      expect(res.body.status).toBe("approved");
      hashes.push(att.evidenceSha256);
      lastClaim = c;
    }
    const bonusShannons = usdToShannons(0.5, REFERENCE_CKB_USD_RATE);
    expect(BigInt(lastClaim!.reservedShannons)).toBe(BigInt(step.payoutShannons) + bonusShannons);
    const enrollment = await env.h.db.selectFrom("enrollment").select("id").where("campaign_id", "=", play.id).where("tester_id", "=", t.accountId).executeTakeFirstOrThrow();
    const bonus = await env.h.db.selectFrom("payout").selectAll().where("campaign_id", "=", play.id).where("payee_account_id", "=", t.accountId).where("kind", "=", "bonus").execute();
    expect(bonus).toHaveLength(1);
    const expected = payoutDescription({ kind: "bonus", campaignId: play.id, refId: enrollment.id, evidenceSha256: await dailyBonusEvidenceSha256(hashes) });
    expect(bonus[0]).toMatchObject({ status: "needs_invoice", amount_shannons: bonusShannons, description: expected });
    // The tester's node answers the invoice request and the bonus is paid.
    const reqs = await call<{ requests: InvoiceRequestDto[] }>(env.h, "GET", "/api/me/invoice-requests", { user: t });
    const req = reqs.body.requests.find((r) => r.kind === "bonus")!;
    expect(req.description).toBe(expected);
    const { preimage, paymentHash } = newPreimage();
    const invoice = fakeInvoice({ amount: bonusShannons, paymentHash, preimage, payeePubkey: t.pubkey, description: expected });
    expect((await call(env.h, "POST", `/api/payouts/${req.payoutId}/invoice`, { user: t, body: { invoice } })).status).toBe(200);
    await env.h.payouts.settle();
    expect((await env.h.db.selectFrom("payout").select("status").where("id", "=", req.payoutId).executeTakeFirstOrThrow()).status).toBe("paid");
    // Day 4 does not exist for a 3-day step.
    await nextDay();
    expect(errorCode(await call(env.h, "POST", "/api/claims", { user: t, body: { stepId: step.id } }))).toBe("done");
  });
});
