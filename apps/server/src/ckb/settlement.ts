/**
 * Who gets what from a channel that one side closed alone, read from the chain.
 *
 * The closing transaction holds the channel's money in one cell. The cell's lock args carry the hash of a settlement
 * script that lists every payment still under way and both balances. The script itself is public once the first side
 * has taken its part: the lock asks for it in the witness. (The browser wallet reads the same script to claim its
 * balance: apps/web/src/wallet/settlement.ts.)
 */
import { ccc } from "@ckb-ccc/core";
import { CHANNEL_RESERVE_SHANNONS, type HubChannel } from "../fiber/hub.js";

export type SettlementClient = Pick<ccc.Client, "getTransaction" | "findTransactions">;

export interface CloseTerms {
  /** Hashes of the payments still under way: 20 or 32 bytes of each, without 0x. */
  payments: string[];
  /** What the two sides get, in shannons, their reserves included. */
  sides: [bigint, bigint];
}

/** Lock args: aggregated key hash (20), delay (8), commitment number (8), settlement script hash (20), flags. */
const SHARED_ARGS = 36;
const SCRIPT_HASH_END = 56;
/** Witness: an empty WitnessArgs (16), the number of unlocks (1), the script, the unlocks. */
const EMPTY_WITNESS_ARGS = "10000000100000001000000010000000";
const SCRIPT_AT = 17;
/** Script: the number of payments (1), the payments, then a key hash (20) and an amount (16) for each side. */
const SIDE = 36;
/** Payment: type (1), amount (16), payment hash (20 or 32), two key hashes (20 each), expiry (8). */
const HASH_AT = 17;
const paymentSize = (hashLen: number) => 65 + hashLen;

const bytes = (hex: string) => Buffer.from(hex.replace(/^0x/, ""), "hex");
const amountAt = (b: Buffer, at: number) => b.readBigUInt64LE(at) + (b.readBigUInt64LE(at + 8) << 64n);

/** The terms a settlement witness spells out, if its script is the one these lock args promise; null otherwise. */
export function termsIn(witness: Buffer, lockArgs: Buffer): CloseTerms | null {
  if (lockArgs.length < SCRIPT_HASH_END || witness.length <= SCRIPT_AT || witness.subarray(0, 16).toString("hex") !== EMPTY_WITNESS_ARGS) return null;
  const promised = lockArgs.subarray(SHARED_ARGS, SCRIPT_HASH_END);
  const count = witness[SCRIPT_AT]!;
  // How long payment hashes are is not written anywhere: the length that gives the promised hash is right.
  for (const hashLen of [32, 20]) {
    const size = paymentSize(hashLen);
    const sidesAt = 1 + count * size;
    const script = witness.subarray(SCRIPT_AT, SCRIPT_AT + sidesAt + 2 * SIDE);
    if (script.length !== sidesAt + 2 * SIDE || !bytes(ccc.hashCkb(script)).subarray(0, 20).equals(promised)) continue;
    return {
      payments: Array.from({ length: count }, (_, i) => script.subarray(1 + i * size + HASH_AT, 1 + i * size + HASH_AT + hashLen).toString("hex")),
      sides: [amountAt(script, sidesAt + 20), amountAt(script, sidesAt + SIDE + 20)],
    };
  }
  return null;
}

/** The terms a closing transaction settles on. Null until somebody has taken a part of its cell, after Fiber's delay of about four hours. */
export async function closeTerms(client: SettlementClient, closeTxHash: string): Promise<CloseTerms | null> {
  const close = await client.getTransaction(closeTxHash);
  // The proof starts from the hash the hub gave: what the chain's public node says about it has to match.
  if (close?.status !== "committed" || close.transaction.hash() !== closeTxHash) return null;
  const lock = close.transaction.outputs[0]?.lock;
  const args = bytes(lock?.args ?? "0x");
  if (!lock || args.length < SCRIPT_HASH_END) return null;
  const search = { script: { codeHash: lock.codeHash, hashType: lock.hashType, args: ccc.hexFrom(args.subarray(0, SHARED_ARGS)) }, scriptType: "lock", scriptSearchMode: "prefix", groupByTransaction: true } as const;
  for await (const t of client.findTransactions(search, "asc", 20)) {
    if (t.txHash === closeTxHash) continue;
    const spend = await client.getTransaction(t.txHash);
    if (spend?.status !== "committed") continue;
    const at = spend.transaction.inputs.findIndex((i) => i.previousOutput.txHash === closeTxHash && Number(i.previousOutput.index) === 0);
    if (at >= 0) return termsIn(bytes(spend.transaction.witnesses[at] ?? "0x"), args);
  }
  return null;
}

const outbound = (status: unknown) => (status as { Outbound?: string } | null)?.Outbound;

/**
 * Is it certain that a payment the hub sent into this channel was neither paid nor can be claimed any more?
 * Not being among the payments under way says little by itself: a payment that arrived is not there either, its money
 * is in the payee's share. So the hub must never have had the payee's receipt, and the money must be in its own share.
 */
export function neverArrived(channel: Pick<HubChannel, "pendingTlcs" | "localBalance">, terms: CloseTerms, paymentHash: string): boolean {
  const listed = (hash: string) => terms.payments.some((h) => hash.replace(/^0x/, "").startsWith(h));
  const sent = channel.pendingTlcs.filter((t) => t.paymentHash === paymentHash);
  if (sent.length === 0 || !sent.every((t) => outbound(t.status) === "Committed") || listed(paymentHash)) return false;
  // The hub's balance still counts what it has under way; the closing transaction counts that apart.
  const underWay = channel.pendingTlcs.filter((t) => outbound(t.status) !== undefined && listed(t.paymentHash)).reduce((sum, t) => sum + t.amount, 0n);
  return terms.sides.includes(channel.localBalance + CHANNEL_RESERVE_SHANNONS - underWay);
}
