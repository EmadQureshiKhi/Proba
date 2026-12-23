/**
 * The tester's or builder's own Fiber node, running in this tab via @nervosnetwork/fiber-js 0.10.1.
 * Proba's server never sees these keys: payout invoices are issued here and their preimages stay here
 * until the hub pays them.
 */
import { Fiber } from "@nervosnetwork/fiber-js";
import { parseDocument } from "yaml";
import { scriptToAddress } from "@fiber-pay/sdk/browser";
import { askChain, ChainAwayError, type ChainNodes } from "./chain-node";
import { bytesToHex, randomBytes, toHex } from "./hex";
import { NETWORK_INFO } from "@proba/shared";
import { NETWORK } from "../lib/network";

export interface NodeKeys {
  fiberKey: Uint8Array;
  ckbKey: Uint8Array;
}

/** What the hub says about this wallet's channels while one is opening. */
export interface HubSide {
  /** Channels the hub has with this wallet, in any state but closed. */
  channelIds: ReadonlySet<string>;
  /** False once the hub's own wallet is empty. */
  fundsNewChannels: boolean;
}

export type InvoiceStatus = "Open" | "Cancelled" | "Expired" | "Received" | "Paid";

/** Channel states before the funding transaction is signed: abandoning one here moves no money. */
export const NEGOTIATING: ReadonlySet<string> = new Set(["NegotiatingFunding", "CollaboratingFundingTx", "SigningCommitment"]);

/**
 * The opening ended with no channel and no money moved: the hub's coins were all in use for a moment (somebody else
 * opened a channel in the same block), or the page was reloaded while the two were still agreeing. Open another one.
 */
export class ChannelGaveUpError extends Error {
  constructor(readonly detail: string | null = null) {
    super("Your payment channel could not be opened just now.");
    this.name = "ChannelGaveUpError";
  }
}

/** How long to wait before opening again: the hub's coins come back with the next block or two. `chance` keeps a crowd from asking in step. */
export const reopenDelayMs = (attempt: number, chance = Math.random()): number => Math.min(6000 + attempt * 4000, 30_000) + Math.round(chance * 6000);

export class ChannelNotFundedError extends Error {
  constructor() {
    super("Proba's hub did not fund your payment channel. Try again in a few minutes, or use the custodial wallet below.");
    this.name = "ChannelNotFundedError";
  }
}

export interface ChannelView {
  channelId: string;
  peerPubkey: string;
  stateName: string;
  /** fnn's local_balance less what this node has offered in TLCs still in flight (locked holds): what it can spend. */
  localBalance: bigint;
  /** The peer's side less what it has offered this node in flight. */
  remoteBalance: bigint;
  pendingTlcs: number;
  failureDetail: string | null;
}

const CHANNEL_STATES = ["NegotiatingFunding", "CollaboratingFundingTx", "SigningCommitment", "AwaitingTxSignatures", "AwaitingChannelReady", "ChannelReady", "ShuttingDown", "Closed", "Stale"];
/** fnn may serialise state names as ChannelReady or CHANNEL_READY; map both to the PascalCase name. */
export function canonicalChannelState(name: string): string {
  const key = name.replace(/[^a-zA-Z0-9]/g, "").toLowerCase();
  return CHANNEL_STATES.find((s) => s.toLowerCase() === key) ?? name;
}

const big = (v: unknown) => (v === undefined || v === null ? 0n : BigInt(v as string));

export class WalletNode {
  private fiber: Fiber | null = null;
  pubkey = "";
  ckbAddress = "";
  /** The lock script of this node's own CKB address (where deposits and closed channels land). */
  fundingLock: { code_hash: string; hash_type: string; args: string } | null = null;

  constructor(
    private readonly hub: { pubkey: string; wsAddr: string } & ChainNodes,
    private readonly dbPrefix: string,
  ) {}

  get running(): boolean {
    return this.fiber !== null;
  }

  async start(keys: NodeKeys, logLevel: "info" | "error" | "debug" = "error"): Promise<void> {
    if (this.fiber) return;
    const fiber = new Fiber();
    const doc = parseDocument(fiber.getDefaultConfig(NETWORK, this.hub.ckbRpcUrl), { schema: "failsafe" });
    // Browser nodes dial out only; the listening address is required by config but never bound.
    doc.setIn(["fiber", "listening_addr"], "/ip4/127.0.0.1/tcp/8228");
    doc.setIn(["fiber", "bootnode_addrs"], [this.hub.wsAddr]);
    doc.setIn(["fiber", "announce_listening_addr"], "false");
    const yaml = doc.toString({ lineWidth: 0 }).replace(/announce_listening_addr: "?false"?/, "announce_listening_addr: false");
    try {
      await fiber.start(yaml, keys.fiberKey, keys.ckbKey, undefined, logLevel, this.dbPrefix);
    } catch (err) {
      // Its workers would live on, with this wallet's store open.
      await fiber.stop().catch(() => undefined);
      // The one thing a start asks the chain for: where Fiber's contracts are.
      throw /contracts context/i.test(String((err as Error)?.message ?? err)) ? new ChainAwayError() : err;
    }
    this.fiber = fiber;
    const info = (await fiber.nodeInfo()) as unknown as { pubkey: string; default_funding_lock_script: { code_hash: string; hash_type: string; args: string } };
    this.pubkey = info.pubkey.replace(/^0x/, "");
    this.fundingLock = info.default_funding_lock_script;
    this.ckbAddress = scriptToAddress(info.default_funding_lock_script as never, NETWORK);
  }

