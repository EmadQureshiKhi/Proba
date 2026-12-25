/**
 * Keeps Proba's own demo and practice campaigns funded. The demo builder is a server-side fnn node that Proba runs (labelled
 * in the UI); whenever one of its campaigns requests a tranche (at creation, or a replacement near a hold's
 * deadline), this pays the hold invoice from that node with the pinned TLC limit, exactly as a builder's browser does.
 * When a demo campaign closes, its refund of unused budget is a payout to that node: this issues the refund invoice
 * from the node (with the exact description the payout carries), as a builder's browser wallet does.
 */
import { randomBytes } from "node:crypto";
import { NETWORK_INFO, type Network } from "@proba/shared";
import type { Db } from "../db/index.js";
import type { FiberRpc } from "../fiber/rpc.js";
import type { PayoutService } from "./payouts.js";

export class DemoFunder {
  private readonly paid = new Set<string>();

  constructor(
    private readonly db: Db,
    private readonly builderRpc: FiberRpc,
    private readonly builderPubkey: string,
    private readonly payouts?: PayoutService,
    private readonly network: Network = "testnet",
  ) {}

  /** Refunds (and any other payout) owed to the demo builder node: issue the invoice from that node. */
  async invoiceRefunds(): Promise<number> {
    if (!this.payouts) return 0;
    const due = await this.db
      .selectFrom("payout")
      .innerJoin("fiber_node", (j) => j.onRef("fiber_node.account_id", "=", "payout.payee_account_id").on("fiber_node.retired_at", "is", null))
      .select(["payout.id", "payout.amount_shannons", "payout.deposit_shannons", "payout.description"])
      .where("fiber_node.pubkey", "=", this.builderPubkey)
      .where("payout.status", "in", ["needs_invoice", "superseded"])
      .execute();
    let n = 0;
    for (const p of due) {
      const amount = p.amount_shannons - p.deposit_shannons;
      const r = await this.builderRpc.call<{ invoice_address: string }>("new_invoice", [
        {
          amount: `0x${amount.toString(16)}`,
          currency: NETWORK_INFO[this.network].invoiceCurrency,
          description: p.description ?? "",
          payment_preimage: `0x${randomBytes(32).toString("hex")}`,
          hash_algorithm: "sha256",
          expiry: `0x${(7 * 86_400).toString(16)}`,
        },
      ]);
      const parsed = await this.payouts.validateInvoice(r.invoice_address, { amount, description: p.description ?? "", payeePubkey: this.builderPubkey, minRemainingS: 3600 });
      await this.db.transaction().execute(async (tx) => {
        await tx.updateTable("payout").set({ payee_pubkey: this.builderPubkey }).where("id", "=", p.id).execute();
        await this.payouts!.attachInvoice(tx, p.id, parsed);
      });
      n++;
    }
    if (n) this.payouts.kick();
    return n;
  }

  async run(): Promise<number> {
    await this.invoiceRefunds().catch(() => 0);
    const due = await this.db
      .selectFrom("tranche")
      .innerJoin("campaign", "campaign.id", "tranche.campaign_id")
      .innerJoin("fiber_node", (j) => j.onRef("fiber_node.account_id", "=", "campaign.builder_id").on("fiber_node.retired_at", "is", null))
      .select(["tranche.id", "tranche.payment_hash", "tranche.invoice", "tranche.tlc_expiry_limit_ms"])
      .where("tranche.status", "=", "requested")
      .where("tranche.invoice", "is not", null)
      .where((eb) => eb.or([eb("campaign.demo", "=", true), eb("campaign.standing_key", "is not", null)]))
      .where("fiber_node.pubkey", "=", this.builderPubkey)
      .execute();
    let n = 0;
    for (const t of due) {
      if (this.paid.has(t.id)) continue;
      try {
        await this.builderRpc.call("send_payment", [{ invoice: t.invoice, tlc_expiry_limit: `0x${t.tlc_expiry_limit_ms.toString(16)}` }]);
        this.paid.add(t.id);
        n++;
      } catch (err) {
        // A repeat send for a hash already in flight is refused by fnn: that is fine, the hold is on its way.
        if (/already exists/i.test((err as Error).message)) this.paid.add(t.id);
      }
    }
    return n;
  }
}
