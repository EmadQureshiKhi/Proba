/**
 * Fiber's commitment lock (fiber-scripts), as far as a wallet needs it to get its side of a closed channel back.
 *
 * After a one-sided close, one cell holds everything under this lock. Its args commit to a settlement script: who gets
 * what, and which payments were still under way. Each spend names that script in its witness, unlocks parts of it, and
 * leaves the rest in a new cell whose args commit to what is left:
 *
 *   witness = empty WitnessArgs (16 bytes) || unlock count || settlement script || unlocks
 *   settlement script = payment count || payments || remote key hash (20) and amount (16) || local key hash and amount
 *   payment = type (1) || amount (16) || payment hash (20 or 32) || two key hashes (20 each) || expiry (8)
 *   unlock = what (1) || has preimage (1) || signature (65) || preimage (32, if any)
 *
 * "What" is a payment's place in the script, 0xff for the local side, 0xfe for the remote one. Once one side has taken
 * its part, a single unlock gives the other side all that is left.
 */
import { blake2bCkb } from "./channel-backup";

const EMPTY_WITNESS_ARGS = [16, 0, 0, 0, 16, 0, 0, 0, 16, 0, 0, 0, 16, 0, 0, 0] as const;
const SLOT = 36;
const LOCAL = 0xff;
const REMOTE = 0xfe;
/** Where the settlement script's hash sits in the lock args, and the byte that says the cell was settled at least once. */
const ARGS_SCRIPT = 36;
const ARGS_SETTLED = 56;

const equal = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

function join(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** What a spend with this witness leaves behind, if it is the one that left a cell with these lock args; null otherwise. */
export function leftBy(witness: Uint8Array, cellArgs: Uint8Array): Uint8Array | null {
  if (witness.length < 18 || !equal(witness.subarray(0, 16), Uint8Array.from(EMPTY_WITNESS_ARGS))) return null;
  const unlocks = witness[16]!;
  const payments = witness[17]!;
  // The length of payment hashes is not written anywhere: the one that fits the cell's own hash is right.
  for (const hashLen of [32, 20]) {
    const size = 65 + hashLen;
    const end = 18 + payments * size + 2 * SLOT;
    if (witness.length < end) continue;
    const pending: Array<Uint8Array | null> = Array.from({ length: payments }, (_, i) => witness.slice(18 + i * size, 18 + (i + 1) * size));
    const remote = witness.slice(end - 2 * SLOT, end - SLOT);
    const local = witness.slice(end - SLOT, end);
    let at = end;
    for (let i = 0; i < unlocks && at + 2 <= witness.length; i++) {
      const what = witness[at]!;
      if (what === LOCAL) local.fill(0);
      else if (what === REMOTE) remote.fill(0);
      else if (what < payments) pending[what] = null;
      at += 2 + 65 + (witness[at + 1] === 1 ? 32 : 0);
    }
    if (at !== witness.length) continue;
    const left = pending.filter((p) => p !== null);
    const script = join([Uint8Array.of(left.length), ...left, remote, local]);
    if (equal(blake2bCkb(script).subarray(0, 20), cellArgs.subarray(ARGS_SCRIPT, ARGS_SCRIPT + 20))) return script;
  }
  return null;
}

/** Whether anybody has settled anything yet: before that, only the hub and time can move the cell. */
export const isSettled = (cellArgs: Uint8Array): boolean => cellArgs.length > ARGS_SETTLED && cellArgs[ARGS_SETTLED] === 1;

/**
 * What a settlement script means for the wallet whose channel key has this hash. "wait": the other side has not taken
 * its part yet. Null: not this wallet's channel. Otherwise the unlock that takes all that is left.
 */
export function claimWith(script: Uint8Array, myHash: Uint8Array): "wait" | { unlock: number } | null {
  const remote = script.subarray(script.length - 2 * SLOT, script.length - SLOT);
  const local = script.subarray(script.length - SLOT);
  const [mine, other, unlock] = equal(local.subarray(0, 20), myHash) ? [local, remote, LOCAL] : [remote, local, REMOTE];
  if (!equal(mine.subarray(0, 20), myHash)) return null;
  return other.every((b) => b === 0) ? { unlock } : "wait";
}

/** The witness that takes all that is left. */
export function claimWitness(script: Uint8Array, unlock: number, signature: Uint8Array): Uint8Array {
  return join([Uint8Array.from(EMPTY_WITNESS_ARGS), Uint8Array.of(1), script, Uint8Array.of(unlock, 0), signature]);
}
