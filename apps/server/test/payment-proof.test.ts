/**
 * make_payment proofs are spent once platform-wide, whatever the encoding: the payment hash is claimed inside the
 * submission transaction, and the evidence hash is computed over the normalised proof.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { paymentProofEvidenceSha256, type BuilderCampaignDto, type SubmissionDetailDto } from "@proba/shared";
import { call, claim, errorCode, enroll, liveCampaign, makeTester, setup, stepOf, testerInvoice, type TestEnv, type Tester, type User } from "./fixtures.js";
import { RpcTransportError } from "../src/fiber/rpc.js";
import { fakeInvoice, newPreimage } from "../src/fiber/fake-hub.js";
import { SampleMerchant } from "../src/services/merchant.js";

const APP_NODE = `02${"c".repeat(64)}`;

let env: TestEnv;
let builder: User;
let campaign: BuilderCampaignDto;

beforeAll(async () => {
  env = await setup();
  // A partner app node: its invoices carry no claim id, so reuse is caught only by the payment hash.
  env.h.ctx.paymentSteps = new SampleMerchant(env.h.hub, null);
  builder = await env.h.login("builder");
  campaign = await liveCampaign(env.h, builder, { appNodePubkey: APP_NODE, testers: 50 });
});
afterAll(async () => env.close());

/** One payment to the app, and a second encoding of the same invoice (same payment hash, different string). */
function appPayment() {
  const p = newPreimage();
  const invoice = fakeInvoice({ amount: 10n * 100_000_000n, paymentHash: p.paymentHash, preimage: p.preimage, payeePubkey: APP_NODE, description: "test purchase" });
  const reencoded = fakeInvoice({ amount: 10n * 100_000_000n, paymentHash: p.paymentHash, preimage: p.preimage, payeePubkey: APP_NODE, description: "test purchase " });
  return { ...p, invoice, reencoded };
}

async function claimedTester(): Promise<{ t: Tester; claimId: string }> {
  const t = await makeTester(env.h);
  await enroll(env.h, t, campaign.id);
  const c = await claim(env.h, t, stepOf(campaign, "make_payment").id);
  return { t, claimId: c.id };
}

async function submitProof(t: Tester, claimId: string, proof: { invoice: string; preimage: string }) {
  const evidenceSha256 = await paymentProofEvidenceSha256(proof);
  const inv = testerInvoice(t, campaign.id, claimId, evidenceSha256, BigInt(stepOf(campaign, "make_payment").payoutShannons));
  return call<SubmissionDetailDto>(env.h, "POST", `/api/claims/${claimId}/submit`, { user: t, body: { evidenceSha256, payoutInvoice: inv.invoice, paymentProof: proof } });
}

async function paidPayoutsFor(submissionIds: string[]) {
  await env.h.payouts.settle();
  return env.h.db.selectFrom("payout").select(["submission_id", "status"]).where("submission_id", "in", submissionIds).execute();
}

describe("payment proof evidence hash", () => {
  it("is the same for every encoding of one proof", async () => {
    const { invoice, preimage } = appPayment();
    const canonical = await paymentProofEvidenceSha256({ invoice, preimage });
    const bare = preimage.slice(2);
    for (const proof of [
      { invoice: ` ${invoice}\n`, preimage },
      { invoice, preimage: bare },
      { invoice, preimage: `0x${bare.toUpperCase()}` },
      { invoice, preimage: `0X${bare.toUpperCase()}` },
    ]) {
      expect(await paymentProofEvidenceSha256(proof)).toBe(canonical);
    }
  });
});

