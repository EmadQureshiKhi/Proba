/** Browser Fiber nodes registered to accounts, and their one-time testnet sponsorship. */
import { isAddressOn, type Network } from "@proba/shared";
import { sql, type Db, type Tx } from "../db/index.js";
import type { FiberNode, Payout, SponsorshipTable } from "../db/types.js";
import type { Selectable } from "kysely";
import { badRequest, conflict } from "../http/errors.js";
import { BUILDER_SPONSOR_SHANNONS, SendOutcomeUnknown, SponsorPoolEmptyError, type SponsorPool } from "../ckb/sponsor-pool.js";
import type { ccc } from "@ckb-ccc/core";
import { appendLedger } from "./ledger.js";

const PUBKEY_RE = /^(02|03)[0-9a-f]{64}$/;

export function normalisePubkey(pubkey: string): string {
  const p = pubkey.trim().replace(/^0x/, "").toLowerCase();
  if (!PUBKEY_RE.test(p)) throw badRequest("bad_pubkey", "Expected a 33-byte compressed public key.");
  return p;
}

/** An open wallet reports presence every 30 s (Chrome may slow a hidden tab to once a minute). */
export const PRESENCE_FRESH_MS = 90_000;

/**
 * Why nobody may be behind this wallet right now, or null. Only browser wallets report presence: custodial and
 * server-run nodes (custody, the demo builder) never do and are always reachable. Presence is a real-time signal,
 * stamped by the request that reports it, so it is compared with the wall clock, not the campaign clock.
 */
export async function walletAway(db: Db | Tx, pubkey: string, freshMs = PRESENCE_FRESH_MS): Promise<string | null> {
  const node = await db
    .selectFrom("fiber_node")
    .select(["custodial", "last_seen_online", "away_at"])
    .where("pubkey", "=", pubkey)
    .where("retired_at", "is", null)
    .executeTakeFirst();
  if (!node || node.custodial || node.last_seen_online === null) return null;
  if (node.away_at !== null && node.away_at.getTime() >= node.last_seen_online.getTime()) return "payee's page went away";
  if (Date.now() - node.last_seen_online.getTime() > freshMs) return "payee's wallet is not open";
  return null;
}

export async function activeNode(db: Db, accountId: string): Promise<FiberNode | null> {
  return (await db.selectFrom("fiber_node").selectAll().where("account_id", "=", accountId).where("retired_at", "is", null).executeTakeFirst()) ?? null;
}

/**
 * Retire the account's current wallet in favour of `newPubkey`. Payouts waiting on the old wallet need an invoice
 * from the new one, unless a send to the old wallet might still land (an attempt with no definite outcome): those
 * stay put until the outbox resolves them.
 */
export async function retireNode(tx: Tx, accountId: string, nodeId: string, newPubkey: string): Promise<void> {
  await tx.updateTable("fiber_node").set({ retired_at: new Date() }).where("id", "=", nodeId).execute();
  await tx
    .updateTable("payout")
    .set({ status: "needs_invoice", invoice: null, payment_hash: null, payee_pubkey: newPubkey, last_error: "wallet replaced; new invoice needed", updated_at: new Date() })
    .where("payee_account_id", "=", accountId)
    .where("status", "in", ["ready", "waiting_payee", "needs_capacity", "needs_invoice"])
    .where((eb) =>
      eb.not(
        eb.exists(
          eb.selectFrom("payout_attempt").select("payout_attempt.id").whereRef("payout_attempt.payout_id", "=", "payout.id").where((x) => x.or([x("payout_attempt.outcome", "is", null), x("payout_attempt.outcome", "=", "unknown")])),
        ),
      ),
    )
    .execute();
}

/**
 * Register (or confirm) the account's browser node. A different pubkey means the browser lost its
 * node store: the old node is retired and payouts still waiting on it are asked for new invoices.
 *
 * `keepWallet` (mainnet rules): the wallet comes from the passkey alone, so a different pubkey is never a lost store.
 * It means the passkey answered with a different key (some phones do when used by QR code instead of on the phone
 * itself). Replacing would hide the wallet that holds the money, so it is refused.
 */
