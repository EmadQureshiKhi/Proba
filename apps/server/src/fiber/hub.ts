/**
 * The hub as Proba's services see it: a narrow, normalised interface over fnn's JSON-RPC.
 * Amounts are bigint shannons, times are Dates, and "not found" is null rather than an error.
 * Services depend on HubFiber only, so tests run against FakeHub without a node.
 */
import { NETWORK_INFO, type Network } from "@proba/shared";
import { FiberRpc, RpcRemoteError } from "./rpc.js";

export type InvoiceStatus = "Open" | "Cancelled" | "Expired" | "Received" | "Paid";
export type PaymentStatus = "Created" | "Inflight" | "Success" | "Failed";
export type HashAlgorithm = "ckb_hash" | "sha256";

export interface ParsedInvoice {
  invoice: string;
  currency: string;
  amount: bigint | null;
  paymentHash: string;
  description: string | null;
  createdAt: Date;
  expiresAt: Date | null;
  payeePubkey: string | null;
  /**
   * The invoice carries a signature, which fnn has checked against `payeePubkey`. fnn's parse_invoice also accepts
   * unsigned invoices, whose payee and every other field anyone can write: see `issuedBy`.
   */
  signed: boolean;
  /** Asks for another token (a UDT) rather than CKB; its amount is then not in shannons. */
  udt: boolean;
  hashAlgorithm: HashAlgorithm;
  finalExpiryDeltaMs: bigint | null;
}

/** True only when the node `pubkey` really issued this invoice: it names that node as payee and carries its signature. */
export function issuedBy(parsed: Pick<ParsedInvoice, "payeePubkey" | "signed">, pubkey: string): boolean {
  return parsed.signed && parsed.payeePubkey !== null && parsed.payeePubkey.toLowerCase() === pubkey.replace(/^0x/i, "").toLowerCase();
}

