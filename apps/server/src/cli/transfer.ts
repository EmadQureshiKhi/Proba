/**
 * Move testnet CKB from the treasury to another Proba role wallet, optionally split into several equal cells
 * so a node can fund concurrent channels without cell contention. Never spends sponsor-pool cells.
 * Usage: tsx src/cli/transfer.ts <role> <ckb-per-cell> [cells=1]
 */
import { loadOrCreateKey, type KeyRole } from "../ckb/keys.js";
import { addressOf, signerFor, cliClient, waitForTx, CKB } from "../ckb/l1.js";
import { treasuryTransfer } from "../ckb/treasury.js";

const [role, ckbPerCell, cellsArg] = process.argv.slice(2) as [KeyRole, string, string | undefined];
if (!role || !ckbPerCell) throw new Error("usage: transfer <role> <ckb-per-cell> [cells]");
const cells = Number(cellsArg ?? "1");
const client = cliClient();
const address = await addressOf(client, loadOrCreateKey(role));
const signer = signerFor(client, loadOrCreateKey("treasury"));
const txHash = await treasuryTransfer(signer, Array.from({ length: cells }, () => ({ address, shannons: BigInt(ckbPerCell) * CKB })));
console.log(`sent ${cells} x ${ckbPerCell} CKB to ${role} in ${txHash}; waiting for commit`);
await waitForTx(client, txHash);
console.log("committed");
process.exit(0);
