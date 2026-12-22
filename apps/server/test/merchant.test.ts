import { describe, expect, it } from "vitest";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { FakeHub, fakeInvoice } from "../src/fiber/fake-hub.js";
import { RpcHub } from "../src/fiber/hub.js";
import { RpcRemoteError, RpcTransportError, type FiberRpc } from "../src/fiber/rpc.js";
import { SampleMerchant, ckbHash, preimageMatches, sampleMerchantDescription } from "../src/services/merchant.js";
import type { Campaign } from "../src/db/types.js";
import forged from "./data/forged-invoices.json" with { type: "json" };

const APP = "02".padEnd(66, "4");
const hub = new FakeHub();
/** Verifies proofs for a partner app node. */
const merchant = new SampleMerchant(hub, null);
/** Proba's own sample merchant is the campaign's app node; its node RPC is not needed to verify proofs. */
const sample = new SampleMerchant(hub, { rpc: {} as FiberRpc, pubkey: APP });
const campaign = { id: randomUUID(), app_node_pubkey: APP } as Campaign;
/** A claim started a minute ago, so an invoice made now is newer. */
const claimOf = (id: string = randomUUID(), created_at = new Date(Date.now() - 60_000)) => ({ id, created_at });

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
    expect(await merchant.verifyProof(campaign, claimOf(), { invoice, preimage: p.preimage })).toMatchObject({ ok: true, paymentHash: p.ckb });
  });

  it.each([
    ["wrong preimage", (p: ReturnType<typeof pre>) => ({ invoice: fakeInvoice({ amount: 10n, paymentHash: p.sha, description: "x", payeePubkey: APP }), preimage: pre().preimage }), "preimage does not match"],
    ["another payee", (p: ReturnType<typeof pre>) => ({ invoice: fakeInvoice({ amount: 10n, paymentHash: p.sha, description: "x", payeePubkey: "03".padEnd(66, "5") }), preimage: p.preimage }), "not issued by the app"],
    ["an unsigned invoice in the app's name", (p: ReturnType<typeof pre>) => ({ invoice: fakeInvoice({ amount: 10n, paymentHash: p.sha, description: "x", payeePubkey: APP, signed: false }), preimage: p.preimage }), "not issued by the app"],
    ["another network", (p: ReturnType<typeof pre>) => ({ invoice: fakeInvoice({ amount: 10n, paymentHash: p.sha, description: "x", payeePubkey: APP, currency: "Fibb" }), preimage: p.preimage }), "mainnet invoice, and this campaign runs on testnet"],
    ["garbage", (p: ReturnType<typeof pre>) => ({ invoice: "fibt1notaninvoice", preimage: p.preimage }), "not a Fiber invoice"],
  ])("rejects %s", async (_n, make, reason) => {
    const res = await merchant.verifyProof(campaign, claimOf(), make(pre()));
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
    expect(await sample.verifyProof(campaign, claimOf(claimId), proofFor(sampleMerchantDescription(claimId)))).toMatchObject({ ok: true, paymentHash: p.ckb });
    for (const description of [sampleMerchantDescription(randomUUID()), "test purchase", `${sampleMerchantDescription(claimId)} and more`]) {
      const res = await sample.verifyProof(campaign, claimOf(claimId), proofFor(description));
      expect(res).toEqual({ ok: false, code: "other_claim", reason: "This invoice was issued for another claim." });
    }
    // A partner app's invoices carry no claim id.
    expect((await merchant.verifyProof(campaign, claimOf(claimId), proofFor("test purchase"))).ok).toBe(true);
  });
});

/**
 * fnn's parse_invoice accepts an unsigned invoice, and checks a signature only against the first payee key it finds.
 * These are its recorded answers, so the checks run on exactly what the node says about a forgery.
 */
