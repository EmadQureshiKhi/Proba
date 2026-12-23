/**
 * In-memory HubFiber for tests. Invoices are plain JSON strings ("fake:" + base64) so tests can build
 * any invoice they need; payments succeed instantly unless a script says otherwise.
 */
import { NETWORK_INFO, type Network } from "@proba/shared";
import { createHash, randomBytes } from "node:crypto";
import type { HubChannel, HubFiber, HubNodeInfo, InvoiceStatus, NewHoldInvoice, ParsedInvoice, PaymentState } from "./hub.js";
import { RpcRemoteError, RpcTransportError } from "./rpc.js";

export interface FakeInvoiceFields {
  currency?: string;
  amount: bigint;
  paymentHash: string;
  description: string;
  payeePubkey: string;
  hashAlgorithm?: "sha256" | "ckb_hash";
  /** False for an invoice without a signature, which anyone can write in any payee's name. */
  signed?: boolean;
  udt?: boolean;
  expiresInS?: number;
  createdAt?: Date;
  /** Preimage known to the payee; the fake hub reveals it on a successful payment. */
  preimage?: string;
}

export function fakeInvoice(f: FakeInvoiceFields): string {
  return `fake:${Buffer.from(JSON.stringify({ ...f, amount: f.amount.toString(), createdAt: (f.createdAt ?? new Date()).toISOString() })).toString("base64url")}`;
}

export function newPreimage(): { preimage: string; paymentHash: string } {
  const pre = randomBytes(32);
  return { preimage: `0x${pre.toString("hex")}`, paymentHash: `0x${createHash("sha256").update(pre).digest("hex")}` };
}

type SendScript = "success" | "fail" | "timeout" | "inflight" | "no_path" | "rate_limited";

export class FakeHub implements HubFiber {
  constructor(readonly network: Network = "testnet") {}
  readonly pubkey = "02".padEnd(66, "a");
  readonly onlinePeers = new Set<string>();
  /** Each peer's current channel; earlier ones, closed or closing, are in `oldChannels`. */
  readonly channels = new Map<string, HubChannel>();
  readonly oldChannels: HubChannel[] = [];
  readonly holdInvoices = new Map<string, { status: InvoiceStatus; amount: bigint; description: string; preimage?: string }>();
  /** Payers (by hold payment hash) whose node is offline: a settle is accepted but only completes on reconnect. */
  readonly offlinePayers = new Set<string>();
  readonly payments = new Map<string, PaymentState>();
  readonly sendLog: string[] = [];
  readonly settleLog: string[] = [];
  readonly cancelLog: string[] = [];
  /** Per payment hash, the outcomes of successive send_payment calls (default: success). */
  readonly sendScripts = new Map<string, SendScript[]>();
  private now = () => new Date();

  async nodeInfo(): Promise<HubNodeInfo> {
    return { pubkey: this.pubkey, version: "fake", peersCount: this.onlinePeers.size, channelCount: this.channels.size, autoAcceptAmount: 6000n * 100_000_000n, defaultFundingLockArgs: "0x" };
  }

  async newHoldInvoice(p: NewHoldInvoice): Promise<string> {
    this.holdInvoices.set(p.paymentHash, { status: "Open", amount: p.amount, description: p.description });
    return fakeInvoice({ amount: p.amount, paymentHash: p.paymentHash, description: p.description, payeePubkey: this.pubkey, expiresInS: p.expirySeconds });
  }

  /** Test helper: the builder's node paid a hold invoice; its TLC expires `expiresInMs` from now. */
  receiveHold(paymentHash: string, payerPubkey = "03".padEnd(66, "e"), expiresInMs = 10 * 3_600_000): void {
    const inv = this.holdInvoices.get(paymentHash);
    if (!inv) throw new Error("unknown hold invoice");
    inv.status = "Received";
    if (!this.channels.has(payerPubkey)) this.addPayee(payerPubkey, 6000n * 100_000_000n);
    const channel = this.channels.get(payerPubkey)!;
    channel.pendingTlcs.push({ id: BigInt(channel.pendingTlcs.length), amount: inv.amount, paymentHash, expiry: new Date(this.now().getTime() + expiresInMs), status: "received" });
    channel.receivedTlcBalance += inv.amount;
    channel.remoteBalance += inv.amount;
  }

  async getInvoiceStatus(paymentHash: string): Promise<InvoiceStatus | null> {
    return this.holdInvoices.get(paymentHash)?.status ?? null;
  }

