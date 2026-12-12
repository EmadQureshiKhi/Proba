import { describe, expect, it } from "vitest";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { FakeHub, fakeInvoice } from "../src/fiber/fake-hub.js";
import type { FiberRpc } from "../src/fiber/rpc.js";
import { SampleMerchant, ckbHash, preimageMatches, sampleMerchantDescription } from "../src/services/merchant.js";
import type { Campaign } from "../src/db/types.js";

const APP = "02".padEnd(66, "4");
const hub = new FakeHub();
/** Verifies proofs for a partner app node. */
const merchant = new SampleMerchant(hub, null);
/** Proba's own sample merchant is the campaign's app node; its node RPC is not needed to verify proofs. */
const sample = new SampleMerchant(hub, { rpc: {} as FiberRpc, pubkey: APP });
const campaign = { id: randomUUID(), app_node_pubkey: APP } as Campaign;

function pre() {
  const p = randomBytes(32);
  return { preimage: `0x${p.toString("hex")}`, sha: `0x${createHash("sha256").update(p).digest("hex")}`, ckb: ckbHash(p) };
}

describe("payment-step proofs", () => {
  it("computes CKB's blake2b-256 default hash", () => {
    expect(ckbHash(new Uint8Array())).toBe("0x44f4c69744d5f8c55d642062949dcae49bc4e7ef43d388c5a12f42b5633d163e");
  });

  it("matches a preimage under the invoice's own hash algorithm", () => {
    const p = pre();
    expect(preimageMatches({ paymentHash: p.sha, hashAlgorithm: "sha256" }, p.preimage)).toBe(true);
    expect(preimageMatches({ paymentHash: p.ckb, hashAlgorithm: "ckb_hash" }, p.preimage)).toBe(true);
    expect(preimageMatches({ paymentHash: p.ckb, hashAlgorithm: "sha256" }, p.preimage)).toBe(false);
    expect(preimageMatches({ paymentHash: p.sha, hashAlgorithm: "sha256" }, "0x1234")).toBe(false);
  });

  it("accepts a CkbHash invoice paid to the app node with the right preimage", async () => {
    const p = pre();
    const invoice = fakeInvoice({ amount: 10n, paymentHash: p.ckb, description: "test purchase", payeePubkey: APP, hashAlgorithm: "ckb_hash" });
    expect(await merchant.verifyProof(campaign, randomUUID(), { invoice, preimage: p.preimage })).toEqual({ ok: true, paymentHash: p.ckb });
  });

  it.each([
    ["wrong preimage", (p: ReturnType<typeof pre>) => ({ invoice: fakeInvoice({ amount: 10n, paymentHash: p.sha, description: "x", payeePubkey: APP }), preimage: pre().preimage }), "preimage does not match"],
    ["another payee", (p: ReturnType<typeof pre>) => ({ invoice: fakeInvoice({ amount: 10n, paymentHash: p.sha, description: "x", payeePubkey: "03".padEnd(66, "5") }), preimage: p.preimage }), "not issued by the app"],
    ["another network", (p: ReturnType<typeof pre>) => ({ invoice: fakeInvoice({ amount: 10n, paymentHash: p.sha, description: "x", payeePubkey: APP, currency: "Fibb" }), preimage: p.preimage }), "another network"],
    ["garbage", (p: ReturnType<typeof pre>) => ({ invoice: "fibt1notaninvoice", preimage: p.preimage }), "not a valid"],
  ])("rejects %s", async (_n, make, reason) => {
    const res = await merchant.verifyProof(campaign, randomUUID(), make(pre()));
    expect(res.ok).toBe(false);
    expect(res.ok === false && res.reason).toContain(reason);
  });

  it("accepts a preimage in any hex encoding", async () => {
    const p = pre();
    const bare = p.preimage.slice(2);
    for (const preimage of [bare, `0x${bare.toUpperCase()}`, `0X${bare}`]) {
      expect(preimageMatches({ paymentHash: p.sha, hashAlgorithm: "sha256" }, preimage)).toBe(true);
    }
    expect(preimageMatches({ paymentHash: p.sha, hashAlgorithm: "sha256" }, `${bare.slice(0, 63)}g`)).toBe(false);
  });

  it("binds a sample-merchant payment to the claim its invoice was issued for", async () => {
    const p = pre();
    const claimId = randomUUID();
    const proofFor = (description: string) => ({ invoice: fakeInvoice({ amount: 10n, paymentHash: p.ckb, description, payeePubkey: APP, hashAlgorithm: "ckb_hash" }), preimage: p.preimage });
    expect(await sample.verifyProof(campaign, claimId, proofFor(sampleMerchantDescription(claimId)))).toEqual({ ok: true, paymentHash: p.ckb });
    for (const description of [sampleMerchantDescription(randomUUID()), "test purchase", `${sampleMerchantDescription(claimId)} and more`]) {
      const res = await sample.verifyProof(campaign, claimId, proofFor(description));
      expect(res).toEqual({ ok: false, reason: "This invoice was issued for another claim." });
    }
    // A partner app's invoices carry no claim id.
    expect((await merchant.verifyProof(campaign, claimId, proofFor("test purchase"))).ok).toBe(true);
  });
});
