/**
 * Custodial fallback wallet (labelled custodial in the UI): for devices that cannot run a browser Fiber node.
 * Proba's custody node issues invoices and pays on this account's behalf; the money is held by Proba.
 * Same WalletController interface, so every screen works unchanged.
 */
import { api } from "../api/client";
import type { InvoiceRequestDto } from "@proba/shared";
import { LOCKED_STATE, type PayResult, type WalletController, type WalletState } from "./controller";

export class CustodialWalletController implements WalletController {
  private state: WalletState = { ...LOCKED_STATE };
  private readonly listeners = new Set<(s: WalletState) => void>();
  private timer: ReturnType<typeof setInterval> | null = null;

  getState(): WalletState {
    return this.state;
  }

  subscribe(listener: (s: WalletState) => void): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => this.listeners.delete(listener);
  }

  private set(patch: Partial<WalletState>): void {
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l(this.state);
  }

  async start(): Promise<void> {
    this.set({ phase: "starting", detail: "Opening your custodial wallet" });
    try {
      await api("/api/me/custodial", { method: "POST" });
      await this.refresh();
    } catch (err) {
      this.set({ phase: "error", error: (err as Error).message, detail: null });
      throw err;
    }
    this.set({ phase: "ready", online: true, detail: "Custodial wallet: Proba holds this balance for you", deviceKey: false });
    this.timer = setInterval(() => void this.refresh().then(() => this.fulfilInvoiceRequests()).catch(() => undefined), 15_000);
    await this.fulfilInvoiceRequests().catch(() => undefined);
  }

  private async refresh(): Promise<void> {
    const r = await api<{ balanceShannons: string }>("/api/me/custodial");
    this.set({ channel: { state: "Custodial", spendableShannons: BigInt(r.balanceShannons), receivableShannons: 0n } });
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.set({ ...LOCKED_STATE });
  }

  issueInvoice(amountShannons: bigint, description: string): Promise<{ invoice: string; paymentHash: string }> {
    return api("/api/me/custodial/invoice", { body: { amountShannons: amountShannons.toString(), description } });
  }

  async payInvoice(invoice: string): Promise<PayResult> {
    const r = await api<PayResult>("/api/me/custodial/pay", { body: { invoice } });
    await this.refresh().catch(() => undefined);
    return r;
  }

  async fulfilInvoiceRequests(): Promise<number> {
    const { requests } = await api<{ requests: InvoiceRequestDto[] }>("/api/me/invoice-requests");
    for (const r of requests) {
      const inv = await this.issueInvoice(BigInt(r.amountShannons), r.description);
      await api(`/api/payouts/${r.payoutId}/invoice`, { body: { invoice: inv.invoice } });
    }
    return requests.length;
  }
}
