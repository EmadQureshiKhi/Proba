/** On-chain balance of any address, in shannons: tsx src/cli/balance.ts <address> */
import { ccc } from "@ckb-ccc/core";
import { cliClient } from "../ckb/l1.js";

const client = cliClient();
const address = await ccc.Address.fromString(process.argv[2]!, client);
console.log((await client.getBalance([address.script])).toString());
process.exit(0);