  async settleInvoice(paymentHash: string, preimage: string): Promise<void> {
    const inv = this.holdInvoices.get(paymentHash);
    if (!inv) throw new RpcRemoteError("settle_invoice", -32000, "Invoice not found");
    // Mirrors fnn v0.10.1's wording.
    if (inv.status === "Cancelled") throw new RpcRemoteError("settle_invoice", -32000, "Invoice is already cancelled");
    if (inv.status === "Expired") throw new RpcRemoteError("settle_invoice", -32000, "Invoice is already expired");
    if (inv.status !== "Received") throw new RpcRemoteError("settle_invoice", -32000, `invoice status ${inv.status}`);
    if (inv.preimage) throw new RpcRemoteError("settle_invoice", -32000, "payment preimage already exists");
    const h = `0x${createHash("sha256").update(Buffer.from(preimage.slice(2), "hex")).digest("hex")}`;
    if (h !== paymentHash) throw new RpcRemoteError("settle_invoice", -32000, "Hash mismatch");
    inv.preimage = preimage;
    this.settleLog.push(paymentHash);
    if (!this.offlinePayers.has(paymentHash)) this.completeSettlement(paymentHash);
  }

  /** Test helper: the payer reconnects and the settled TLC completes. */
  completeSettlement(paymentHash: string): void {
    const inv = this.holdInvoices.get(paymentHash);
    if (!inv?.preimage) return;
    inv.status = "Paid";
    this.offlinePayers.delete(paymentHash);
    for (const c of [...this.channels.values(), ...this.oldChannels]) c.pendingTlcs = c.pendingTlcs.filter((t) => t.paymentHash !== paymentHash);
  }

  /** Test helper: a held TLC disappears (failed back, or the payer's channel closed). */
  dropHold(paymentHash: string): void {
    for (const c of this.channels.values()) c.pendingTlcs = c.pendingTlcs.filter((t) => t.paymentHash !== paymentHash);
  }

  async cancelInvoice(paymentHash: string): Promise<void> {
    const inv = this.holdInvoices.get(paymentHash);
    if (!inv) throw new RpcRemoteError("cancel_invoice", -32000, "Invoice not found");
    if (inv.status === "Paid") throw new RpcRemoteError("cancel_invoice", -32000, "invoice can not be canceled, current status: Paid");
    if (inv.preimage) throw new RpcRemoteError("cancel_invoice", -32000, "invoice can not be canceled because payment preimage already exists");
    inv.status = "Cancelled";
    for (const c of this.channels.values()) c.pendingTlcs = c.pendingTlcs.filter((t) => t.paymentHash !== paymentHash);
    this.cancelLog.push(paymentHash);
  }

  async parseInvoice(invoice: string): Promise<ParsedInvoice> {
    if (!invoice.startsWith("fake:")) throw new RpcRemoteError("parse_invoice", -32000, "invalid invoice");
    const f = JSON.parse(Buffer.from(invoice.slice(5), "base64url").toString()) as Omit<FakeInvoiceFields, "amount" | "createdAt"> & { amount: string; createdAt: string };
    const createdAt = new Date(f.createdAt);
    return {
      invoice,
      currency: f.currency ?? NETWORK_INFO[this.network].invoiceCurrency,
      amount: BigInt(f.amount),
      paymentHash: f.paymentHash,
      description: f.description,
      createdAt,
      expiresAt: new Date(createdAt.getTime() + (f.expiresInS ?? 7 * 86_400) * 1000),
      payeePubkey: f.payeePubkey,
      signed: f.signed ?? true,
      udt: f.udt ?? false,
      hashAlgorithm: f.hashAlgorithm ?? "sha256",
      finalExpiryDeltaMs: 9_600_000n,
    };
  }

  /** Nodes the public graph knows, by pubkey. */
  readonly graph = new Map<string, { name: string | null; publicChannels: number }>();
  async graphNode(pubkey: string): Promise<{ announced: boolean; name: string | null; publicChannels: number }> {
    const n = this.graph.get(pubkey);
    return n ? { announced: true, ...n } : { announced: false, name: null, publicChannels: 0 };
  }

  readonly sendParams: Array<{ invoice: string; tlcExpiryLimitMs?: bigint }> = [];

