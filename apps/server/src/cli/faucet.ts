/**
 * Claim testnet CKB from the public Nervos faucet into a role wallet (treasury by default).
 * The faucet caps each address, so a node that needs funds (the hub) can claim to its own address.
 * Usage: tsx src/cli/faucet.ts [amount] [role]   (amount 10000 | 100000 | 300000)
 */
import { loadOrCreateKey, type KeyRole } from "../ckb/keys.js";
import { addressOf, cliClient } from "../ckb/l1.js";

const amount = process.argv[2] ?? "300000";
const role = (process.argv[3] ?? "treasury") as KeyRole;
const client = cliClient();
const address = await addressOf(client, loadOrCreateKey(role));
const res = await fetch("https://faucet-api.nervos.org/claim_events", {
  method: "POST",
  headers: { "content-type": "application/json", accept: "application/json" },
  body: JSON.stringify({ claim_event: { address_hash: address, amount } }),
});
const text = await res.text();
console.log(`faucet HTTP ${res.status}: ${text.slice(0, 600)}`);

process.exit(0);