export interface PaymentState {
  paymentHash: string;
  status: PaymentStatus;
  preimage: string | null;
  fee: bigint;
  failedError: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface PendingTlc {
  id: bigint;
  amount: bigint;
  paymentHash: string;
  expiry: Date;
  status: unknown;
}

/** Each side of a Fiber channel keeps 100 CKB in reserve; a close returns it with the balance. */
export const CHANNEL_RESERVE_SHANNONS = 100n * 100_000_000n;

export interface HubChannel {
  channelId: string;
  peerPubkey: string;
  isPublic: boolean;
  isAcceptor: boolean;
  stateName: string;
  localBalance: bigint;
  remoteBalance: bigint;
  offeredTlcBalance: bigint;
  receivedTlcBalance: bigint;
  pendingTlcs: PendingTlc[];
  enabled: boolean;
  createdAt: Date;
  outpoint: string | null;
  failureDetail: string | null;
  /** The transaction that closed the channel (a force-close's commitment transaction), once closing. */
  closeTxHash: string | null;
  /**
   * How it closed. "alone": one side published its last commitment (a force close), so the wallet's balance comes back
   * through Fiber's delay and a claim. "agreed": both signed (a cash-out), which pays out at once. "published": the
   * closing transaction is out, and fnn says which of the two it is only once it has confirmed. Null: still open.
   */
  close: "alone" | "agreed" | "published" | null;
  /** Closed alone, and everything in it has been paid out on chain: fnn is done with it and looks at it no more. */
  settled: boolean;
}

export interface HubNodeInfo {
  pubkey: string;
  version: string;
  peersCount: number;
  channelCount: number;
  autoAcceptAmount: bigint;
  defaultFundingLockArgs: string;
}

export interface NewHoldInvoice {
  amount: bigint;
  paymentHash: string;
  description: string;
  expirySeconds: number;
  finalExpiryDeltaMs: bigint;
}

export interface HubFiber {
  /** The network this node is on: decides the invoice currency it issues and accepts. */
  readonly network: Network;
  nodeInfo(): Promise<HubNodeInfo>;
  newHoldInvoice(p: NewHoldInvoice): Promise<string>;
  getInvoiceStatus(paymentHash: string): Promise<InvoiceStatus | null>;
  settleInvoice(paymentHash: string, preimage: string): Promise<void>;
  cancelInvoice(paymentHash: string): Promise<void>;
  parseInvoice(invoice: string): Promise<ParsedInvoice>;
  /** Sends a payment for an invoice. Throws RpcTransportError when the outcome is unknown. */
  sendPayment(p: { invoice: string; maxFeeAmount?: bigint; tlcExpiryLimitMs?: bigint }): Promise<PaymentState>;
  getPayment(paymentHash: string): Promise<PaymentState | null>;
  listChannels(p?: { pubkey?: string; includeClosed?: boolean }): Promise<HubChannel[]>;
  listPeers(): Promise<Array<{ pubkey: string; address: string }>>;
  /** What the network's public graph says about a node: announced, and how many public channels it has open. */
  graphNode(pubkey: string): Promise<{ announced: boolean; name: string | null; publicChannels: number }>;
  connectPeer(address: string): Promise<void>;
  /** Hang up. What is under way with this peer waits until it connects again. */
  disconnectPeer(pubkey: string): Promise<void>;
  openChannel(p: { pubkey: string; fundingAmount: bigint; isPublic: boolean }): Promise<string>;
  /** Close a channel; force when the peer cannot cooperate (its node lost the channel's state). */
  closeChannel(channelId: string, force: boolean): Promise<void>;
  /** Drop a channel whose funding transaction the hub has not signed; refused later than that. */
  abandonChannel(channelId: string): Promise<void>;
}

const CHANNEL_STATES = ["NegotiatingFunding", "CollaboratingFundingTx", "SigningCommitment", "AwaitingTxSignatures", "AwaitingChannelReady", "ChannelReady", "ShuttingDown", "Closed", "Stale"];
/** fnn may serialise state names as ChannelReady or CHANNEL_READY; map both to the PascalCase name. */
export function canonicalChannelState(name: string): string {
  const key = name.replace(/[^a-zA-Z0-9]/g, "").toLowerCase();
  return CHANNEL_STATES.find((s) => s.toLowerCase() === key) ?? name;
}

const hex = (v: bigint | number) => `0x${BigInt(v).toString(16)}`;
const big = (v: unknown): bigint => (v === undefined || v === null ? 0n : BigInt(v as string));
const date = (msHex: unknown): Date => new Date(Number(big(msHex)));

type Attr = Record<string, unknown>;

/**
 * The shape of a Fiber invoice: network prefix, amount, separator, then data that cannot be shorter than its payment
 * hash and signature. Checked before asking fnn: v0.10.1 panics on a signed invoice with no data and drops the
 * connection, which would read as a node that is down.
 */
const INVOICE_RE = /^fib[btd]\d*1[ac-hj-np-z02-9]{150,}$/i;

export function normaliseInvoice(invoiceAddress: string, raw: {
  currency: string;
  amount?: string | null;
  signature?: string | null;
  data: { timestamp: string; payment_hash: string; attrs: Attr[] };
}): ParsedInvoice {
  const attrs: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const a of raw.data.attrs) {
    for (const [k, v] of Object.entries(a)) {
      // fnn emits snake_case keys; older fiber-js typings show PascalCase. Accept both.
      // The first of a repeated attribute counts, as in fnn: it checks the signature against the first payee key and
      // pays that one, so an invoice naming a second payee must never read as that payee's.
      const key = k.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();
      if (!(key in attrs)) attrs[key] = v;
    }
  }
  const createdAt = date(raw.data.timestamp);
  const expiry = attrs.expiry_time;
  const algo = String(attrs.hash_algorithm ?? "ckb_hash").toLowerCase();
  return {
    invoice: invoiceAddress,
    currency: raw.currency,
    amount: raw.amount ? BigInt(raw.amount) : null,
    paymentHash: raw.data.payment_hash,
    description: typeof attrs.description === "string" ? attrs.description : null,
    createdAt,
    expiresAt: expiry === undefined ? null : new Date(createdAt.getTime() + Number(durationSeconds(expiry)) * 1000),
    payeePubkey: typeof attrs.payee_public_key === "string" ? attrs.payee_public_key.replace(/^0x/, "") : null,
    udt: attrs.udt_script !== undefined,
    signed: typeof raw.signature === "string" && raw.signature.length > 0,
    hashAlgorithm: algo === "sha256" || algo === "1" ? "sha256" : "ckb_hash",
    finalExpiryDeltaMs: attrs.final_htlc_minimum_expiry_delta === undefined ? null : big(attrs.final_htlc_minimum_expiry_delta),
  };
}

function durationSeconds(v: unknown): bigint {
  if (typeof v === "string" || typeof v === "number") return BigInt(v);
  if (v && typeof v === "object" && "secs" in v) return BigInt((v as { secs: number }).secs);
  throw new Error(`unrecognised expiry_time ${JSON.stringify(v)}`);
}

