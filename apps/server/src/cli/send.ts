/**
 * Send testnet CKB from one of Proba's role wallets to any address (stands in for a user's exchange in tests).
 * Usage: tsx src/cli/send.ts <from-role> <address> <ckb>     Testnet only: refuses mainnet.
 */
import { loadOrCreateKey, type KeyRole } from "../ckb/keys.js";
import { cliClient, cliNetwork, signerFor, transfer, waitForTx, CKB } from "../ckb/l1.js";

const [from, to, ckb] = process.argv.slice(2) as [KeyRole, string, string];
if (!from || !to || !ckb) throw new Error("usage: send.ts <from-role> <address> <ckb>");
if (cliNetwork() !== "testnet") throw new Error("send.ts moves testnet CKB only");
if (from === "treasury") throw new Error("use transfer.ts for the treasury: it never spends pool cells");
const client = cliClient();
const tx = await transfer(signerFor(client, loadOrCreateKey(from)), to, BigInt(ckb) * CKB);
await waitForTx(client, tx);
console.log(tx);
process.exit(0);
