/**
 * Closing a lost wallet's channels. The owner's confirmation is recorded in the ledger first and is what counts:
 * the hub's answer to a force close can be lost, or the hub can be busy, and the wallet can only claim its side of
 * a channel it knows is closing. So every channel in a recorded request is closed until the hub lists it as closing.
 */
import type { Db } from "../db/index.js";
import type { HubFiber } from "../fiber/hub.js";

const CLOSING = new Set(["ShuttingDown", "Closed"]);
/** Older requests are long finished; a channel still open after this needs a person. */
const RETRY_FOR_MS = 7 * 86_400_000;

type RequestData = { node?: string; channels?: Array<string | { channelId: string }> };

/** Force-close each channel. A failure is reported, never thrown: `retryChannelCloses` closes what is left. */
export async function closeChannels(hub: HubFiber, channelIds: string[], onError: (msg: string, err: unknown) => void): Promise<void> {
  for (const id of channelIds) await hub.closeChannel(id, true).catch((err: unknown) => onError(`closing channel ${id} failed, will retry`, err));
}

/** Job: close any channel of a recorded recovery that the hub still lists as open. Returns how many it asked to close. */
export async function retryChannelCloses(db: Db, hub: HubFiber, onError: (msg: string, err: unknown) => void, now = new Date()): Promise<number> {
  const events = await db
    .selectFrom("ledger_event")
    .select("data")
    .where("type", "in", ["wallet.channel_restoring", "wallet.channel_abandoned"])
    .where("created_at", ">", new Date(now.getTime() - RETRY_FOR_MS))
    .execute();
  const requested = new Map<string, Set<string>>();
  for (const e of events) {
    const { node, channels } = e.data as RequestData;
    if (!node) continue;
    const ids = requested.get(node) ?? new Set<string>();
    for (const c of channels ?? []) ids.add(typeof c === "string" ? c : c.channelId);
    requested.set(node, ids);
  }
  if (!requested.size) return 0;
  // Only the owner's own channels, and none with money in flight (as when the request was made).
  const all = await hub.listChannels();
  const open = all.filter((c) => !CLOSING.has(c.stateName) && c.pendingTlcs.length === 0 && requested.get(c.peerPubkey.replace(/^0x/, ""))?.has(c.channelId));
  await closeChannels(hub, open.map((c) => c.channelId), onError);
  return open.length;
}