/** Kept apart from the forgeries: these invoices are genuine, but do not show that this step's payment was made. */
describe("genuine invoices that prove nothing for this step", () => {
  const proofAt = (createdAt: Date, patch: { udt?: boolean } = {}) => {
    const p = pre();
    return { invoice: fakeInvoice({ amount: 10n, paymentHash: p.sha, description: "x", payeePubkey: APP, createdAt, ...patch }), preimage: p.preimage };
  };

  it("refuses a receipt from before the step was started, allowing for the app's clock", async () => {
    const started = new Date();
    const old = await merchant.verifyProof(campaign, claimOf(undefined, started), proofAt(new Date(started.getTime() - 10 * 60_000)));
    expect(old.ok === false && old.reason).toContain("older than this step");
    expect((await merchant.verifyProof(campaign, claimOf(undefined, started), proofAt(new Date(started.getTime() - 2 * 60_000)))).ok).toBe(true);
  });

  it("refuses an invoice for another token", async () => {
    const res = await merchant.verifyProof(campaign, claimOf(), proofAt(new Date(), { udt: true }));
    expect(res.ok === false && res.reason).toContain("another token");
  });
});

describe("forged invoices, as fnn v0.10.1 parses them", () => {
  type Kind = keyof typeof forged.invoices;
  const node = (kind: Kind) =>
    new RpcHub({
      call: async (method: string) => {
        const f = forged.invoices[kind];
        if (!f.parsed) throw new RpcRemoteError(method, -32000, f.error ?? "error");
        return { invoice: f.parsed };
      },
    } as unknown as FiberRpc);
  const app = { id: randomUUID(), app_node_pubkey: forged.appNode } as Campaign;
  const verify = (kind: Kind) => new SampleMerchant(node(kind), null).verifyProof(app, claimOf(undefined, new Date(0)), { invoice: forged.invoices[kind].invoice, preimage: forged.invoices[kind].preimage });

  it("accepts the invoice the app's node really signed", async () => {
    expect(await verify("genuine")).toMatchObject({ ok: true, paymentHash: forged.invoices.genuine.parsed!.data.payment_hash });
  });

  it.each([
    ["unsigned", "not issued by the app"],
    ["double", "not issued by the app"], // signed by the forger's own key, with the app's key added after it
    ["no-payee", "not issued by the app"],
    ["double-app-first", "not a Fiber invoice"],
    ["wrong-key", "not a Fiber invoice"],
  ] as Array<[Kind, string]>)("refuses a forgery: %s", async (kind, reason) => {
    const res = await verify(kind);
    expect(res.ok === false && res.reason).toContain(reason);
  });

  it("reads the payee fnn would pay when an invoice names two", async () => {
    const parsed = await node("double").parseInvoice(forged.invoices.double.invoice);
    const payees = forged.invoices.double.parsed!.data.attrs.flatMap((a) => ("payee_public_key" in a ? [a.payee_public_key] : []));
    expect(payees).toHaveLength(2);
    expect(payees[1]).toBe(forged.appNode);
    expect(parsed.payeePubkey).toBe(payees[0]);
  });

  it("never asks fnn about text that cannot be an invoice", async () => {
    let asked = 0;
    const hubNode = new RpcHub({ call: async () => void asked++ } as unknown as FiberRpc);
    // A signed invoice with no data makes fnn v0.10.1 panic and drop the connection.
    for (const text of [`fibt1p${"q".repeat(109)}`, "fibt1", "lnbc1abc", "", `${forged.invoices.genuine.invoice} x`]) {
      await expect(hubNode.parseInvoice(text)).rejects.toBeInstanceOf(RpcRemoteError);
    }
    expect(asked).toBe(0);
  });

  it("does not call a payment false when the node cannot be reached", async () => {
    const down = new SampleMerchant(new RpcHub({ call: () => Promise.reject(new RpcTransportError("parse_invoice", "timeout", "timed out")) } as unknown as FiberRpc), null);
    await expect(down.verifyProof(app, claimOf(), { invoice: forged.invoices.genuine.invoice, preimage: "0x00" })).rejects.toBeInstanceOf(RpcTransportError);
  });
});
