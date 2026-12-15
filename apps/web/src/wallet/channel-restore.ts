/**
 * Restore a channel's balance from its encrypted key backup (see channel-backup.ts).
 *
 * After Proba's hub force-closes a channel this browser lost, Fiber holds the commitment cell for its delay (one CKB
 * epoch, about four hours) so neither side can publish an old state. The hub's watchtower then settles its own side;
 * what is left is a cell under Fiber's commitment lock whose settlement script names this wallet's channel key
 * (the channel's untweaked tlc_base_key). This module finds that cell, checks it is ours, and spends it to the
 * wallet's own address with the settlement unlock (fiber-scripts commitment-lock):
 *
 *   witness = empty WitnessArgs (16 bytes) || unlock count 0x01 || settlement script || unlock type || 0x00 || sig65
 *
 * where the settlement script is: pending HTLC count, remote pubkey hash (20) and amount (u128 LE), local pubkey hash
 * (20) and amount, and the signature is a 65-byte recoverable secp256k1 signature (CKB format) over
 * blake2b_ckb(raw transaction with its cell deps emptied). The hub's slot being zero, both sides are settled after
 * this unlock, so the contract checks no output: one input, one output to the wallet, a small fee.
 */
import { blake2bCkb, openChannelKeys, type StoredBackup } from "./channel-backup";

const EMPTY_WITNESS_ARGS = "10000000100000001000000010000000";
const FEE_SHANNONS = 100_000n; // 0.001 CKB, far above the minimum fee rate for a one-input, one-output transaction
const SLOT = 36;

export type ClaimResult =
  | { status: "waiting_close" }
  | { status: "waiting_settlement" }
  | { status: "claimed"; txHash: string; shannons: bigint }
  | { status: "unsupported"; reason: string };

function hex(bytes: Uint8Array): `0x${string}` {
  return `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

function bytes(h: string): Uint8Array {
  const s = h.replace(/^0x/, "");
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function equal(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/** The settlement script a hub settlement left in its witness: 0 pending HTLCs, then the two party slots. */
function settlementScriptOf(witness: Uint8Array): Uint8Array | null {
  if (witness.length < 17 + 1 + 2 * SLOT) return null;
  if (hex(witness.subarray(0, 16)).slice(2) !== EMPTY_WITNESS_ARGS) return null;
  if (witness[16] === 0 || witness[17] !== 0) return null; // revocation unlock, or HTLCs still pending
  return witness.slice(17, 17 + 1 + 2 * SLOT);
}

/**
 * Match a settlement witness against a live commitment cell's lock args: whether this wallet's key hash holds a slot,
 * and the successor settlement script that the cell's args commit to (the other slot zeroed). Null if not ours.
 */
export function matchSettlement(witness: Uint8Array, myHash: Uint8Array, cellArgs: Uint8Array): { successor: Uint8Array; mineIsLocal: boolean } | null {
  const script = settlementScriptOf(witness);
  if (!script) return null;
  const remote = script.subarray(1, 1 + 20);
  const local = script.subarray(1 + SLOT, 1 + SLOT + 20);
  const mineIsLocal = equal(local, myHash);
  if (!mineIsLocal && !equal(remote, myHash)) return null;
  const successor = new Uint8Array(1 + 2 * SLOT);
  if (mineIsLocal) successor.set(script.subarray(1 + SLOT, 1 + 2 * SLOT), 1 + SLOT);
  else successor.set(script.subarray(1, 1 + SLOT), 1);
  return equal(blake2bCkb(successor).subarray(0, 20), cellArgs.subarray(36, 56)) ? { successor, mineIsLocal } : null;
}

export async function claimChannel(opts: {
  network: "testnet" | "mainnet";
  rpcUrl: string;
  fiberKey: Uint8Array;
  backup: StoredBackup;
  closeTxHash: string;
  /** The wallet's own lock (its CKB address). */
  toLock: { code_hash: string; hash_type: string; args: string };
}): Promise<ClaimResult> {
  const { ccc } = await import("@ckb-ccc/core");
  const client = opts.network === "mainnet" ? new ccc.ClientPublicMainnet({ url: opts.rpcUrl }) : new ccc.ClientPublicTestnet({ url: opts.rpcUrl });
  const keys = await openChannelKeys(opts.fiberKey, opts.backup.channelId, opts.backup);
  const signer = new ccc.SignerCkbPrivateKey(client, hex(keys.tlcBaseKey));
  const myHash = bytes(ccc.hashCkb(signer.publicKey)).slice(0, 20);

  const close = await client.getTransaction(opts.closeTxHash);
  if (!close || close.status !== "committed") return { status: "waiting_close" };
  const commitment = close.transaction.outputs[0];
  if (!commitment) return { status: "unsupported", reason: "The close transaction has no commitment output." };
  const lockArgs = bytes(commitment.lock.args);
  if (lockArgs.length < 57) return { status: "unsupported", reason: "The close transaction is not a Fiber commitment." };

  // Every settlement keeps the first 36 bytes of the lock args (aggregated key hash, delay, version).
  const prefix = hex(lockArgs.subarray(0, 36));
  for await (const cell of client.findCells({ script: { codeHash: commitment.lock.codeHash, hashType: commitment.lock.hashType, args: prefix }, scriptType: "lock", scriptSearchMode: "prefix", withData: false }, "asc", 10)) {
    const args = bytes(cell.cellOutput.lock.args);
    // 0x00: the commitment cell itself, before anyone settled. The hub settles its side once the delay has passed.
    if (args[56] !== 0x01) return { status: "waiting_settlement" };
    const parent = await client.getTransaction(cell.outPoint.txHash);
    if (!parent) continue;
    for (const w of parent.transaction.witnesses) {
      // After the hub's unlock, its slot is zero and ours is unchanged.
      const match = matchSettlement(bytes(w), myHash, args);
      if (!match) continue;
      const { successor, mineIsLocal } = match;

      const capacity = cell.cellOutput.capacity;
      const tx = ccc.Transaction.from({
        version: 0,
        cellDeps: parent.transaction.cellDeps,
        headerDeps: [],
        inputs: [{ previousOutput: cell.outPoint, since: 0 }],
        outputs: [{ lock: { codeHash: opts.toLock.code_hash, hashType: opts.toLock.hash_type as "type", args: opts.toLock.args }, capacity: capacity - FEE_SHANNONS }],
        outputsData: ["0x"],
        witnesses: [],
      });
      const message = ccc.Transaction.from({ ...tx, cellDeps: [] }).hash();
      const signature = bytes(await signer._signMessage(message));
      const witness = new Uint8Array(16 + 1 + successor.length + 2 + signature.length);
      witness.set(bytes(EMPTY_WITNESS_ARGS), 0);
      witness[16] = 0x01;
      witness.set(successor, 17);
      witness[17 + successor.length] = mineIsLocal ? 0xff : 0xfe;
      witness[18 + successor.length] = 0x00;
      witness.set(signature, 19 + successor.length);
      tx.witnesses = [hex(witness)];
      const txHash = await client.sendTransaction(tx);
      return { status: "claimed", txHash, shannons: capacity - FEE_SHANNONS };
    }
    return { status: "unsupported", reason: "The remaining settlement does not match this wallet's channel key." };
  }
  // No cell under this commitment yet (the close is still settling), or already claimed.
  return { status: "waiting_settlement" };
}