/** A send_payment or get_payment result (fnn returns the same shape for both). */
export function normalisePayment(raw: Record<string, unknown>): PaymentState {
  return {
    paymentHash: String(raw.payment_hash),
    status: raw.status as PaymentStatus,
    preimage: (raw.payment_preimage as string | undefined) ?? null,
    fee: big(raw.fee),
    failedError: (raw.failed_error as string | undefined) ?? null,
    createdAt: date(raw.created_at),
    updatedAt: date(raw.last_updated_at),
  };
}

/** fnn writes a state's flags as "A|B". */
export function closeOf(stateName: string, flags: unknown): HubChannel["close"] {
  const has = new Set(String(flags ?? "").split("|"));
  if (stateName === "ShuttingDown") return has.has("WAITING_COMMITMENT_CONFIRMATION") ? "published" : null;
  if (stateName !== "Closed") return null;
  return has.has("UNCOOPERATIVE_LOCAL") || has.has("UNCOOPERATIVE_REMOTE") ? "alone" : has.has("COOPERATIVE") ? "agreed" : null;
}

/** After a one-sided close fnn waits until every part of the channel's cell is taken. */
export const settledOf = (stateName: string, flags: unknown): boolean => closeOf(stateName, flags) === "alone" && !String(flags ?? "").split("|").includes("WAITING_ONCHAIN_SETTLEMENT");

function normaliseChannel(c: Record<string, unknown>): HubChannel {
  const outpoint = c.channel_outpoint as string | { tx_hash: string; index: string } | null | undefined;
  const state = c.state as { state_name?: string; state_flags?: unknown } | undefined;
  const stateName = canonicalChannelState(String(state?.state_name ?? "Unknown"));
  return {
    channelId: String(c.channel_id),
    peerPubkey: String(c.pubkey ?? c.peer_id ?? ""),
    isPublic: Boolean(c.is_public),
    isAcceptor: Boolean(c.is_acceptor),
    stateName,
    close: closeOf(stateName, state?.state_flags),
    settled: settledOf(stateName, state?.state_flags),
    closeTxHash: (c.shutdown_transaction_hash as string | null | undefined) ?? null,
    localBalance: big(c.local_balance),
    remoteBalance: big(c.remote_balance),
    offeredTlcBalance: big(c.offered_tlc_balance),
    receivedTlcBalance: big(c.received_tlc_balance),
    pendingTlcs: ((c.pending_tlcs as Attr[] | undefined) ?? []).map((t) => ({
      id: big(t.id),
      amount: big(t.amount),
      paymentHash: String(t.payment_hash),
      expiry: date(t.expiry),
      status: t.status,
    })),
    enabled: c.enabled !== false,
    createdAt: date(c.created_at),
    outpoint: outpoint == null ? null : typeof outpoint === "string" ? outpoint : `${outpoint.tx_hash}:${outpoint.index}`,
    failureDetail: (c.failure_detail as string | undefined) ?? null,
  };
}

export function isNotFound(err: unknown): boolean {
  return err instanceof RpcRemoteError && /not found/i.test(err.message);
}

export class RpcHub implements HubFiber {
  constructor(
    readonly rpc: FiberRpc,
    readonly network: Network = "testnet",
  ) {}

  async nodeInfo(): Promise<HubNodeInfo> {
    const r = await this.rpc.call<Record<string, unknown>>("node_info");
    return {
      pubkey: String(r.pubkey),
      version: String(r.version),
      peersCount: Number(big(r.peers_count)),
      channelCount: Number(big(r.channel_count)),
      autoAcceptAmount: big(r.auto_accept_channel_ckb_funding_amount),
      defaultFundingLockArgs: String((r.default_funding_lock_script as { args?: string } | undefined)?.args ?? ""),
    };
  }

  async newHoldInvoice(p: NewHoldInvoice): Promise<string> {
    const r = await this.rpc.call<{ invoice_address: string }>("new_invoice", [{
      amount: hex(p.amount),
      currency: NETWORK_INFO[this.network].invoiceCurrency,
      description: p.description,
      payment_hash: p.paymentHash,
      hash_algorithm: "sha256",
      expiry: hex(p.expirySeconds),
      final_expiry_delta: hex(p.finalExpiryDeltaMs),
    }]);
    return r.invoice_address;
  }

