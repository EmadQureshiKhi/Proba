import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Ctx } from "../../context.js";
import { activeNode, claimDevice, closeSponsorships, refreshSponsorship, registerNode, sponsorNode } from "../../services/nodes.js";
import { browserOf, rememberBrowser } from "../../services/devices.js";
import { requireAccount } from "../session.js";
import { badRequest, conflict, notFound } from "../errors.js";
import { AttachInvoiceBody, NETWORK_INFO, isAddressOn, type InvoiceRequestDto } from "@proba/shared";
import { ccc } from "@ckb-ccc/core";
import { ckbClient } from "../../ckb/l1.js";
import { appendLedger } from "../../services/ledger.js";
import { sql } from "../../db/index.js";
import { InvoiceRejected } from "../../services/payouts.js";
import { isNegotiating } from "../../services/hub-openings.js";
import { closeChannels } from "../../services/recovery.js";

/** Each side of a Fiber channel keeps 100 CKB in reserve; a close returns it with the balance. */
const CHANNEL_RESERVE_SHANNONS = 100n * 100_000_000n;

export function meRoutes(app: FastifyInstance, ctx: Ctx): void {
  const DeviceId = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/);
  /** Mainnet rules: refuse a wallet that is running on another device right now. */
  const holdDevice = async (nodeId: string, deviceId: string | undefined) => {
    if (ctx.env.PROBA_POLICY !== "mainnet") return;
    if (!deviceId) throw badRequest("device_required", "Update Proba: this wallet needs a device id.");
    if (!(await claimDevice(ctx.db, nodeId, deviceId, new Date()))) {
      throw conflict("wallet_open_elsewhere", "Your wallet is open on another device. Close Proba there; this device can take over 90 seconds later.");
    }
  };

  const secure = ctx.env.PUBLIC_ORIGIN.startsWith("https://");
  app.get("/api/me", async (req, reply) => {
    const account = await requireAccount(ctx, req);
    await rememberBrowser(ctx.db, account.id, browserOf(req, reply, secure), new Date());
    const node = await activeNode(ctx.db, account.id);
    return {
      account: { id: account.id, role: account.role, displayName: account.display_name, country: account.country_declared },
      node: node ? { pubkey: node.pubkey, ckbAddress: node.ckb_address, custodial: node.custodial } : null,
    };
  });

  app.post("/api/me/node", async (req) => {
    const account = await requireAccount(ctx, req);
    const body = z.object({ pubkey: z.string(), ckbAddress: z.string(), deviceId: DeviceId.optional() }).parse(req.body);
    const { node, replaced } = await registerNode(ctx.db, account.id, body.pubkey, body.ckbAddress, ctx.env.PROBA_NETWORK, { keepWallet: ctx.env.PROBA_POLICY === "mainnet" });
    await holdDevice(node.id, body.deviceId);
    return { pubkey: node.pubkey, ckbAddress: node.ckb_address, replaced };
  });

  app.post("/api/me/sponsor", async (req) => {
    const account = await requireAccount(ctx, req);
    const mainnetRules = ctx.env.PROBA_POLICY === "mainnet";
    if (mainnetRules && account.role === "builder") {
      throw conflict("deposit_required", "On mainnet you fund your own wallet: send CKB to your wallet address, then open your channel.");
    }
    const pool = account.role === "builder" ? ctx.builderSponsor : ctx.sponsor;
    if (!pool) throw badRequest("sponsor_disabled", "Sponsorship is not configured on this server.");
    // Mainnet rules: the deposit is the tester's own money. It goes out once their approved, unpaid earnings cover
    // it and pays those earnings on chain (sponsorNode checks this under its lock); until then payouts wait.
    // A top-up is only useful if the hub can fund its side of the channel that follows.
    if (ctx.hubFunds?.channelsLeft() === 0) {
      throw conflict("hub_out_of_funds", "Proba's hub cannot open new payment channels right now. Use the custodial wallet below, or try again later.");
    }
    const res = await sponsorNode(ctx.db, pool, account.id, req.ip, {
      perIpPerDay: ctx.env.PROBA_LAB ? 1000 : (ctx.env.PROBA_SPONSOR_PER_IP_DAY ?? (account.role === "builder" ? 2 : 5)),
      perHour: ctx.env.PROBA_LAB ? 1000 : ctx.env.PROBA_SPONSOR_PER_HOUR,
      fromEarnings: mainnetRules,
      onDepositPaid: (p) => ctx.payouts.paidByDeposit(p),
    });
    return { txHash: res.txHash, status: res.status, amountShannons: res.amountShannons.toString() };
  });

  app.get("/api/me/sponsor", async (req) => {
    const account = await requireAccount(ctx, req);
    if (!ctx.ckb) return { sponsorship: null };
    const s = await refreshSponsorship(ctx.db, ctx.ckb, account.id);
    return { sponsorship: s ? { status: s.status, txHash: s.tx_hash, amountShannons: s.amount_shannons.toString(), error: s.error } : null };
  });

  /** The hub's view of the channels between the hub and this account's node. */
  app.get("/api/me/channel", async (req) => {
    const account = await requireAccount(ctx, req);
    const node = await activeNode(ctx.db, account.id);
    if (!node) return { online: false, channels: [] };
    // The custodial wallet shares Proba's custody node; its channel is not the tester's own.
    if (node.custodial) return { online: true, custodial: true, channels: [] };
    const [channels, peers, recovered, cashOuts] = await Promise.all([
      ctx.hub.listChannels({ pubkey: node.pubkey }),
      ctx.hub.listPeers(),
      ctx.db
        .selectFrom("ledger_event")
        .select(["data", "created_at"])
        .where("type", "=", "wallet.channel_abandoned")
        .where("ref_id", "=", node.id)
        .where("created_at", ">", new Date(Date.now() - 30 * 86_400_000))
        .orderBy("id", "desc")
        .executeTakeFirst(),
      ctx.db
        .selectFrom("ledger_event")
        .select(["data", "created_at"])
        .where("type", "=", "wallet.cash_out")
        .where("ref_id", "=", node.id)
        .where("created_at", ">", new Date(Date.now() - 30 * 86_400_000))
        .orderBy("id", "desc")
        .limit(20)
        .execute(),
    ]);
    const restoring = await restoringInfo(ctx, node.id, node.pubkey);
    // One cash-out closes every ready channel (one ledger event each, moments apart); each also returns its reserve.
    const lastCashOut = cashOuts[0];
    const cashOutBatch = lastCashOut ? cashOuts.filter((e) => lastCashOut.created_at.getTime() - e.created_at.getTime() < 10 * 60_000) : [];
    return {
      online: peers.some((p) => p.pubkey.replace(/^0x/, "") === node.pubkey),
      abandoned: recovered
        ? { since: recovered.created_at.toISOString(), strandedShannons: String((recovered.data as { strandedShannons?: string }).strandedShannons ?? "0") }
        : null,
      restoring,
      cashOut: lastCashOut
        ? {
            at: lastCashOut.created_at.toISOString(),
            to: String((lastCashOut.data as { to?: string }).to ?? ""),
            shannons: cashOutBatch.reduce((a, e) => a + BigInt(String((e.data as { shannons?: string }).shannons ?? "0")) + CHANNEL_RESERVE_SHANNONS, 0n).toString(),
          }
        : null,
      channels: channels.map((c) => ({
        channelId: c.channelId,
        state: c.stateName,
        // From the tester's side: the hub's local balance is what the tester can still receive.
        // fnn's balances still count TLCs in flight (a builder's locked tranche holds); those are not spendable.
        receivableShannons: (c.localBalance - c.offeredTlcBalance).toString(),
        spendableShannons: (c.remoteBalance - c.receivedTlcBalance).toString(),
        pendingTlcs: c.pendingTlcs.length,
      })),
    };
  });

  /**
   * Recovery: a browser that lost its wallet's channel data (cleared site data) still derives the same keys under
   * mainnet rules, but cannot use the old channel. The hub closes it on its own (a force close), and the wallet's
   * side returns to its own CKB address on chain, where the wallet reopens a channel from it.
   */
  /**
   * Encrypted channel-key backups. The browser encrypts each channel's keys with a key derived from the wallet's own
   * secret (so from its passkey) before sending them; Proba stores ciphertext only. A backup is written once per
   * channel: the keys never change, so a second write for the same channel is ignored.
   */
  app.post("/api/me/channel-backups", async (req) => {
    const account = await requireAccount(ctx, req);
    const node = await activeNode(ctx.db, account.id);
    if (!node || node.custodial) throw conflict("no_wallet", "Backups are for a wallet that runs in your browser.");
    const body = z
      .object({
        channelId: z.string().regex(/^0x[0-9a-f]{64}$/),
        ciphertext: z.string().regex(/^[A-Za-z0-9_-]+$/).min(16).max(1024),
        iv: z.string().regex(/^[A-Za-z0-9_-]+$/).min(8).max(64),
        version: z.literal(1),
      })
      .parse(req.body);
    const channel = (await ctx.hub.listChannels({ pubkey: node.pubkey })).find((c) => c.channelId === body.channelId);
    if (!channel) throw notFound("Channel not found");
    await ctx.db
      .insertInto("channel_backup")
      .values({ node_id: node.id, channel_id: body.channelId, ciphertext: body.ciphertext, iv: body.iv, version: body.version })
      .onConflict((oc) => oc.columns(["node_id", "channel_id"]).doNothing())
      .execute();
    return { ok: true };
  });

  app.get("/api/me/channel-backups", async (req) => {
    const account = await requireAccount(ctx, req);
    const node = await activeNode(ctx.db, account.id);
    if (!node) return { backups: [] };
    const rows = await ctx.db.selectFrom("channel_backup").select(["channel_id", "ciphertext", "iv", "version", "created_at"]).where("node_id", "=", node.id).orderBy("created_at").execute();
    return { backups: rows.map((r) => ({ channelId: r.channel_id, ciphertext: r.ciphertext, iv: r.iv, version: r.version, createdAt: r.created_at.toISOString() })) };
  });

  /** The wallet claimed its side of a restored channel on chain. */
  app.post("/api/me/channel-restored", async (req) => {
    const account = await requireAccount(ctx, req);
    const node = await activeNode(ctx.db, account.id);
    if (!node || node.custodial) throw conflict("no_wallet", "This is for a wallet that runs in your browser.");
    const body = z.object({ channelId: z.string().regex(/^0x[0-9a-f]{64}$/), txHash: z.string().regex(/^0x[0-9a-f]{64}$/) }).parse(req.body);
    const seen = await ctx.db.selectFrom("ledger_event").select("id").where("type", "=", "wallet.channel_restored").where("ref_id", "=", node.id).where(sql<boolean>`data->>'channelId' = ${body.channelId}`).executeTakeFirst();
    if (!seen) await ctx.db.transaction().execute((tx) => appendLedger(tx, { campaignId: null, type: "wallet.channel_restored", refId: node.id, data: { node: node.pubkey, channelId: body.channelId, txHash: body.txHash } }));
    return { ok: true };
  });

  /**
   * A new channel after this browser lost the old one's data. Fiber keeps a channel's signing keys only in the node
   * that opened it (they come from a random seed, not from the node key the passkey restores), so the wallet's side
   * of that channel cannot be claimed without the old browser's data. Closing it returns the hub's side to Proba and
   * lets a new channel open; the wallet's side stays locked on chain. The owner confirms that, with the amount, first.
   * Refused while anything is locked in the channel (a builder's tranches, a payout in flight): those need the
   * browser that holds the channel.
   */
  app.post("/api/me/channel/recover", async (req) => {
    const account = await requireAccount(ctx, req);
    const node = await activeNode(ctx.db, account.id);
    if (!node || node.custodial) throw conflict("no_wallet", "This is for a wallet that runs in your browser.");
    // restore: the wallet has an encrypted backup of each channel's keys and claims its side after the close.
    // forfeit: no backup; the owner accepts that the old balance stays locked.
    const body = z.union([z.object({ confirm: z.literal(true), restore: z.literal(true) }), z.object({ confirm: z.literal(true), forfeit: z.literal(true) })]).parse(req.body ?? {});
    const restore = "restore" in body;
    const open = (await ctx.hub.listChannels({ pubkey: node.pubkey })).filter((c) => c.stateName !== "Closed" && c.stateName !== "ShuttingDown" && !isNegotiating(c));
    if (open.length === 0) return { closing: 0, strandedShannons: "0", restoring: restore };
    if (restore) {
      const backed = await ctx.db.selectFrom("channel_backup").select("channel_id").where("node_id", "=", node.id).where("channel_id", "in", open.map((c) => c.channelId)).execute();
      if (backed.length < open.length) throw conflict("no_backup", "This channel has no key backup, so its balance cannot be claimed from here.");
    }
    if (open.some((c) => c.pendingTlcs.length > 0)) {
      if (account.role === "builder") throw conflict("campaigns_live", "Your campaigns' budget is locked in this channel. Open Proba in the browser that funded them: only that browser can settle or return it.");
      throw conflict("payment_in_flight", "A payout is still moving on this channel. Try again in a minute.");
    }
    const live = await ctx.db.selectFrom("campaign").select("id").where("builder_id", "=", account.id).where("status", "in", ["live", "funding", "closing"]).executeTakeFirst();
    if (live) throw conflict("campaigns_live", "Close your campaigns from the browser that funded them first.");
    const sending = await ctx.db.selectFrom("payout").select("id").where("payee_pubkey", "=", node.pubkey).where("status", "=", "sending").executeTakeFirst();
    if (sending) throw conflict("payment_in_flight", "A payout to you is being sent right now. Try again in a minute.");
    const now = new Date();
    // The wallet's side, reserve included: claimed back from the backup, or left locked with the old channel.
    const side = open.reduce((a, c) => a + c.remoteBalance + CHANNEL_RESERVE_SHANNONS, 0n);
    // Recorded before the first close, in one transaction: if the hub's answer is lost, the wallet still knows which
    // channels to claim, and the channel-closes job finishes the closing.
    await ctx.db.transaction().execute(async (tx) => {
      const claimed = await tx
        .updateTable("fiber_node")
        .set({ recovery_requested_at: now })
        .where("id", "=", node.id)
        .where((eb) => eb.or([eb("recovery_requested_at", "is", null), eb("recovery_requested_at", "<", new Date(now.getTime() - 10 * 60_000))]))
        .executeTakeFirst();
      if (claimed.numUpdatedRows !== 1n) throw conflict("recovery_in_progress", "Your old channel is already closing.");
      await appendLedger(tx, {
        campaignId: null,
        type: restore ? "wallet.channel_restoring" : "wallet.channel_abandoned",
        refId: node.id,
        data: restore
          ? { node: node.pubkey, channels: open.map((c) => ({ channelId: c.channelId, shannons: (c.remoteBalance + CHANNEL_RESERVE_SHANNONS).toString() })), shannons: side.toString() }
          : { node: node.pubkey, channels: open.map((c) => c.channelId), strandedShannons: side.toString() },
      });
      await closeSponsorships(tx, account.id);
    });
    await closeChannels(ctx.hub, open.map((c) => c.channelId), (msg, err) => req.log.error({ err }, msg));
    return restore ? { closing: open.length, restoring: true, shannons: side.toString() } : { closing: open.length, strandedShannons: side.toString() };
  });

  /**
   * Cash out: the tester's browser node closes its channel and sends its whole side to an outside address. This
   * checks the address belongs to this network (checksum included), that the channel is this account's own and
   * idle, and records the cash-out; it returns the lock script the node puts in its close.
   */
  app.post("/api/me/cashout", async (req) => {
    const account = await requireAccount(ctx, req);
    const body = z.object({ address: z.string().trim().min(10).max(200), channelId: z.string().regex(/^0x[0-9a-f]{64}$/) }).parse(req.body);
    const node = await activeNode(ctx.db, account.id);
    if (!node || node.custodial) throw conflict("no_wallet", "Cash-out is for a wallet that runs in your browser.");
    if (!isAddressOn(ctx.env.PROBA_NETWORK, body.address)) throw badRequest("bad_address", `Enter a CKB ${ctx.env.PROBA_NETWORK} address (it starts with ${NETWORK_INFO[ctx.env.PROBA_NETWORK].addressPrefix}1).`);
    let script: { code_hash: string; hash_type: string; args: string };
    try {
      const lock = (await ccc.Address.fromString(body.address, ctx.ckb ?? ckbClient(ctx.env.PROBA_NETWORK))).script;
      script = { code_hash: lock.codeHash, hash_type: lock.hashType, args: lock.args };
    } catch {
      throw badRequest("bad_address", "This address is not valid: check it was copied in full.");
    }
    const channel = (await ctx.hub.listChannels({ pubkey: node.pubkey })).find((c) => c.channelId === body.channelId);
    if (!channel) throw notFound("Channel not found");
    if (channel.stateName !== "ChannelReady") throw conflict("channel_not_ready", "This channel is not open.");
    if (channel.pendingTlcs.length) throw conflict("payment_in_flight", "A payment is still moving on this channel. Try again in a few seconds.");
    const sending = await ctx.db.selectFrom("payout").select("id").where("payee_pubkey", "=", node.pubkey).where("status", "=", "sending").executeTakeFirst();
    if (sending) throw conflict("payment_in_flight", "A payout to you is being sent right now. Try again in a few seconds.");
    await ctx.db.transaction().execute(async (tx) => {
      await appendLedger(tx, { campaignId: null, type: "wallet.cash_out", refId: node.id, data: { node: node.pubkey, channelId: body.channelId, to: body.address, shannons: channel.remoteBalance.toString() } });
      // The deposit leaves with the channel; the next channel may get a new one (from earnings, on mainnet rules).
      await closeSponsorships(tx, account.id);
    });
    return { script };
  });

  /**
   * Presence heartbeat from the leader tab; wakes payouts that were waiting for this payee. With `away`, the page is
   * going (closed, reloaded): no payment starts to this wallet until its next heartbeat, because fnn force-closes a
   * channel whose peer leaves a payment unacknowledged for 30 s.
   */
  app.post("/api/me/presence", async (req) => {
    const account = await requireAccount(ctx, req);
    const node = await activeNode(ctx.db, account.id);
    if (!node) return { woke: 0 };
    const body = z.object({ deviceId: DeviceId.optional(), away: z.boolean().optional() }).parse(req.body ?? {});
    if (body.away) {
      await ctx.db.updateTable("fiber_node").set({ away_at: new Date() }).where("id", "=", node.id).execute();
      return { woke: 0 };
    }
    if (!node.custodial) await holdDevice(node.id, body.deviceId);
    await ctx.db.updateTable("fiber_node").set({ last_seen_online: new Date() }).where("id", "=", node.id).execute();
    return { woke: await ctx.payouts.wakePayee(node.pubkey) };
  });

  /** Payouts approved for this account that still need an invoice from its node. */
  app.get("/api/me/invoice-requests", async (req) => {
    const account = await requireAccount(ctx, req);
    const rows = await ctx.db
      .selectFrom("payout")
      .select(["id", "amount_shannons", "deposit_shannons", "description", "kind"])
      .where("payee_account_id", "=", account.id)
      .where("status", "in", ["needs_invoice", "superseded"])
      .orderBy("created_at")
      .execute();
    const requests: InvoiceRequestDto[] = rows.map((r) => ({ payoutId: r.id, amountShannons: (r.amount_shannons - r.deposit_shannons).toString(), description: r.description ?? "", kind: r.kind }));
    return { requests };
  });

  app.post<{ Params: { id: string } }>("/api/payouts/:id/invoice", async (req) => {
    const account = await requireAccount(ctx, req);
    const { invoice } = AttachInvoiceBody.parse(req.body);
    const payout = await ctx.db.selectFrom("payout").selectAll().where("id", "=", req.params.id).executeTakeFirst();
    if (!payout || payout.payee_account_id !== account.id) throw notFound("Payout not found");
    const node = await activeNode(ctx.db, account.id);
    if (!node) throw badRequest("no_node", "Set up your wallet first.");
    try {
      const parsed = await ctx.payouts.validateInvoice(invoice, {
        // Only the part the wallet deposit did not already pay goes over Fiber.
        amount: payout.amount_shannons - payout.deposit_shannons,
        description: payout.description ?? "",
        payeePubkey: node.pubkey,
        minRemainingS: 3600,
      });
      await ctx.db.transaction().execute(async (tx) => {
        await tx.updateTable("payout").set({ payee_pubkey: node.pubkey }).where("id", "=", payout.id).execute();
        await ctx.payouts.attachInvoice(tx, payout.id, parsed);
      });
    } catch (err) {
      if (err instanceof InvoiceRejected) throw badRequest(err.code, err.message);
      throw err;
    }
    ctx.payouts.kick();
    return { ok: true };
  });

  app.get("/api/me/payouts", async (req) => {
    const account = await requireAccount(ctx, req);
    const rows = await ctx.db
      .selectFrom("payout")
      .leftJoin("sponsorship", "sponsorship.id", "payout.deposit_sponsorship_id")
      .leftJoin("campaign", "campaign.id", "payout.campaign_id")
      .selectAll("payout")
      .select(["sponsorship.tx_hash as deposit_tx_hash", "campaign.ckb_usd_rate"])
      .where("payout.payee_account_id", "=", account.id)
      .orderBy("payout.created_at", "desc")
      .limit(200)
      .execute();
    return { payouts: rows.map(payoutDto) };
  });
}

