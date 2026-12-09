/**
 * Fill a deposit pool: tsx src/cli/sponsor-pool.ts <cells> [tester|builder]
 * Tester cells follow the rules in force (PROBA_POLICY, else PROBA_NETWORK): 600 CKB testnet, 262 CKB mainnet.
 */
import { loadOrCreateKey } from "../ckb/keys.js";
import { signerFor, cliClient, cliNetwork, waitForTx } from "../ckb/l1.js";
import { BUILDER_SPONSOR_SHANNONS, fillPool, SponsorPool, testerDepositShannons } from "../ckb/sponsor-pool.js";

const count = Number(process.argv[2] ?? "100");
const rules = process.env.PROBA_POLICY === "mainnet" ? "mainnet" : cliNetwork();
if (process.argv[3] === "builder" && rules === "mainnet") throw new Error("mainnet rules have no builder top-ups: builders deposit their own CKB");
const amount = process.argv[3] === "builder" ? BUILDER_SPONSOR_SHANNONS : testerDepositShannons(rules);
const signer = signerFor(cliClient(), loadOrCreateKey("treasury"));
const txHash = await fillPool(signer, count, amount);
console.log(`pool fill tx ${txHash}; waiting for commit`);
await waitForTx(signer.client, txHash);
console.log(`pool cells available: ${await new SponsorPool(signer, amount).available()}`);
process.exit(0);
