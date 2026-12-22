/**
 * The hub's own CKB, kept in several cells. Funding a channel uses up a whole cell until its transaction is in a
 * block, change included, so a hub with one large cell can open one channel per block however much it holds, and
 * turns everybody else down ("capacity not enough"). Refills and closed channels keep merging the cells.
 */
import { ccc } from "@ckb-ccc/core";

/**
 * How many cells of `perChannel` to cut from the largest one, so that `want` channels can open in the same block.
 * 0 while at least half of them are there: the work is not worth a transaction for every channel that opens.
 */
export function cellsToCut(capacities: bigint[], perChannel: bigint, want: number): number {
  const enough = capacities.filter((c) => c >= perChannel).length;
  if (enough * 2 >= want) return 0;
  const largest = capacities.reduce((a, c) => (c > a ? c : a), 0n);
  // What is left of it stays one that can fund a channel too, with room for the fee.
  const possible = Number((largest - 1n) / perChannel) - 1;
  return Math.max(0, Math.min(want - enough, possible));
}

/** Cut the hub's largest cell when too few can fund a channel; the transaction's hash, or null when nothing was needed. */
export async function splitHubCells(signer: ccc.SignerCkbPrivateKey, perChannel: bigint, want: number): Promise<`0x${string}` | null> {
  const lock = (await signer.getRecommendedAddressObj()).script;
  const cells: ccc.Cell[] = [];
  // Straight from the chain: the client would list the cells of its own last cut first, also after the hub's node spent them.
  for await (const cell of signer.client.findCellsOnChain({ script: lock, scriptType: "lock", scriptSearchMode: "exact", withData: true }))
    if (!cell.cellOutput.type && cell.outputData === "0x") cells.push(cell);
  const n = cellsToCut(cells.map((c) => c.cellOutput.capacity), perChannel, want);
  if (n === 0) return null;
  const largest = cells.reduce((a, c) => (c.cellOutput.capacity > a.cellOutput.capacity ? c : a));
  const tx = ccc.Transaction.from({
    inputs: [{ previousOutput: largest.outPoint }],
    outputs: Array.from({ length: n }, () => ({ lock, capacity: perChannel })),
    outputsData: Array.from({ length: n }, () => "0x"),
  });
  await tx.addCellDepsOfKnownScripts(signer.client, ccc.KnownScript.Secp256k1Blake160);
  await tx.completeFeeBy(signer, 1000n);
  return (await signer.sendTransaction(tx)) as `0x${string}`;
}