  async getInvoiceStatus(paymentHash: string): Promise<InvoiceStatus | null> {
    try {
      const r = await this.rpc.call<{ status: InvoiceStatus }>("get_invoice", [{ payment_hash: paymentHash }]);
      return r.status;
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  async settleInvoice(paymentHash: string, preimage: string): Promise<void> {
    await this.rpc.call("settle_invoice", [{ payment_hash: paymentHash, payment_preimage: preimage }]);
  }

  async cancelInvoice(paymentHash: string): Promise<void> {
    await this.rpc.call("cancel_invoice", [{ payment_hash: paymentHash }]);
  }

  async parseInvoice(invoice: string): Promise<ParsedInvoice> {
    if (!INVOICE_RE.test(invoice)) throw new RpcRemoteError("parse_invoice", -32602, "not a Fiber invoice");
    const r = await this.rpc.call<{ invoice: Parameters<typeof normaliseInvoice>[1] }>("parse_invoice", [{ invoice }]);
    return normaliseInvoice(invoice, r.invoice);
  }

  async sendPayment(p: { invoice: string; maxFeeAmount?: bigint; tlcExpiryLimitMs?: bigint }): Promise<PaymentState> {
    const r = await this.rpc.call<Record<string, unknown>>("send_payment", [{
      invoice: p.invoice,
      ...(p.maxFeeAmount !== undefined ? { max_fee_amount: hex(p.maxFeeAmount) } : {}),
      ...(p.tlcExpiryLimitMs !== undefined ? { tlc_expiry_limit: hex(p.tlcExpiryLimitMs) } : {}),
    }]);
    return normalisePayment(r);
  }

  async getPayment(paymentHash: string): Promise<PaymentState | null> {
    try {
      return normalisePayment(await this.rpc.call<Record<string, unknown>>("get_payment", [{ payment_hash: paymentHash }]));
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  async listChannels(p: { pubkey?: string; includeClosed?: boolean } = {}): Promise<HubChannel[]> {
    const r = await this.rpc.call<{ channels: Record<string, unknown>[] }>("list_channels", [{
      ...(p.pubkey ? { pubkey: p.pubkey } : {}),
      ...(p.includeClosed ? { include_closed: true } : {}),
    }]);
    return r.channels.map(normaliseChannel);
  }

  async listPeers(): Promise<Array<{ pubkey: string; address: string }>> {
    const r = await this.rpc.call<{ peers: Array<{ pubkey: string; address: string }> }>("list_peers");
    return r.peers;
  }

  async graphNode(pubkey: string): Promise<{ announced: boolean; name: string | null; publicChannels: number }> {
    const key = pubkey.replace(/^0x/, "").toLowerCase();
    // The testnet graph is a few hundred entries; a page cap keeps a runaway graph from holding the hub.
    const pages = async <T>(method: string, field: string, use: (row: T) => void) => {
      let after: string | undefined;
      for (let page = 0; page < 20; page++) {
        const r = await this.rpc.call<Record<string, unknown>>(method, [{ limit: "0x1f4", ...(after ? { after } : {}) }]);
        const rows = (r[field] as T[] | undefined) ?? [];
        rows.forEach(use);
        const last = r.last_cursor as string | undefined;
        if (rows.length < 500 || !last || last === after) return;
        after = last;
      }
    };
    let name: string | null = null;
    let announced = false;
    await pages<{ pubkey?: string; node_id?: string; node_name?: string }>("graph_nodes", "nodes", (n) => {
      if ((n.pubkey ?? n.node_id ?? "").replace(/^0x/, "").toLowerCase() !== key) return;
      announced = true;
      name = n.node_name || null;
    });
    let publicChannels = 0;
    await pages<{ node1: string; node2: string }>("graph_channels", "channels", (c) => {
      if ([c.node1, c.node2].some((p) => p.replace(/^0x/, "").toLowerCase() === key)) publicChannels++;
    });
    return { announced, name, publicChannels };
  }

  async connectPeer(address: string): Promise<void> {
    await this.rpc.call("connect_peer", [{ address }]);
  }

  async disconnectPeer(pubkey: string): Promise<void> {
    await this.rpc.call("disconnect_peer", [{ pubkey: pubkey.replace(/^0x/, "") }]);
  }

  async abandonChannel(channelId: string): Promise<void> {
    await this.rpc.call("abandon_channel", [{ channel_id: channelId }]);
  }

  async closeChannel(channelId: string, force: boolean): Promise<void> {
    await this.rpc.call("shutdown_channel", [force ? { channel_id: channelId, force: true } : { channel_id: channelId, fee_rate: "0x3FC" }]);
  }

  async openChannel(p: { pubkey: string; fundingAmount: bigint; isPublic: boolean }): Promise<string> {
    const r = await this.rpc.call<{ temporary_channel_id: string }>("open_channel", [{
      pubkey: p.pubkey,
      funding_amount: hex(p.fundingAmount),
      public: p.isPublic,
    }]);
    return r.temporary_channel_id;
  }
}
