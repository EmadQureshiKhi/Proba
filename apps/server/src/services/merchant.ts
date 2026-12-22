/**
 * make_payment steps. The tester's own wallet pays an invoice issued by the app under test; the preimage it
 * learns is cryptographic proof that the payment completed, so the step verifies itself.
 *
 * Proba runs a labelled sample merchant (its own fnn node) for demos. A partner app supplies its own node
 * pubkey on the campaign; its invoices are verified the same way (that node must have signed them).
 */
import { NETWORK_INFO, SAMPLE_SHOP_CKB, mentionsCode, shannonsToCkb } from "@proba/shared";
import { createHash, randomBytes } from "node:crypto";
import { blake2b } from "@noble/hashes/blake2.js";
import type { Campaign, Claim } from "../db/types.js";
import { issuedBy, type HubFiber, type ParsedInvoice } from "../fiber/hub.js";
import { FiberRpc, RpcRemoteError } from "../fiber/rpc.js";
import { conflict } from "../http/errors.js";
import type { PaymentProof, PaymentRules, PaymentSteps, ProofRefusal } from "./funding.js";

const CKB = 100_000_000n;
export const SAMPLE_PURCHASE_SHANNONS = BigInt(SAMPLE_SHOP_CKB) * CKB;

/** How far behind an app server's clock may run when it dates an invoice. */
const APP_CLOCK_SKEW_MS = 5 * 60_000;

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
      throw conflict("app_issues_invoices", "This app issues its own invoices: pay inside the app, then paste the invoice and preimage.");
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

  /** Whether this invoice, once paid, would prove this step. Every refusal says what the tester can do. */
  async checkInvoice(campaign: Campaign, claim: Pick<Claim, "id" | "created_at">, invoice: string, rules: PaymentRules = {}): Promise<{ ok: true; parsed: ParsedInvoice } | ProofRefusal> {
    const no = (code: string, reason: string): ProofRefusal => ({ ok: false, code, reason });
    const text = invoice.trim();
    const here = NETWORK_INFO[this.hub.network];
    let parsed: ParsedInvoice;
    try {
      parsed = await this.hub.parseInvoice(text);
    } catch (err) {
      // Only the node's own answer says the invoice is bad; an unreachable node says nothing about the payment.
      if (!(err instanceof RpcRemoteError)) throw err;
      return no("not_an_invoice", `That is not a Fiber invoice. Copy the whole text from the app: it starts with "${here.invoiceCurrency.toLowerCase()}".`);
    }
    if (parsed.currency !== here.invoiceCurrency) {
      const other = Object.values(NETWORK_INFO).find((n) => n.invoiceCurrency === parsed.currency);
      return no("wrong_network", `This is a ${other ? other.label.toLowerCase() : "different network's"} invoice, and this campaign runs on ${here.label.toLowerCase()}. Switch the app to ${here.label.toLowerCase()} and pay a new invoice there.`);
    }
    const appNode = campaign.app_node_pubkey?.replace(/^0x/, "").toLowerCase();
    if (!appNode || !issuedBy(parsed, appNode)) return no("other_app", "This invoice was not issued by the app under test. Copy the one the app shows you for this step.");
    if (parsed.udt) return no("wrong_token", "This invoice asks for another token. The step needs a payment in CKB.");
    // An old receipt (the tester's own or a friend's) says nothing about this step.
    if (parsed.createdAt.getTime() < claim.created_at.getTime() - APP_CLOCK_SKEW_MS) {
      return no("invoice_too_old", "This invoice is older than this step. Pay a new invoice in the app, then submit that one.");
    }
    // The sample merchant issues one invoice per claim; a payment for another claim proves nothing about this one.
    if (this.merchant && appNode === this.merchant.pubkey && parsed.description !== sampleMerchantDescription(claim.id)) {
      return no("other_claim", "This invoice was issued for another claim.");
    }
    if (rules.code && !mentionsCode(parsed.description ?? "", rules.code)) {
      return no("code_missing", `This invoice does not carry your code ${rules.code}. Open the app with the button in this step, so the app knows it is you, then get a new invoice.`);
    }
    if (rules.minShannons && (parsed.amount === null || parsed.amount < rules.minShannons)) {
      const asked = `The step asks for a payment of ${shannonsToCkb(rules.minShannons)} CKB or more`;
      return no("amount_too_low", parsed.amount === null ? `${asked}, and this invoice names no amount.` : `${asked}, and this invoice is for ${shannonsToCkb(parsed.amount)} CKB.`);
    }
    return { ok: true, parsed };
  }

  /**
   * Checks the proof itself. Whether the payment was already used is decided inside the submission transaction
   * (payment_proof_seen), where concurrent submissions of one payment cannot both pass. An expired invoice is fine
   * here: the preimage only exists because it was paid.
   */
  async verifyProof(campaign: Campaign, claim: Pick<Claim, "id" | "created_at">, proof: PaymentProof, rules: PaymentRules = {}): ReturnType<PaymentSteps["verifyProof"]> {
    const inv = await this.checkInvoice(campaign, claim, proof.invoice, rules);
    if (!inv.ok) return inv;
    if (!preimageMatches(inv.parsed, proof.preimage)) {
      return { ok: false, code: "wrong_preimage", reason: "The preimage does not match this invoice, so the payment is not proven. Copy both from the same payment." };
    }
    return { ok: true, paymentHash: inv.parsed.paymentHash.toLowerCase(), amountShannons: inv.parsed.amount, description: inv.parsed.description };
  }
}