export function payoutDto(p: {
  id: string; kind: string; status: string; amount_shannons: bigint; payment_hash: string | null; preimage: string | null;
  description: string | null; campaign_id: string | null; submission_id: string | null; approved_at: Date; paid_at: Date | null;
  first_sent_at: Date | null; attempts: number; last_error: string | null; fee_shannons: bigint | null;
  deposit_shannons?: bigint; deposit_tx_hash?: string | null; ckb_usd_rate?: string | number | null;
}) {
  return {
    id: p.id,
    kind: p.kind,
    status: p.status,
    amountShannons: p.amount_shannons.toString(),
    paymentHash: p.payment_hash,
    preimage: p.preimage,
    description: p.description,
    campaignId: p.campaign_id,
    submissionId: p.submission_id,
    approvedAt: p.approved_at.toISOString(),
    firstSentAt: p.first_sent_at?.toISOString() ?? null,
    paidAt: p.paid_at?.toISOString() ?? null,
    attempts: p.attempts,
    lastError: p.last_error,
    feeShannons: p.fee_shannons?.toString() ?? null,
    depositShannons: (p.deposit_shannons ?? 0n).toString(),
    depositTxHash: p.deposit_tx_hash ?? null,
    ckbUsdRate: p.ckb_usd_rate === null || p.ckb_usd_rate === undefined ? null : Number(p.ckb_usd_rate),
  };
}

