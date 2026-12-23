/**
 * Collect the balance of a channel that one side closed alone.
 *
 * Fiber then holds the channel's money in a commitment cell for its delay (one CKB epoch, about four hours), so that
 * neither side can publish an old state. The hub's watchtower takes its own side after that, and the payments that were
 * still under way once they are decided. What is left belongs to this wallet: a cell under Fiber's commitment lock whose
 * settlement script names the wallet's channel key (the channel's untweaked tlc_base_key). This module finds that cell,
 * checks that it is ours, and spends it to the wallet's own address (see settlement.ts for the witness). The signature is
 * a 65-byte recoverable secp256k1 signature over blake2b_ckb(raw transaction with its cell deps emptied).
 *
 * The browser node does not do this by itself: fiber-js comes without fnn's watchtower.
 */
import { claimWith, claimWitness, isSettled, leftBy } from "./settlement";

const FEE_SHANNONS = 100_000n; // 0.001 CKB, far above the minimum fee rate for a one-input, one-output transaction
/** The part of the lock args every cell of this closed channel shares: aggregated key hash, delay, version. */
const SHARED_ARGS = 36;

export type ClaimResult =
  /** The closing transaction has not confirmed yet. */
  | { status: "waiting_close" }
  /** Fiber's delay, or a payment that was under way, is not over. */
  | { status: "waiting_delay" }
  /** The claim is sent and waits for a block. */
  | { status: "claiming"; txHash: string }
  | { status: "claimed"; txHash: string; shannons: bigint }
  | { status: "unsupported"; reason: string };

type Ccc = typeof import("@ckb-ccc/core").ccc;
type Client = InstanceType<Ccc["ClientPublicTestnet"]>;
export type ClaimClient = Pick<Client, "getTransaction" | "findCellsOnChain" | "findTransactions" | "sendTransaction">;

function hex(bytes: Uint8Array): `0x${string}` {
  return `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

function bytes(h: string): Uint8Array {
  const s = h.replace(/^0x/, "");
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export async function claimChannel(opts: {
  network: "testnet" | "mainnet";
  rpcUrl: string;
  /** The channel's tlc_base_key: from its encrypted backup, or from this browser's own store. */
  tlcBaseKey: Uint8Array;
  closeTxHash: string;
  /** The wallet's own lock (its CKB address). */
  toLock: { code_hash: string; hash_type: string; args: string };
  /** Tests bring their own chain. */
  client?: ClaimClient;
}): Promise<ClaimResult> {
  const { ccc } = await import("@ckb-ccc/core");
  // A new one each time: a client that lives on would list cells it remembers from its own transactions.
  const real = opts.network === "mainnet" ? new ccc.ClientPublicMainnet({ url: opts.rpcUrl }) : new ccc.ClientPublicTestnet({ url: opts.rpcUrl });
  const client: ClaimClient = opts.client ?? real;
  const signer = new ccc.SignerCkbPrivateKey(real, hex(opts.tlcBaseKey));
  const myHash = bytes(ccc.hashCkb(signer.publicKey)).slice(0, 20);
  const mine = ccc.Script.from({ codeHash: opts.toLock.code_hash, hashType: opts.toLock.hash_type as "type", args: opts.toLock.args });

  const close = await client.getTransaction(opts.closeTxHash);
  if (!close || close.status !== "committed") return { status: "waiting_close" };
  const commitment = close.transaction.outputs[0]?.lock;
  const args = commitment ? bytes(commitment.args) : null;
  if (!commitment || !args || args.length < 57) return { status: "unsupported", reason: "its closing transaction is not Fiber's" };
  const lock = { codeHash: commitment.codeHash, hashType: commitment.hashType, args: hex(args.subarray(0, SHARED_ARGS)) };

  // Anybody can make a cell under this lock, so one that is not ours to take says nothing about the next.
  let left: ClaimResult | null = null;
  const waiting: ClaimResult = { status: "waiting_delay" };
  for await (const cell of client.findCellsOnChain({ script: lock, scriptType: "lock", scriptSearchMode: "prefix", withData: false }, "asc", 10)) {
    const cellArgs = bytes(cell.cellOutput.lock.args);
    const parent = isSettled(cellArgs) ? await client.getTransaction(cell.outPoint.txHash) : null;
    if (!parent) {
      left = waiting;
      continue;
    }
    const script = parent.transaction.witnesses.map((w) => leftBy(bytes(w), cellArgs)).find((s) => s !== null);
    const way = script ? claimWith(script, myHash) : null;
    if (!script || !way) {
      left ??= { status: "unsupported", reason: "what is left on chain does not name this wallet's channel key" };
      continue;
    }
    if (way === "wait") {
      left = waiting;
      continue;
    }

    const tx = ccc.Transaction.from({
      version: 0,
      cellDeps: parent.transaction.cellDeps,
      headerDeps: [],
      inputs: [{ previousOutput: cell.outPoint, since: 0 }],
      // Nobody else has a part in this cell any more, so the lock asks nothing of the output.
      outputs: [{ lock: mine, capacity: cell.cellOutput.capacity - FEE_SHANNONS }],
      outputsData: ["0x"],
      witnesses: [],
    });
    const txHash = tx.hash();
    // The same cell always gives the same transaction, so an earlier visit's claim is found again instead of repeated.
    const sent = (await client.getTransaction(txHash).catch(() => undefined))?.status;
    if (sent === "committed") return { status: "claimed", txHash, shannons: tx.outputs[0]!.capacity };
    if (sent === "sent" || sent === "pending" || sent === "proposed") return { status: "claiming", txHash };
    const signature = bytes(await signer._signMessage(ccc.Transaction.from({ ...tx, cellDeps: [] }).hash()));
    tx.witnesses = [hex(claimWitness(script, way.unlock, signature))];
    await client.sendTransaction(tx);
    return { status: "claiming", txHash };
  }

  // Nothing to take: collected before, not yet settled, or the chain's index is a block behind the close.
  for await (const t of client.findTransactions({ script: lock, scriptType: "lock", scriptSearchMode: "prefix", groupByTransaction: true }, "desc", 10)) {
    if (t.cells.some((c) => !c.isInput)) continue;
    const last = await client.getTransaction(t.txHash);
    const back = last?.transaction.outputs[0];
    if (back?.lock.eq(mine)) return { status: "claimed", txHash: t.txHash, shannons: back.capacity };
    left ??= { status: "unsupported", reason: "it was collected to another address" };
  }
  return left ?? waiting;
}
