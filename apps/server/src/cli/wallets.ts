/**
 * Show (and create on first run) the testnet wallets Proba operates.
 * Prints addresses and balances only; secret keys are never printed.
 */
import { loadOrCreateKey, type KeyRole } from "../ckb/keys.js";
import { addressOf, balanceShannons, cliClient, CKB } from "../ckb/l1.js";

const roles: KeyRole[] = ["treasury", "hub", "merchant", "builder"];
const client = cliClient();
for (const role of roles) {
  const key = loadOrCreateKey(role);
  const address = await addressOf(client, key);
  const balance = await balanceShannons(client, address);
  console.log(`${role.padEnd(9)} ${address}  ${(Number(balance) / Number(CKB)).toFixed(2)} CKB`);
}

process.exit(0);
