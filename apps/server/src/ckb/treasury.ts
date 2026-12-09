/**
 * Transfers out of the treasury that never spend sponsor-pool cells (exact 600.001 or 5,000.001 CKB),
 * so pool sizes only ever change through sponsorships and explicit pool fills.
 */
import { ccc } from "@ckb-ccc/core";
import { POOL_CELL_CAPACITIES } from "./sponsor-pool.js";
import { CKB } from "./l1.js";

const POOL_CAPACITIES = POOL_CELL_CAPACITIES;

export async function treasuryTransfer(
  signer: ccc.SignerCkbPrivateKey,
  outputs: Array<{ address: string; shannons: bigint }>,
): Promise<`0x${string}`> {
  const client = signer.client;
  const tx = ccc.Transaction.from({ outputs: [], outputsData: [] });
  for (const o of outputs) {
    const { script } = await ccc.Address.fromString(o.address, client);
    tx.addOutput({ lock: script, capacity: o.shannons }, "0x");
  }
  const need = outputs.reduce((s, o) => s + o.shannons, 0n) + 62n * CKB;
  const lock = (await signer.getRecommendedAddressObj()).script;
  let gathered = 0n;
  for await (const cell of client.findCellsByLock(lock, null, true)) {
    if (POOL_CAPACITIES.has(cell.cellOutput.capacity) || cell.cellOutput.type || cell.outputData !== "0x") continue;
    tx.inputs.push(ccc.CellInput.from({ previousOutput: cell.outPoint }));
    gathered += cell.cellOutput.capacity;
    if (gathered >= need) break;
  }
  if (gathered < need) throw new Error(`treasury has ${gathered / CKB} CKB outside the sponsor pools; needs ${need / CKB}`);
  await tx.addCellDepsOfKnownScripts(client, ccc.KnownScript.Secp256k1Blake160);
  await tx.completeFeeBy(signer, 1000n);
  return (await signer.sendTransaction(tx)) as `0x${string}`;
}