export async function registerNode(db: Db, accountId: string, pubkeyIn: string, ckbAddress: string, network: Network = "testnet", opts: { keepWallet?: boolean } = {}): Promise<{ node: FiberNode; replaced: boolean }> {
  const pubkey = normalisePubkey(pubkeyIn);
  if (!isAddressOn(network, ckbAddress)) throw badRequest("bad_address", `Expected a CKB ${network} address.`);
  return db.transaction().execute(async (tx) => {
    const owner = await tx.selectFrom("fiber_node").select(["account_id"]).where("pubkey", "=", pubkey).where("custodial", "=", false).executeTakeFirst();
    if (owner && owner.account_id !== accountId) throw conflict("node_taken", "This wallet belongs to another account.");
    const current = await tx.selectFrom("fiber_node").selectAll().where("account_id", "=", accountId).where("retired_at", "is", null).forUpdate().executeTakeFirst();
    if (current?.pubkey === pubkey) return { node: current, replaced: false };
    if (current && opts.keepWallet) throw conflict("other_wallet", "Your passkey opened a different wallet from the one on your account. Unlock it the way you did when you signed up.");
    if (owner) throw conflict("node_retired", "This wallet was retired for your account; reload Proba to set up a new one.");
    let replaced = false;
    if (current) {
      await retireNode(tx, accountId, current.id, pubkey);
      replaced = true;
    }
    const node = await tx.insertInto("fiber_node").values({ account_id: accountId, pubkey, ckb_address: ckbAddress }).returningAll().executeTakeFirstOrThrow();
    return { node, replaced };
  });
}

type Sponsorship = Selectable<SponsorshipTable>;

export interface SponsorLimits {
  perIpPerDay: number;
  /** All addresses together. A backstop for the per-address count, which trusts forwarded-for headers. */
  perHour: number;
  /**
   * Mainnet rules: the deposit is the payee's own money. It is sent only once their approved, unpaid earnings
   * cover it, and it pays those earnings (oldest first) on chain, so Proba gives nothing away.
   */
  fromEarnings?: boolean;
  /** Called after commit for each payout the deposit paid in full (tranche settlement follows paid work). */
  onDepositPaid?: (p: Payout) => Promise<void>;
}

/**
 * Payouts a deposit may pay: approved, unpaid, not already covered, and never sent, or sent and known to have come
 * back (its payee's channel closed under it), so that no Fiber payment can still arrive for it.
 */
function depositablePayouts(tx: Tx, accountId: string) {
  return tx
    .selectFrom("payout")
    .selectAll()
    .where("payee_account_id", "=", accountId)
    .where("kind", "in", ["base", "bonus", "repro_fee"])
    .where("status", "in", ["needs_invoice", "superseded", "ready", "waiting_payee", "needs_capacity"])
    .where((eb) =>
      eb.or([
        eb("attempts", "=", 0),
        eb.and([
          eb("status", "=", "needs_invoice"),
          eb("payment_hash", "is", null),
          eb.not(
            eb.exists(
              eb
                .selectFrom("payout_attempt as a")
                .select("a.id")
                .whereRef("a.payout_id", "=", "payout.id")
                .where((e) => e.or([e("a.outcome", "is", null), e("a.outcome", "in", ["unknown", "success"])])),
            ),
          ),
        ]),
      ]),
    )
    .where((eb) => eb("deposit_shannons", "<", eb.ref("amount_shannons")))
    .orderBy("approved_at")
    .orderBy("id");
}

/** What a deposit could cover now, in shannons. */
export async function depositableShannons(db: Db | Tx, accountId: string): Promise<bigint> {
  const rows = await depositablePayouts(db as Tx, accountId).execute();
  return rows.reduce((a, p) => a + (p.amount_shannons - p.deposit_shannons), 0n);
}

/**
 * Send the one-time testnet sponsorship (600 CKB) that funds the node's channel to the hub.
 *
 * Pool cells never contend, so nothing on the chain side stops a burst of parallel requests: the database does.
 * One transaction, serialised by an advisory lock (sponsorships are rare, so one lock for all is cheap), checks the
 * hourly cap and the daily per-address count, and the partial unique index on live sponsorships admits one row per
 * account. Only the request that inserted the row sends, after commit; every other request gets the account's
 * existing sponsorship back.
 */