  async sendPayment(p: { invoice: string; tlcExpiryLimitMs?: bigint }): Promise<PaymentState> {
    this.sendParams.push(p);
    const inv = await this.parseInvoice(p.invoice);
    const f = JSON.parse(Buffer.from(p.invoice.slice(5), "base64url").toString()) as { preimage?: string };
    this.sendLog.push(inv.paymentHash);
    const existing = this.payments.get(inv.paymentHash);
    if (existing && existing.status !== "Failed") {
      throw new RpcRemoteError("send_payment", -32000, `Payment session already exists with payment session status: ${existing.status}`);
    }
    const script = this.sendScripts.get(inv.paymentHash)?.shift() ?? "success";
    const base = { paymentHash: inv.paymentHash, fee: 0n, createdAt: this.now(), updatedAt: this.now(), preimage: null, failedError: null };
    switch (script) {
      case "rate_limited":
        throw new RpcTransportError("send_payment", "rate_limited", "HTTP 429 from fnn", 429);
      case "timeout": {
        // fnn accepted it but the HTTP response was lost; the payment goes through.
        this.payments.set(inv.paymentHash, { ...base, status: "Success", preimage: f.preimage ?? null });
        throw new RpcTransportError("send_payment", "timeout", "request timed out");
      }
      case "no_path":
        throw new RpcRemoteError("send_payment", -32000, "Send payment error: Failed to build route, PathFind error: no path found");
      case "fail":
        this.payments.set(inv.paymentHash, { ...base, status: "Failed", failedError: "WaitingTlcAck" });
        return this.payments.get(inv.paymentHash)!;
      case "inflight":
        this.payments.set(inv.paymentHash, { ...base, status: "Inflight" });
        return this.payments.get(inv.paymentHash)!;
      default:
        this.payments.set(inv.paymentHash, { ...base, status: "Success", preimage: f.preimage ?? null });
        return this.payments.get(inv.paymentHash)!;
    }
  }

  /** Test helper: complete an Inflight payment. */
  completeInflight(paymentHash: string, preimage: string): void {
    const p = this.payments.get(paymentHash);
    if (p) this.payments.set(paymentHash, { ...p, status: "Success", preimage, updatedAt: this.now() });
  }

  async getPayment(paymentHash: string): Promise<PaymentState | null> {
    return this.payments.get(paymentHash) ?? null;
  }

  async listChannels(p: { pubkey?: string; includeClosed?: boolean } = {}): Promise<HubChannel[]> {
    // Like fnn: closed channels, and those whose closing transaction is out, only when asked for.
    return [...this.channels.values(), ...this.oldChannels].filter((c) => (!p.pubkey || c.peerPubkey === p.pubkey) && (p.includeClosed || (c.stateName !== "Closed" && c.close !== "published")));
  }

  async listPeers(): Promise<Array<{ pubkey: string; address: string }>> {
    return [...this.onlinePeers].map((pubkey) => ({ pubkey, address: "/fake" }));
  }

  async abandonChannel(channelId: string): Promise<void> {
    const [key, c] = [...this.channels].find(([, x]) => x.channelId === channelId) ?? [];
    if (!c) throw new RpcRemoteError("abandon_channel", -32000, `Channel ${channelId} not found`);
    if (!["NegotiatingFunding", "CollaboratingFundingTx", "SigningCommitment"].includes(c.stateName)) throw new RpcRemoteError("abandon_channel", -32000, `Channel ${channelId} is in state ${c.stateName}, cannot be abandoned`);
    this.channels.delete(key!);
  }

  readonly closed: Array<{ channelId: string; force: boolean }> = [];
  async closeChannel(channelId: string, force: boolean): Promise<void> {
    this.closed.push({ channelId, force });
    for (const c of this.channels.values()) if (c.channelId === channelId) Object.assign(c, { stateName: "Closed", close: force ? "alone" : "agreed", closeTxHash: `0x${"cc".repeat(32)}` });
  }

  /** Test helper: the hub closes this peer's channel alone, as fnn does when a payment stays unanswered. */
  forceClose(pubkey: string, stateName: "ShuttingDown" | "Closed" = "ShuttingDown"): HubChannel {
    const c = this.channels.get(pubkey)!;
    Object.assign(c, { stateName, close: stateName === "Closed" ? "alone" : "published", closeTxHash: `0x${"cc".repeat(32)}` });
    this.channels.delete(pubkey);
    this.oldChannels.push(c);
    return c;
  }

  async connectPeer(): Promise<void> {}

  async disconnectPeer(pubkey: string): Promise<void> {
    this.onlinePeers.delete(pubkey);
  }

  async openChannel(): Promise<string> {
    return `0x${randomBytes(32).toString("hex")}`;
  }

  /** Test helper: a payee with a ready channel and `outbound` shannons the hub can send. */
  addPayee(pubkey: string, outbound = 6000n * 100_000_000n, online = true): void {
    if (online) this.onlinePeers.add(pubkey);
    this.channels.set(pubkey, {
      channelId: `0x${randomBytes(32).toString("hex")}`,
      peerPubkey: pubkey,
      isPublic: false,
      isAcceptor: true,
      stateName: "ChannelReady",
      localBalance: outbound,
      remoteBalance: 400n * 100_000_000n,
      offeredTlcBalance: 0n,
      receivedTlcBalance: 0n,
      pendingTlcs: [],
      enabled: true,
      createdAt: this.now(),
      outpoint: null,
      failureDetail: null,
      closeTxHash: null,
      close: null,
      settled: false,
    });
  }
}