  async stop(): Promise<void> {
    const f = this.fiber;
    this.fiber = null;
    if (f) await f.stop();
  }

  private node(): Fiber {
    if (!this.fiber) throw new Error("wallet node is not running");
    return this.fiber;
  }

  async connectedToHub(): Promise<boolean> {
    const peers = (await this.node().listPeers()) as unknown as { peers: Array<{ pubkey: string }> };
    return peers.peers.some((p) => p.pubkey.replace(/^0x/, "") === this.hub.pubkey.replace(/^0x/, ""));
  }

  async ensureConnected(timeoutMs = 30_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let dialled = false;
    while (Date.now() < deadline) {
      if (await this.connectedToHub()) return;
      if (!dialled) {
        dialled = true;
        await this.node().connectPeer({ address: this.hub.wsAddr } as never).catch(() => undefined);
      }
      await sleep(500);
    }
    throw new Error("could not connect to the Proba hub");
  }

  async channels(): Promise<ChannelView[]> {
    return this.list({});
  }

  /**
   * Channels still opening, and those that failed to (Closed, with the reason). A channel is only here, not in
   * `channels`, until the hub's first answer, and again after either side gave up on it.
   */
  async openings(): Promise<ChannelView[]> {
    return this.list({ only_pending: true });
  }

  private async list(filter: { only_pending?: true }): Promise<ChannelView[]> {
    const res = (await this.node().listChannels({ pubkey: this.hub.pubkey, ...filter } as never)) as unknown as { channels: Array<Record<string, unknown>> };
    return res.channels.map((c) => ({
      channelId: String(c.channel_id),
      peerPubkey: String(c.pubkey ?? ""),
      stateName: canonicalChannelState(String((c.state as { state_name?: string })?.state_name ?? "Unknown")),
      localBalance: big(c.local_balance) - big(c.offered_tlc_balance),
      remoteBalance: big(c.remote_balance) - big(c.received_tlc_balance),
      pendingTlcs: ((c.pending_tlcs as unknown[]) ?? []).length,
      failureDetail: (c.failure_detail as string | undefined) ?? null,
    }));
  }

  async readyChannel(): Promise<ChannelView | null> {
    return (await this.channels()).find((c) => c.stateName === "ChannelReady") ?? null;
  }

  /** CKB this node holds on chain at its own address (deposits, and the balance of closed channels). */
  async onChainShannons(): Promise<bigint> {
    if (!this.fundingLock) return 0n;
    const { capacity } = await askChain<{ capacity: string }>(this.hub, "get_cells_capacity", [{ script: this.fundingLock, script_type: "lock" }]);
    return BigInt(capacity);
  }

  /**
   * Cash out: close the channel cooperatively and send this wallet's whole side, reserve included, to an outside
   * CKB address (an exchange, another wallet). Refused by the node while a payment is in flight.
   */
  async cashOut(channelId: string, to: { code_hash: string; hash_type: string; args: string }): Promise<void> {
    await this.node().shutdownChannel({ channel_id: channelId, close_script: to, fee_rate: "0x3FC" } as never);
  }

  /** Open a private channel to the hub, funded from this node's own CKB address. */
  async openChannelToHub(fundingShannons: bigint): Promise<string> {
    const res = (await this.node().openChannel({
      pubkey: this.hub.pubkey,
      funding_amount: toHex(fundingShannons),
      public: false,
    } as never)) as unknown as { temporary_channel_id: string };
    return res.temporary_channel_id;
  }

  /** Drop a channel that never got a funding transaction, so a later attempt can open a fresh one. */
  async abandonChannel(channelId: string): Promise<void> {
    await this.node().abandonChannel({ channel_id: channelId } as never);
  }