/**
 * A restore in progress (past 30 days): each force-closed channel, its close transaction (the commitment the
 * wallet claims from) and, once claimed, the wallet's claim transaction.
 */
async function restoringInfo(ctx: Ctx, nodeId: string, pubkey: string) {
  const ev = await ctx.db
    .selectFrom("ledger_event")
    .select(["data", "created_at"])
    .where("type", "=", "wallet.channel_restoring")
    .where("ref_id", "=", nodeId)
    .where("created_at", ">", new Date(Date.now() - 30 * 86_400_000))
    .orderBy("id", "desc")
    .executeTakeFirst();
  if (!ev) return null;
  const data = ev.data as { channels?: Array<{ channelId: string; shannons: string }> };
  const done = await ctx.db.selectFrom("ledger_event").select("data").where("type", "=", "wallet.channel_restored").where("ref_id", "=", nodeId).where("created_at", ">=", ev.created_at).execute();
  const claimed = new Map(done.map((d) => [(d.data as { channelId: string }).channelId, (d.data as { txHash: string }).txHash]));
  const hubChannels = await ctx.hub.listChannels({ pubkey, includeClosed: true });
  return {
    since: ev.created_at.toISOString(),
    channels: (data.channels ?? []).map((c) => ({
      channelId: c.channelId,
      shannons: c.shannons,
      closeTxHash: hubChannels.find((h) => h.channelId === c.channelId)?.closeTxHash ?? null,
      claimTxHash: claimed.get(c.channelId) ?? null,
    })),
  };
}