export async function sponsorNode(
  db: Db,
  pool: Pick<SponsorPool, "amount" | "sponsor">,
  accountId: string,
  ip: string | null,
  limits: SponsorLimits,
): Promise<{ txHash: string | null; status: string; amountShannons: bigint }> {
  const node = await activeNode(db, accountId);
  if (!node) throw badRequest("no_node", "Set up your wallet first.");
  if (node.custodial) throw badRequest("custodial_wallet", "The custodial wallet needs no top-up.");
  const live = (tx: Tx) => tx.selectFrom("sponsorship").selectAll().where("account_id", "=", accountId).where("status", "not in", ["failed", "closed"]).executeTakeFirst();
  const claimed = await db.transaction().execute(async (tx): Promise<{ newId: string } | { existing: Sponsorship | undefined }> => {
    await sql`SELECT pg_advisory_xact_lock(hashtext('sponsorship'))`.execute(tx);
    // The account's own sponsorship first: asking again from a capped address still returns it.
    const existing = await live(tx);
    if (existing) return { existing };
    if (limits.fromEarnings) {
      const earned = await depositableShannons(tx, accountId);
      if (earned < pool.amount) {
        throw conflict("deposit_after_earnings", `Your wallet's deposit is paid from your own earnings. It goes out once your approved, unpaid steps reach ${pool.amount / 100_000_000n} CKB (${earned / 100_000_000n} so far).`);
      }
    }
    const lastHour = await tx
      .selectFrom("sponsorship")
      .select((eb) => eb.fn.countAll<string>().as("n"))
      .where("created_at", ">", new Date(Date.now() - 3_600_000))
      .where("status", "<>", "failed")
      .executeTakeFirstOrThrow();
    if (Number(lastHour.n) >= limits.perHour) {
      throw conflict("limit_reached", "Proba has handed out all its testnet top-ups for this hour. Try again later, or use the custodial wallet below.");
    }
    if (ip) {
      const recent = await tx
        .selectFrom("sponsorship")
        .select((eb) => eb.fn.countAll<string>().as("n"))
        .where("ip", "=", ip)
        .where("created_at", ">", new Date(Date.now() - 86_400_000))
        .where("status", "<>", "failed")
        .executeTakeFirstOrThrow();
      if (Number(recent.n) >= limits.perIpPerDay) throw conflict("limit_reached", "This network has used up today's wallet top-ups. Try again tomorrow, or from another network.");
    }
    const inserted = await tx
      .insertInto("sponsorship")
      .values({ node_id: node.id, account_id: accountId, amount_shannons: pool.amount, status: "pending", ip, earned: Boolean(limits.fromEarnings) })
      .onConflict((oc) => oc.column("account_id").where(sql<boolean>`status NOT IN ('failed', 'closed')`).doNothing())
      .returning("id")
      .executeTakeFirst();
    if (inserted) return { newId: inserted.id };
    // A request for the same account from another address inserted first; return that sponsorship.
    return { existing: await live(tx) };
  });
  if ("existing" in claimed) {
    const existing = claimed.existing;
    // The winner's send failed between its insert and our read: nothing live to return, so ask the client to retry.
    if (!existing) throw conflict("sponsorship_busy", "Your top-up is being set up. Try again in a moment.");
    return { txHash: existing.tx_hash, status: existing.status, amountShannons: existing.amount_shannons };
  }
  const id = claimed.newId;
  let signed: string | null = null;
  let sent: string;
  try {
    const { txHash } = await pool.sponsor(node.ckb_address, async (hash) => {
      await db.updateTable("sponsorship").set({ tx_hash: hash }).where("id", "=", id).execute();
      signed = hash;
    });
    sent = txHash;
  } catch (err) {
    // It may be on its way. The row stays pending with its hash, so nothing more is sent until the chain has answered.
    if (err instanceof SendOutcomeUnknown) return { txHash: signed, status: "pending", amountShannons: pool.amount };
    await db.updateTable("sponsorship").set({ status: "failed", error: (err as Error).message }).where("id", "=", id).where("status", "=", "pending").execute();
    if (err instanceof SponsorPoolEmptyError) {
      // Tell the operator once per hour, and the user what to do now.
      const recent = await db.selectFrom("ops_alert").select("id").where("kind", "=", "sponsor").where("resolved_at", "is", null).where("created_at", ">", new Date(Date.now() - 3_600_000)).executeTakeFirst();
      if (!recent) {
        await db.insertInto("ops_alert").values({ kind: "sponsor", message: emptyPool(pool.amount), data: JSON.stringify({}) }).execute();
      }
      throw conflict("sponsor_pool_empty", "Proba's free testnet top-ups are used up for now. Try again later, or use the custodial wallet below.");
    }
    throw err;
  }
  // Outside the catch above: the money has left, so nothing after this may mark the top-up failed (a failed one is
  // sent again). What cannot be written down now is written down by settleSponsorships.
  const recorded = await recordSent(db, id, sent, limits).then(() => true).catch((err: unknown) => console.error("recording a sent deposit failed, will retry", err));
  return { txHash: sent, status: recorded ? "sent" : "pending", amountShannons: pool.amount };
}

