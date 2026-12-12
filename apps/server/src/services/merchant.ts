/**
 * make_payment steps. The tester's own wallet pays an invoice issued by the app under test; the preimage it
 * learns is cryptographic proof that the payment completed, so the step verifies itself.
 *
 * Proba runs a labelled sample merchant (its own fnn node) for demos. A partner app supplies its own node
 * pubkey on the campaign; its invoices are verified the same way (payee must be that node).
 */
import { NETWORK_INFO } from "@proba/shared";
import { createHash, randomBytes } from "node:crypto";
import { blake2b } from "@noble/hashes/blake2.js";
import type { Campaign } from "../db/types.js";
import type { HubFiber, ParsedInvoice } from "../fiber/hub.js";
import { FiberRpc, RpcRemoteError } from "../fiber/rpc.js";
import type { PaymentProof, PaymentSteps } from "./funding.js";

const CKB = 100_000_000n;
export const SAMPLE_PURCHASE_SHANNONS = 10n * CKB;

/** CKB's default hash: blake2b-256 personalised with "ckb-default-hash". */
export function ckbHash(bytes: Uint8Array): string {
  return `0x${Buffer.from(blake2b(bytes, { dkLen: 32, personalization: new TextEncoder().encode("ckb-default-hash") })).toString("hex")}`;
}

/** The description the sample merchant writes into each claim's invoice; its proofs must carry the same claim id. */
export function sampleMerchantDescription(claimId: string): string {
  return `Proba sample merchant: test purchase for claim ${claimId}`;
}

export function preimageMatches(parsed: Pick<ParsedInvoice, "paymentHash" | "hashAlgorithm">, preimage: string): boolean {
  const hex = preimage.trim().replace(/^0x/i, "");
  if (!/^[0-9a-f]{64}$/i.test(hex)) return false;
  const bytes = Buffer.from(hex, "hex");
  const h = parsed.hashAlgorithm === "sha256" ? `0x${createHash("sha256").update(bytes).digest("hex")}` : ckbHash(bytes);
  return h.toLowerCase() === parsed.paymentHash.toLowerCase();
}

export class SampleMerchant implements PaymentSteps {
  constructor(
    private readonly hub: HubFiber,
    /** The sample merchant's own node; null when only partner nodes are used. */
    private readonly merchant: { rpc: FiberRpc; pubkey: string } | null,
  ) {}

  get pubkey(): string | null {
    return this.merchant?.pubkey ?? null;
  }

  async invoiceForClaim(campaign: Campaign, claimId: string): Promise<{ invoice: string; amountShannons: bigint }> {
    const appNode = campaign.app_node_pubkey?.replace(/^0x/, "").toLowerCase();
    if (!this.merchant || appNode !== this.merchant.pubkey) {
      throw new RpcRemoteError("new_invoice", 0, "This app issues its own invoices: pay inside the app, then paste the invoice and preimage.");
    }
    const r = await this.merchant.rpc.call<{ invoice_address: string }>("new_invoice", [{
      amount: `0x${SAMPLE_PURCHASE_SHANNONS.toString(16)}`,
      currency: NETWORK_INFO[this.hub.network].invoiceCurrency,
      description: sampleMerchantDescription(claimId),
      payment_preimage: `0x${randomBytes(32).toString("hex")}`,
      // The merchant keeps fnn's default CkbHash, so proof checking must honour each invoice's algorithm.
      expiry: "0xe10",
      allow_trampoline_routing: true,
    }]);
    return { invoice: r.invoice_address, amountShannons: SAMPLE_PURCHASE_SHANNONS };
  }

  /**
   * Checks the proof itself. Whether the payment was already used is decided inside the submission transaction
   * (payment_proof_seen), where concurrent submissions of one payment cannot both pass.
   */
  async verifyProof(campaign: Campaign, claimId: string, proof: PaymentProof): Promise<{ ok: true; paymentHash: string } | { ok: false; reason: string }> {
    let parsed: ParsedInvoice;
    try {
      parsed = await this.hub.parseInvoice(proof.invoice.trim());
    } catch {
      return { ok: false, reason: "That is not a valid Fiber invoice." };
    }
    if (parsed.currency !== NETWORK_INFO[this.hub.network].invoiceCurrency) return { ok: false, reason: "This invoice is for another network." };
    const appNode = campaign.app_node_pubkey?.replace(/^0x/, "").toLowerCase();
    if (!appNode || parsed.payeePubkey?.toLowerCase() !== appNode) return { ok: false, reason: "This invoice was not issued by the app under test." };
    // The sample merchant issues one invoice per claim; a payment for another claim proves nothing about this one.
    if (this.merchant && appNode === this.merchant.pubkey && parsed.description !== sampleMerchantDescription(claimId)) {
      return { ok: false, reason: "This invoice was issued for another claim." };
    }
    if (!preimageMatches(parsed, proof.preimage)) return { ok: false, reason: "The preimage does not match the invoice, so the payment is not proven." };
    return { ok: true, paymentHash: parsed.paymentHash.toLowerCase() };
  }
}
