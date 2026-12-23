/**
 * Channels the hub's side of the chain says were closed by one side alone. fnn does that to a channel whose wallet
 * leaves a payment unanswered for 30 seconds, such as a laptop that fell asleep at the wrong moment. The wallet's own
 * node only finds out when it next looks at the chain, up to five minutes later, and nobody tells the person. So Proba
 * watches the hub's channels: it writes the closed one down, lets the wallet have a new deposit for its next channel,
 * and tells the open page at once. The wallet then opens a new channel by itself and later claims the old balance.
 */
import type { Db } from "../db/index.js";
import type { HubChannel, HubFiber } from "../fiber/hub.js";
import type { EventBus } from "./events.js";
import { appendLedger } from "./ledger.js";

/** Each side of a Fiber channel keeps 100 CKB in reserve; a close returns it with the balance. */
export const CHANNEL_RESERVE_SHANNONS = 100n * 100_000_000n;
/** Besides whenever an open channel is gone from the hub's list, the closed ones are read this often. */
const FULL_SCAN_MS = 5 * 60_000;
/** A claimed balance stays on the wallet's screen this long. */
const CLAIMED_SHOWN_MS = 24 * 3_600_000;

/** `last_error` of a payout that was on its way when its payee's channel closed. The hub has it back once Fiber's delay is over. */
export const ON_CLOSED_CHANNEL = "on its way when the payee's channel closed";

const bare = (pubkey: string) => pubkey.replace(/^0x/, "");

/** What a closed channel returns to the wallet: its side and its reserve, without what is still locked in payments. */
export const walletSide = (c: Pick<HubChannel, "remoteBalance" | "receivedTlcBalance">): bigint => c.remoteBalance - c.receivedTlcBalance + CHANNEL_RESERVE_SHANNONS;

/** Fiber's delay after a close: one CKB epoch. */
const DELAY_MS = 4 * 3_600_000;
/** When the last payment that was under way ends, whoever sent it, if Fiber's own delay is over before that. The hub leaves the channel alone until then. */
function lastPayment(c: Pick<HubChannel, "pendingTlcs">, now: Date): Date | null {
  const last = Math.max(0, ...c.pendingTlcs.map((t) => t.expiry.getTime()));
  return last > now.getTime() + DELAY_MS ? new Date(last) : null;
}

/** Is a payout on its way to this wallet, other than one caught in a channel that has closed since? That one can take hours. */
export async function payoutOnItsWay(db: Db, pubkey: string): Promise<boolean> {
  const row = await db
    .selectFrom("payout as p")
    .select("p.id")
    .where("p.payee_pubkey", "=", pubkey)
    .where("p.status", "=", "sending")
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom("payout_attempt as a")
            .innerJoin("fiber_node as n", (j) => j.on("n.pubkey", "=", pubkey))
            .innerJoin("closed_channel as c", "c.node_id", "n.id")
            .select("a.id")
            .whereRef("a.payout_id", "=", "p.id")
            .whereRef("a.payment_hash", "=", "p.payment_hash")
            .whereRef("c.created_at", ">", "a.started_at"),
        ),
      ),
    )
    .limit(1)
    .executeTakeFirst();
  return row !== undefined;
}

export class ClosedChannels {
  /** Channels that need no second look: written down, or of a wallet nobody uses any more. */
  private readonly done = new Set<string>();
  private fullScanAt = 0;
  /** The channels the hub listed as not closed last time. fnn leaves one out the moment its closing transaction is sent. */
  private open = new Set<string>();

  constructor(
    private readonly db: Db,
    private readonly hub: Pick<HubFiber, "listChannels">,
    private readonly bus: EventBus,
  ) {}

  /** Job. Returns how many channels it wrote down. */
  async run(now = new Date()): Promise<number> {
    const open = new Set((await this.hub.listChannels()).map((c) => c.channelId));
    // The first run after a start always looks: one may have closed while the server was down.
    const look = now.getTime() - this.fullScanAt >= FULL_SCAN_MS || [...this.open].some((id) => !open.has(id));
    if (!look) {
      this.open = open;
      return 0;
    }
    const closed = (await this.hub.listChannels({ includeClosed: true })).filter((c) => (c.close === "alone" || c.close === "published") && !this.done.has(c.channelId));
    let found = 0;
    const unsure = new Set<string>();
    if (closed.length) {
      const nodes = await this.db
        .selectFrom("fiber_node")
        .select(["id", "account_id", "pubkey"])
        .where("pubkey", "in", [...new Set(closed.map((c) => bare(c.peerPubkey)))])
        .where("retired_at", "is", null)
        .where("custodial", "=", false)
        .execute();
      for (const node of nodes) {
        const theirs = closed.filter((c) => bare(c.peerPubkey) === node.pubkey);
        const cashedOut = await this.cashedOut(node.id, theirs);
        const alone = theirs.filter((c) => !cashedOut.has(c.channelId));
        if (alone.length) found += await this.record(node, alone, now);
        // Cancelled holds that the wallet had not let go of yet come back on chain, like the rest (the watcher marks the others).
        const cancelled = alone.flatMap((c) => c.pendingTlcs.map((t) => t.paymentHash));
        if (cancelled.length) await this.db.updateTable("tranche").set({ channel_closed_at: now }).where("payment_hash", "in", cancelled).where("status", "=", "cancelled").where("channel_closed_at", "is", null).execute();
        // A cash-out on its way is looked at again: the hub may still have to close that channel alone.
        for (const id of cashedOut) unsure.add(id);
      }
      for (const c of closed) if (!unsure.has(c.channelId)) this.done.add(c.channelId);
    }
    // Only now: when anything above failed, the next run looks again.
    this.open = open;
    this.fullScanAt = now.getTime();
    return found;
  }