const emptyPool = (amount: bigint) => `The ${amount === BUILDER_SPONSOR_SHANNONS ? "builder" : "tester"} top-up pool is empty; refill it with src/cli/sponsor-pool.ts.`;

/** Write a sent deposit down once: its ledger row, and on mainnet rules the payouts it paid. */
async function recordSent(db: Db, id: string, txHash: string, opts: Pick<SponsorLimits, "onDepositPaid">): Promise<void> {
  const coveredPaid = await db.transaction().execute(async (tx) => {
    const s = await tx.selectFrom("sponsorship as s").innerJoin("fiber_node as n", "n.id", "s.node_id").select(["s.id", "s.status", "s.earned", "s.account_id", "s.amount_shannons", "n.pubkey"]).where("s.id", "=", id).forUpdate("s").executeTakeFirstOrThrow();
    if (s.status !== "pending") return [];
    await tx.updateTable("sponsorship").set({ status: "sent", tx_hash: txHash }).where("id", "=", id).execute();
    // One got through, so somebody refilled the pool.
    await tx.updateTable("ops_alert").set({ resolved_at: new Date() }).where("kind", "=", "sponsor").where("message", "=", emptyPool(s.amount_shannons)).where("resolved_at", "is", null).execute();
    await appendLedger(tx, { campaignId: null, type: "sponsorship.sent", refId: id, data: { node: s.pubkey, txHash, amountShannons: s.amount_shannons.toString(), fromEarnings: s.earned } });
    return s.earned ? applyDeposit(tx, s.account_id, id, s.amount_shannons, txHash) : [];
  });
  // Settling the tranche these payouts used is also done by the deadline guard and at close.
  for (const p of coveredPaid) await opts.onDepositPaid?.(p).catch((err: unknown) => console.error("after a deposit paid a payout", err));
}

/** A send in progress answers within this. */
const SEND_MS = 30_000;
/** A transaction that is not on the chain or on its way after this never will be. One node saying no before means little. */
const NEVER_SENT_MS = 10 * 60_000;

/** Job: deposits whose sending or recording was interrupted. The chain says whether the money left. */
export async function settleSponsorships(db: Db, chain: { getTransaction(hash: string): Promise<{ status: string; reason?: string } | undefined> }, opts: Pick<SponsorLimits, "onDepositPaid">, now = new Date()): Promise<void> {
  const open = await db.selectFrom("sponsorship").select(["id", "tx_hash", "created_at"]).where("status", "=", "pending").where("created_at", "<", new Date(now.getTime() - SEND_MS)).execute();
  for (const s of open) {
    const found = s.tx_hash ? await chain.getTransaction(s.tx_hash) : undefined;
    if (found && found.status !== "unknown" && found.status !== "rejected") await recordSent(db, s.id, s.tx_hash!, opts);
    else if (now.getTime() - s.created_at.getTime() > NEVER_SENT_MS) {
      await db.updateTable("sponsorship").set({ status: "failed", error: found?.reason ?? "never sent" }).where("id", "=", s.id).where("status", "=", "pending").execute();
    }
  }
}

/** Refresh a sent sponsorship's status from the chain. */
export async function refreshSponsorship(db: Db, client: ccc.Client, accountId: string) {
  const s = await db.selectFrom("sponsorship").selectAll().where("account_id", "=", accountId).orderBy("created_at", "desc").executeTakeFirst();
  if (!s) return null;
  if (s.status === "sent" && s.tx_hash) {
    const res = await client.getTransaction(s.tx_hash);
    if (res?.status === "committed") {
      await db.updateTable("sponsorship").set({ status: "committed" }).where("id", "=", s.id).execute();
      return { ...s, status: "committed" as const };
    }
    if (res?.status === "rejected" && Date.now() - s.created_at.getTime() > NEVER_SENT_MS) {
      await db.updateTable("sponsorship").set({ status: "failed", error: res.reason ?? "rejected" }).where("id", "=", s.id).execute();
      return { ...s, status: "failed" as const };
    }
  }
  return s;
}

