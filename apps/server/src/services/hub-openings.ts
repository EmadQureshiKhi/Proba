/** Channels to the hub that are still being opened: the half-made ones nobody finishes, and the coins they need. */
import type { Db } from "../db/index.js";
import type { HubChannel, HubFiber } from "../fiber/hub.js";

/**
 * Before the funding transaction is signed there is no channel yet, only a conversation: no money is in it, it cannot
 * be closed, and it says nothing about what the wallet owns.
 */
const NEGOTIATING = new Set(["NegotiatingFunding", "CollaboratingFundingTx", "SigningCommitment"]);
export const isNegotiating = (c: Pick<HubChannel, "stateName">): boolean => NEGOTIATING.has(c.stateName);

/** A healthy opening agrees within half a minute, also in a crowd; the hub's own retries take about one. */
export const NEGOTIATION_LIMIT_MS = 3 * 60_000;

/**
 * Job: drop openings that went nowhere, such as those of a page that was closed in the middle. The hub keeps the coins
 * it picked for one out of use until then, and fnn would only let go of them after a day.
 */
export async function dropStaleOpenings(hub: HubFiber, onError: (msg: string, err: unknown) => void, now = new Date()): Promise<number> {
  const stale = (await hub.listChannels()).filter((c) => isNegotiating(c) && now.getTime() - c.createdAt.getTime() > NEGOTIATION_LIMIT_MS);
  let dropped = 0;
  for (const c of stale) {
    // It may have been signed since the list was read: the hub refuses then, and the channel goes on.
    await hub.abandonChannel(c.channelId).then(
      () => dropped++,
      (err) => onError("could not drop a half-made channel", err),
    );
  }
  return dropped;
}

/** After cutting the hub's coins, wait for the block (and the indexer) before looking at them again. */
const SPLIT_PAUSE_MS = 5 * 60_000;
const OPENING = new Set([...NEGOTIATING, "AwaitingTxSignatures", "AwaitingChannelReady"]);
/** Agreeing and confirming take about two minutes, on a slow day a few more. */
const OPENING_MS = 10 * 60_000;
/** Somebody who was just sent a top-up opens a channel in the next minutes. */
const TOP_UP_PAUSE_MS = 3 * 60_000;

/** Job: keep the hub's coins in enough pieces, but only while no channel is opening: a cut takes the largest coin away. */
export class HubCoins {
  private cutAt = 0;

  constructor(
    private readonly db: Db,
    private readonly hub: HubFiber,
    private readonly cut: () => Promise<string | null>,
  ) {}

  async run(now = new Date()): Promise<string | null> {
    if (now.getTime() - this.cutAt < SPLIT_PAUSE_MS) return null;
    // An old one is stuck (its page went away after the hub signed) and must not stop this for good.
    const opening = (await this.hub.listChannels()).some((c) => OPENING.has(c.stateName) && now.getTime() - c.createdAt.getTime() < OPENING_MS);
    if (opening) return null;
    const topUp = await this.db.selectFrom("sponsorship").select("id").where("created_at", ">", new Date(now.getTime() - TOP_UP_PAUSE_MS)).limit(1).executeTakeFirst();
    if (topUp) return null;
    const tx = await this.cut();
    if (tx) this.cutAt = now.getTime();
    return tx;
  }
}