  /** Those of a wallet's closing channels that it is cashing out: it says so before its node closes one. */
  private async cashedOut(nodeId: string, channels: HubChannel[]): Promise<Set<string>> {
    const published = channels.filter((c) => c.close === "published");
    if (published.length === 0) return new Set();
    const events = await this.db.selectFrom("ledger_event").select("data").where("type", "=", "wallet.cash_out").where("ref_id", "=", nodeId).execute();
    const asked = new Set(events.map((e) => String((e.data as { channelId?: string }).channelId)));
    return new Set(published.map((c) => c.channelId).filter((id) => asked.has(id)));
  }

  private async record(node: { id: string; account_id: string; pubkey: string }, channels: HubChannel[], now: Date): Promise<number> {
    const fresh = await this.db.transaction().execute(async (tx) => {
      const rows = await tx
        .insertInto("closed_channel")
        .values(channels.map((c) => ({ channel_id: c.channelId, node_id: node.id, shannons: walletSide(c), held_shannons: c.receivedTlcBalance, held_until: lastPayment(c, now), reason: "found" as const })))
        // Closed on the owner's word (recover), and written down then.
        .onConflict((oc) => oc.column("channel_id").doNothing())
        .returning(["channel_id", "shannons"])
        .execute();
      if (rows.length === 0) return 0;
      await appendLedger(tx, {
        campaignId: null,
        type: "wallet.channel_closed",
        refId: node.id,
        data: { node: node.pubkey, channels: rows.map((r) => ({ channelId: r.channel_id, shannons: r.shannons.toString() })) },
      });
      // The deposit that opened this channel went with it, so the next one may have its own. A deposit made after this
      // channel opened belongs to a newer channel.
      const opened = Math.max(...channels.filter((c) => rows.some((r) => r.channel_id === c.channelId)).map((c) => c.createdAt.getTime()));
      await tx
        .updateTable("sponsorship")
        .set({ status: "closed" })
        .where("account_id", "=", node.account_id)
        .where("status", "in", ["sent", "committed"])
        .where("created_at", "<=", new Date(opened))
        .execute();
      await tx.updateTable("payout").set({ last_error: ON_CLOSED_CHANNEL, updated_at: new Date() }).where("payee_pubkey", "=", node.pubkey).where("status", "=", "sending").execute();
      return rows.length;
    });
    if (fresh) this.bus.publish({ type: "wallet.channel_closed", accountId: node.account_id });
    return fresh;
  }
}

/** Closed channels whose balance is still to come back to this wallet. */
export async function unclaimedChannels(db: Db, nodeId: string): Promise<string[]> {
  const rows = await db.selectFrom("closed_channel").select("channel_id").where("node_id", "=", nodeId).where("reason", "<>", "forfeit").where("claim_tx_hash", "is", null).execute();
  return rows.map((r) => r.channel_id);
}

/** For the wallet: each closed channel, its close transaction (what the wallet claims from) and its claim once sent. */
export async function comingBack(db: Db, hub: Pick<HubFiber, "listChannels">, node: { id: string; pubkey: string }, now = new Date()) {
  const rows = await db
    .selectFrom("closed_channel")
    .select(["channel_id", "shannons", "held_shannons", "held_until", "claim_tx_hash", "created_at"])
    .where("node_id", "=", node.id)
    .where("reason", "<>", "forfeit")
    .where((eb) => eb.or([eb("claim_tx_hash", "is", null), eb("claimed_at", ">", new Date(now.getTime() - CLAIMED_SHOWN_MS))]))
    .orderBy("created_at")
    .orderBy("channel_id")
    .execute();
  if (rows.length === 0) return null;
  const hubChannels = await hub.listChannels({ pubkey: node.pubkey, includeClosed: true });
  return {
    since: (rows.findLast((r) => !r.claim_tx_hash) ?? rows.at(-1)!).created_at.toISOString(),
    channels: rows.map((r) => ({
      channelId: r.channel_id,
      shannons: r.shannons.toString(),
      heldShannons: r.held_shannons.toString(),
      heldUntil: r.held_until?.toISOString() ?? null,
      closeTxHash: hubChannels.find((c) => c.channelId === r.channel_id)?.closeTxHash ?? null,
      claimTxHash: r.claim_tx_hash,
    })),
  };
}