  /**
   * Wait for ChannelReady on a channel that is not in `before` (the ids that existed when it was opened).
   *
   * An opening that ends without a channel is noticed within seconds: it leaves the list of open channels, and
   * ChannelGaveUpError says so. One that hangs is not given up on time alone, because a crowd of sign-ups makes a healthy one
   * slow: past `stallMs`, `askHub` tells (at most every 20 s) whether the hub still has it, and whether the hub's wallet
   * can fund channels at all. Nothing was broadcast yet in either case, so dropping it here moves no money.
   */
  async waitChannelReady(
    timeoutMs = 240_000,
    onState?: (s: string) => void,
    opts: { stallMs?: number; askHub?: () => Promise<HubSide>; before?: ReadonlySet<string> } = {},
  ): Promise<ChannelView> {
    const started = Date.now();
    const deadline = started + timeoutMs;
    const stallMs = opts.stallMs ?? 45_000;
    const ours = (c: ChannelView) => !opts.before?.has(c.channelId);
    let last = "";
    let askedAt = 0;
    let missing = 0;
    while (Date.now() < deadline) {
      let chans = (await this.channels()).filter(ours);
      const ready = chans.find((c) => c.stateName === "ChannelReady");
      if (ready) return ready;
      let open = chans.filter((c) => c.stateName !== "Closed");
      if (open.length === 0) {
        chans = (await this.openings()).filter(ours);
        open = chans.filter((c) => c.stateName !== "Closed");
      }
      // Three looks in a row: a channel changes lists when the hub answers, and that is not one step.
      missing = open.length === 0 ? missing + 1 : 0;
      if (missing >= 3) throw new ChannelGaveUpError(chans.findLast((c) => c.failureDetail)?.failureDetail ?? null);
      const state = open.map((c) => c.stateName).join(",");
      if (state && state !== last) onState?.((last = state));
      const stalled = open.length > 0 && open.every((c) => NEGOTIATING.has(c.stateName)) && Date.now() - started > stallMs;
      if (stalled && opts.askHub && Date.now() - askedAt > 20_000) {
        askedAt = Date.now();
        const hub = await opts.askHub().catch(() => null);
        if (hub && (!hub.fundsNewChannels || !open.some((c) => hub.channelIds.has(c.channelId)))) {
          for (const c of open) await this.abandonChannel(c.channelId).catch(() => undefined);
          throw hub.fundsNewChannels ? new ChannelGaveUpError("the hub no longer has it") : new ChannelNotFundedError();
        }
      }
      await sleep(1000);
    }
    throw new Error("Your payment channel did not open in time. Press Retry to open it again.");
  }

  /**
   * Issue an invoice for `amount` whose description binds the evidence hash. The preimage is generated
   * here and never leaves this node until the hub pays the invoice.
   */
  async newInvoice(amount: bigint, description: string, expirySeconds = 7 * 86_400): Promise<{ invoice: string; paymentHash: string }> {
    const preimage = bytesToHex(randomBytes(32));
    const res = (await this.node().newInvoice({
      amount: toHex(amount),
      currency: NETWORK_INFO[NETWORK].invoiceCurrency,
      description,
      payment_preimage: preimage,
      hash_algorithm: "sha256",
      expiry: toHex(expirySeconds),
    } as never)) as unknown as { invoice_address: string; invoice: { data: { payment_hash: string } } };
    return { invoice: res.invoice_address, paymentHash: res.invoice.data.payment_hash };
  }

  async invoiceStatus(paymentHash: string): Promise<InvoiceStatus | null> {
    try {
      const r = (await this.node().getInvoice({ payment_hash: paymentHash } as never)) as unknown as { status: InvoiceStatus };
      return r.status;
    } catch {
      return null;
    }
  }

  async payInvoice(
    invoice: string,
    opts: { tlcExpiryLimitMs?: bigint; maxFeeShannons?: bigint; trampolineHops?: string[]; hopHints?: Array<{ pubkey: string; channel_outpoint: string; fee_rate: string; tlc_expiry_delta: string }> } = {},
  ): Promise<{ paymentHash: string; status: string }> {
    const r = (await this.node().sendPayment({
      invoice,
      ...(opts.tlcExpiryLimitMs !== undefined ? { tlc_expiry_limit: toHex(opts.tlcExpiryLimitMs) } : {}),
      ...(opts.maxFeeShannons !== undefined ? { max_fee_amount: toHex(opts.maxFeeShannons) } : {}),
      ...(opts.trampolineHops ? { trampoline_hops: opts.trampolineHops } : {}),
      ...(opts.hopHints ? { hop_hints: opts.hopHints } : {}),
    } as never)) as unknown as { payment_hash: string; status: string };
    return { paymentHash: r.payment_hash, status: r.status };
  }

  /** An invoice's payment hash, and its payee pubkey (hex, no 0x) when it names one. */
  async invoiceTarget(invoice: string): Promise<{ payee: string | null; paymentHash: string }> {
    const r = (await this.node().parseInvoice({ invoice } as never)) as unknown as { invoice: { data: { payment_hash: string; attrs: Array<Record<string, unknown>> } } };
    let payee: string | null = null;
    for (const a of r.invoice.data.attrs) {
      const v = a.payee_public_key ?? a.PayeePublicKey;
      if (typeof v === "string") {
        payee = v.replace(/^0x/, "").toLowerCase();
        break;
      }
    }
    return { payee, paymentHash: r.invoice.data.payment_hash };
  }

  async payment(paymentHash: string): Promise<{ status: string; preimage: string | null; failedError: string | null } | null> {
    try {
      const r = (await this.node().getPayment({ payment_hash: paymentHash } as never)) as unknown as Record<string, unknown>;
      return { status: String(r.status), preimage: (r.payment_preimage as string) ?? null, failedError: (r.failed_error as string) ?? null };
    } catch {
      return null;
    }
  }

  async raw<T>(method: string, params: unknown[] = []): Promise<T> {
    return (await this.node().invokeCommand(method, params)) as T;
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