/** A device that has not reported for this long no longer holds the wallet. */
export const DEVICE_QUIET_MS = 90_000;

/**
 * Mainnet rules: a wallet's keys come from the passkey alone, so the same wallet could start on two devices and
 * diverge, which loses money. The device that reported last holds it; another device takes over only after
 * the holder has been quiet for DEVICE_QUIET_MS. Atomic: one conditional update.
 */
export async function claimDevice(db: Db, nodeId: string, deviceId: string, now: Date): Promise<boolean> {
  const r = await db
    .updateTable("fiber_node")
    .set({ active_device: deviceId, active_device_seen: now })
    .where("id", "=", nodeId)
    .where((eb) => eb.or([eb("active_device", "is", null), eb("active_device", "=", deviceId), eb("active_device_seen", "<", new Date(now.getTime() - DEVICE_QUIET_MS))]))
    .executeTakeFirst();
  return r.numUpdatedRows === 1n;
}

/**
 * Apply a sent deposit to the payee's oldest unpaid payouts. A payout it covers in full is paid (on chain, by the
 * deposit transaction); a partly covered one asks the wallet for a new invoice for the rest. Returns the payouts
 * paid in full. Runs in the transaction that records the deposit as sent.
 */
export async function applyDeposit(tx: Tx, accountId: string, sponsorshipId: string, amount: bigint, txHash: string): Promise<Payout[]> {
  let left = amount;
  const paid: Payout[] = [];
  const entries: Array<Parameters<typeof appendLedger>[1]> = [];
  for (const p of await depositablePayouts(tx, accountId).forUpdate().execute()) {
    if (left === 0n) break;
    const take = left < p.amount_shannons - p.deposit_shannons ? left : p.amount_shannons - p.deposit_shannons;
    left -= take;
    const covered = p.deposit_shannons + take;
    const full = covered === p.amount_shannons;
    const row = await tx
      .updateTable("payout")
      .set(
        full
          ? { deposit_shannons: covered, deposit_sponsorship_id: sponsorshipId, status: "paid", paid_at: new Date(), invoice: null, payment_hash: null, last_error: null, updated_at: new Date() }
          : { deposit_shannons: covered, deposit_sponsorship_id: sponsorshipId, status: "needs_invoice", invoice: null, payment_hash: null, invoice_expires_at: null, last_error: null, updated_at: new Date() },
      )
      .where("id", "=", p.id)
      .returningAll()
      .executeTakeFirstOrThrow();
    entries.push({
      campaignId: p.campaign_id,
      type: full ? "payout.paid_by_deposit" : "payout.deposit_applied",
      refId: p.id,
      data: { kind: p.kind, submissionId: p.submission_id, amountShannons: p.amount_shannons.toString(), depositShannons: covered.toString(), sponsorshipId, txHash, payee: p.payee_pubkey },
    });
    if (full) paid.push(row);
  }
  // Always in the same order of campaigns, so two deposits cannot wait for each other's ledger.
  for (const e of entries.sort((a, b) => ((a.campaignId ?? "") < (b.campaignId ?? "") ? -1 : 1))) await appendLedger(tx, e);
  if (left > 0n) {
    // Earnings were checked under the sponsorship lock; a payout paid or failed since then leaves this much uncovered.
    await tx.insertInto("ops_alert").values({ kind: "deposit_uncovered", message: `Deposit ${sponsorshipId} exceeded the payee's unpaid earnings by ${left} shannons`, data: JSON.stringify({ sponsorshipId, accountId, shannons: left.toString() }) }).execute();
  }
  return paid;
}

/**
 * The account's wallet channel was closed (cash-out, or a new channel after this browser lost the old one's data):
 * its deposit went with it, so the next channel may get a new one (on mainnet rules, again from earnings).
 * `before`: one made later is for that next channel already.
 */
export async function closeSponsorships(db: Db | Tx, accountId: string, before?: Date): Promise<void> {
  await db.updateTable("sponsorship").set({ status: "closed" }).where("account_id", "=", accountId).where("status", "in", ["sent", "committed"]).$if(before !== undefined, (q) => q.where("created_at", "<=", before!)).execute();
}