describe("payment proof reuse", () => {
  it("pays once when differently encoded copies of one payment are submitted at the same moment", async () => {
    const pay = appPayment();
    const proofs = [
      { invoice: pay.invoice, preimage: pay.preimage },
      { invoice: `${pay.invoice} `, preimage: pay.preimage },
      { invoice: pay.reencoded, preimage: pay.preimage },
      { invoice: `\n${pay.reencoded}`, preimage: pay.preimage },
    ];
    const testers = await Promise.all(proofs.map(() => claimedTester()));
    const results = await Promise.all(testers.map(({ t, claimId }, i) => submitProof(t, claimId, proofs[i]!)));
    for (const r of results) expect(r.status).toBe(201);
    const approved = results.filter((r) => r.body.status === "approved");
    expect(approved).toHaveLength(1);
    for (const r of results.filter((x) => x.body.status !== "approved")) expect(r.body).toMatchObject({ status: "rejected", reasonCode: "duplicate_evidence" });
    const payouts = await paidPayoutsFor(results.map((r) => r.body.id));
    expect(payouts).toEqual([{ submission_id: approved[0]!.body.id, status: "paid" }]);
    const seen = await env.h.db.selectFrom("payment_proof_seen").selectAll().where("payment_hash", "=", pay.paymentHash).execute();
    expect(seen.map((s) => s.submission_id)).toEqual([approved[0]!.body.id]);
  });

  it("rejects a later submission of the same payment as reused, however it is encoded", async () => {
    const pay = appPayment();
    const first = await claimedTester();
    const ok = await submitProof(first.t, first.claimId, { invoice: pay.invoice, preimage: pay.preimage });
    expect(ok.body.status).toBe("approved");
    const bare = pay.preimage.slice(2);
    const reused: Array<{ invoice: string; preimage: string }> = [
      { invoice: pay.invoice, preimage: `0x${bare.toUpperCase()}` },
      { invoice: pay.invoice, preimage: bare },
      { invoice: pay.reencoded, preimage: pay.preimage },
    ];
    const ids: string[] = [ok.body.id];
    for (const proof of reused) {
      const { t, claimId } = await claimedTester();
      const r = await submitProof(t, claimId, proof);
      expect(r.status).toBe(201);
      expect(r.body).toMatchObject({ status: "rejected", reasonCode: "duplicate_evidence" });
      ids.push(r.body.id);
    }
    expect((await paidPayoutsFor(ids)).map((p) => p.submission_id)).toEqual([ok.body.id]);
  });

  it("stores the normalised proof", async () => {
    const pay = appPayment();
    const { t, claimId } = await claimedTester();
    const r = await submitProof(t, claimId, { invoice: ` ${pay.invoice} `, preimage: pay.preimage.slice(2).toUpperCase() });
    expect(r.body.status).toBe("approved");
    const row = await env.h.db.selectFrom("submission").select(["payment_proof", "evidence_sha256"]).where("id", "=", r.body.id).executeTakeFirstOrThrow();
    expect(row.payment_proof).toEqual({ invoice: pay.invoice, preimage: pay.preimage, paymentHash: pay.paymentHash });
    expect(row.evidence_sha256).toBe(await paymentProofEvidenceSha256({ invoice: pay.invoice, preimage: pay.preimage }));
  });
});

describe("forged payment proofs", () => {
  const forge = (patch: { signed?: boolean; payeePubkey?: string }) => {
    const p = newPreimage();
    return { invoice: fakeInvoice({ amount: 10n * 100_000_000n, paymentHash: p.paymentHash, payeePubkey: APP_NODE, description: "test purchase", ...patch }), preimage: p.preimage };
  };

  it("never approves or pays an invoice the app did not sign, and the tester can still prove a real payment", async () => {
    const { t, claimId } = await claimedTester();
    for (const proof of [forge({ signed: false }), forge({ payeePubkey: t.pubkey }), forge({ signed: false, payeePubkey: t.pubkey })]) {
      const r = await submitProof(t, claimId, proof);
      expect(r.status).toBe(400);
      expect(errorCode(r)).toBe("payment_not_verified");
      expect(r.raw).toContain("not issued by the app under test");
    }
    expect(await env.h.db.selectFrom("submission").select("id").where("claim_id", "=", claimId).execute()).toEqual([]);
    const real = appPayment();
    expect((await submitProof(t, claimId, { invoice: real.invoice, preimage: real.preimage })).body.status).toBe("approved");
  });

  it("refuses a receipt from before the tester started the step", async () => {
    const { t, claimId } = await claimedTester();
    const p = newPreimage();
    const invoice = fakeInvoice({ amount: 10n * 100_000_000n, paymentHash: p.paymentHash, payeePubkey: APP_NODE, description: "last month", createdAt: new Date(Date.now() - 30 * 86_400_000) });
    const r = await submitProof(t, claimId, { invoice, preimage: p.preimage });
    expect(errorCode(r)).toBe("payment_not_verified");
    expect(r.raw).toContain("older than this step");
  });

  it("refuses an unsigned payout invoice", async () => {
    const { t, claimId } = await claimedTester();
    const pay = appPayment();
    const proof = { invoice: pay.invoice, preimage: pay.preimage };
    const evidenceSha256 = await paymentProofEvidenceSha256(proof);
    const inv = testerInvoice(t, campaign.id, claimId, evidenceSha256, BigInt(stepOf(campaign, "make_payment").payoutShannons), { signed: false });
    const r = await call(env.h, "POST", `/api/claims/${claimId}/submit`, { user: t, body: { evidenceSha256, payoutInvoice: inv.invoice, paymentProof: proof } });
    expect(errorCode(r)).toBe("wrong_payee");
  });

  it("asks the tester to try again when Proba's node does not answer, and keeps the claim open", async () => {
    const { t, claimId } = await claimedTester();
    const pay = appPayment();
    // Only the app's invoice fails: the payout invoice is checked first, on another path.
    const parse = env.h.hub.parseInvoice.bind(env.h.hub);
    const down = vi.spyOn(env.h.hub, "parseInvoice").mockImplementation((i) => (i === pay.invoice ? Promise.reject(new RpcTransportError("parse_invoice", "timeout", "timed out")) : parse(i)));
    const r = await submitProof(t, claimId, { invoice: pay.invoice, preimage: pay.preimage });
    down.mockRestore();
    expect(r.status).toBe(503);
    expect(errorCode(r)).toBe("node_unavailable");
    expect((await submitProof(t, claimId, { invoice: pay.invoice, preimage: pay.preimage })).body.status).toBe("approved");
  });
});
