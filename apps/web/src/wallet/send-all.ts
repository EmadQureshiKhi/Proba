/**
 * Send everything at the wallet's own CKB address to another address. The Fiber node only ever takes CKB from there for
 * its channels, so what comes back from a closed channel, or a deposit that was never used, needs a way out of its own.
 */
import { bytesToHex } from "./hex";

interface LockScript {
  code_hash: string;
  hash_type: string;
  args: string;
}

const FEE_RATE = 1500n; // shannons per 1,000 bytes; the network's minimum is 1,000
/** More cells than this in one go make a transaction the network may refuse; the rest goes with the next cash-out. */
const MAX_CELLS = 200;

/** Null: there is not enough there for a cell at that address. */
export async function sendAll(opts: { network: "testnet" | "mainnet"; rpcUrl: string; ckbKey: Uint8Array; from: LockScript; to: LockScript }): Promise<{ txHash: string; shannons: bigint } | null> {
  const { ccc } = await import("@ckb-ccc/core");
  const client = opts.network === "mainnet" ? new ccc.ClientPublicMainnet({ url: opts.rpcUrl }) : new ccc.ClientPublicTestnet({ url: opts.rpcUrl });
  const signer = new ccc.SignerCkbPrivateKey(client, bytesToHex(opts.ckbKey));
  const lock = (s: LockScript) => ccc.Script.from({ codeHash: s.code_hash, hashType: s.hash_type as "type", args: s.args });
  const from = lock(opts.from);
  if (!(await signer.getRecommendedAddressObj()).script.eq(from)) throw new Error("This wallet's key does not match its address.");

  const tx = ccc.Transaction.from({ outputs: [{ lock: lock(opts.to), capacity: 0n }], outputsData: ["0x"] });
  let total = 0n;
  for await (const cell of client.findCellsOnChain({ script: from, scriptType: "lock", scriptSearchMode: "exact", withData: true, filter: { outputDataLenRange: [0, 1] } }, "asc", 100)) {
    // Plain CKB only: a cell with a type script is some other asset.
    if (cell.cellOutput.type) continue;
    tx.addInput(cell);
    total += cell.cellOutput.capacity;
    if (tx.inputs.length >= MAX_CELLS) break;
  }
  if (total === 0n) return null;
  const output = tx.outputs[0]!;
  output.capacity = total;
  const ready = await signer.prepareTransaction(tx);
  const amount = total - ready.estimateFee(FEE_RATE);
  if (amount < ccc.fixedPointFrom(output.occupiedSize)) return null;
  ready.outputs[0]!.capacity = amount;
  return { txHash: await signer.sendTransaction(ready), shannons: amount };
}
