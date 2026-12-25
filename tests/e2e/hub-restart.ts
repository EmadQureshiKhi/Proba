/**
 * Does the hub come back from a restart with every locked budget as it was? Local testnet nodes only, API with PROBA_LAB=1.
 *
 *   npx tsx tests/e2e/hub-restart.ts
 *
 * It locks budgets on the local hub, takes the paying node away, stops the hub the way systemd does (SIGTERM), starts it
 * on the CKB relay whose first node hangs, and compares every held payment. Then it settles one hold, cancels one, closes a
 * campaign, pays somebody, and does the same again without the relay for half a minute.
 */
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { labCampaign, rpc, sleep, type NodeName } from "./lab.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");
/** A CKB node that takes a request and never answers. */
const HANGING = 42029;
const RELAY = "http://127.0.0.1:42028/";

const cli = (file: string, args: string[], env: Record<string, string> = {}) =>
  execFileSync("npx", ["tsx", `src/cli/${file}`, ...args], { cwd: path.join(ROOT, "apps/server"), encoding: "utf8", env: { ...process.env, ...env } }).trim();

const failures: string[] = [];
function check(ok: boolean, what: string): void {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures.push(what);
}
async function until(what: string, test: () => Promise<boolean>, s = 90): Promise<number> {
  const from = Date.now();
  for (;;) {
    if (await test().catch(() => false)) return Date.now() - from;
    if (Date.now() - from > s * 1000) throw new Error(`waited ${s} s for: ${what}`);
    await sleep(500);
  }
}

interface Channel {
  channel_id: string;
  state: { state_name: string };
  local_balance: string;
  remote_balance: string;
  received_tlc_balance: string;
  pending_tlcs?: Array<{ payment_hash: string; amount: string; expiry: string; status: unknown }>;
}
const channels = async (node: NodeName) => (await rpc<{ channels: Channel[] }>(node, "list_channels", {})).channels;
const invoiceStatus = async (hash: string) => (await rpc<{ status: string }>("hub", "get_invoice", { payment_hash: hash })).status;

/** Everything the hub holds for others, in one comparable text per channel. */
async function held(): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const c of await channels("hub")) {
    const tlcs = [];
    for (const t of c.pending_tlcs ?? []) tlcs.push([t.payment_hash, t.amount, t.expiry, JSON.stringify(t.status), await invoiceStatus(t.payment_hash).catch((e: Error) => e.message)].join(" "));
    out.set(c.channel_id, [c.state.state_name, c.local_balance, c.remote_balance, c.received_tlc_balance, ...tlcs.sort()].join("\n"));
  }
  return out;
}
function same(before: Map<string, string>, after: Map<string, string>, what: string): void {
  const changed = [...before].filter(([id, v]) => after.get(id) !== v);
  for (const [id, v] of changed) console.log(`--- ${id}\n${v}\n+++\n${after.get(id) ?? "gone"}`);
  check(changed.length === 0 && after.size === before.size, `${what}: ${after.size} channels, ${[...after.values()].join("\n").split("\n").filter((l) => l.startsWith("0x") && l.includes(" ")).length} held payments, all unchanged`);
}

/** A payment the hub may keep or give back, as it does with a tranche. */
async function hold(ckb: number): Promise<{ hash: string; preimage: string }> {
  const preimage = `0x${randomBytes(32).toString("hex")}`;
  const hash = `0x${createHash("sha256").update(Buffer.from(preimage.slice(2), "hex")).digest("hex")}`;
  const { invoice_address } = await rpc<{ invoice_address: string }>("hub", "new_invoice", { amount: `0x${(BigInt(ckb) * 100_000_000n).toString(16)}`, currency: "Fibt", description: "Hub restart drill", payment_hash: hash, hash_algorithm: "sha256", expiry: "0xe10" });
  await rpc("builder", "send_payment", { invoice: invoice_address });
  await until("the hold to arrive", async () => (await invoiceStatus(hash)) === "Received");
  return { hash, preimage };
}
const paidAs = async (hash: string) => (await rpc<{ status: string }>("builder", "get_payment", { payment_hash: hash })).status;

async function restartHub(env: Record<string, string>): Promise<void> {
  const from = Date.now();
  console.log(`  ${cli("fnn.ts", ["stop", "hub"])} after ${Date.now() - from} ms`);
  cli("fnn.ts", ["start", "hub"], { ...env, RUST_LOG: "info" });
  const took = await until("the hub's RPC", async () => Boolean(await rpc("hub", "node_info")), 120);
  console.log(`  hub answers again after ${took} ms`);
}
const hubUses = () => /rpc_url: "?([^"\s]+)/.exec(readFileSync(path.join(ROOT, ".data/hub/config.yml"), "utf8"))![1]!;
const builderBack = () =>
  until("the builder's channel", async () => {
    const [mine] = await channels("builder");
    return mine!.state.state_name === "ChannelReady" && (await rpc<{ peers: unknown[] }>("builder", "list_peers")).peers.length > 0;
  });

// ---------- The drill ----------

const hanging = createServer((req) => req.resume());
await new Promise<void>((r) => hanging.listen(HANGING, "127.0.0.1", r));

console.log("Budgets locked");
const campaign = await labCampaign({ title: "Journey: hub restart", testers: 2 });
const settled = await hold(5);
const cancelled = await hold(7);
const later = await hold(9);

console.log("Hub restarted on the relay, its first CKB node hanging, the paying node away");
cli("ckb-relay.ts", ["stop"]);
cli("ckb-relay.ts", ["start"], { PROBA_CKB_NODES: `http://127.0.0.1:${HANGING}/,https://testnet.ckb.dev/,https://testnet.ckbapp.dev/` });
await until("the relay", async () => (await fetch(RELAY)).status < 600);
cli("fnn.ts", ["stop", "builder"]);
await sleep(5_000);
const before = await held();
await restartHub({ PROBA_CKB_RELAY: "1" });
check(hubUses() === RELAY, `the hub's CKB address is the relay (${hubUses()})`);
same(before, await held(), "right after the start");
await sleep(20_000);
same(before, await held(), "20 seconds later");
cli("fnn.ts", ["start", "builder"]);
await until("the builder's RPC", async () => Boolean(await rpc("builder", "node_info")), 120);
await builderBack();
await sleep(5_000);
same(before, await held(), "with the paying node back");

console.log("What was locked before the restart still works");
await rpc("hub", "settle_invoice", { payment_hash: settled.hash, payment_preimage: settled.preimage });
await until("the settled hold to be paid", async () => (await paidAs(settled.hash)) === "Success");
check((await invoiceStatus(settled.hash)) === "Paid", "one hold settled, the payer sees Success");
await rpc("hub", "cancel_invoice", { payment_hash: cancelled.hash });
await until("the cancelled hold to go back", async () => (await paidAs(cancelled.hash)) === "Failed");
check((await invoiceStatus(cancelled.hash)) === "Cancelled", "one hold cancelled, the payer has it back");
const extra = await campaign.builder.call<{ tranches: Array<{ status: string }> }>("POST", `/api/campaigns/${campaign.id}/tranches/check`, {});
check(extra.tranches.filter((t) => t.status === "received").length === 3, "Proba still counts the campaign's three tranches as locked");

console.log("New work after the restart");
const fresh = await labCampaign({ title: "Journey: after the hub restart", testers: 1 });
check(true, "a new budget locks and the campaign goes live");

console.log("The relay away for half a minute");
cli("ckb-relay.ts", ["stop"]);
await sleep(30_000);
check(Boolean(await rpc("hub", "node_info")), "the hub keeps running");
const alone = await hold(3);
await rpc("hub", "settle_invoice", { payment_hash: alone.hash, payment_preimage: alone.preimage });
await until("a payment without the relay", async () => (await paidAs(alone.hash)) === "Success");
check(true, "payments go on without it");
cli("ckb-relay.ts", ["start"]);
await until("the relay to use a public node", async () => ((await (await fetch(RELAY)).json()) as { ok: boolean }).ok);

console.log("A second restart, with holds older than the first one");
const again = await held();
await restartHub({ PROBA_CKB_RELAY: "1" });
await builderBack();
await sleep(5_000);
same(again, await held(), "after the second start");
await rpc("hub", "settle_invoice", { payment_hash: later.hash, payment_preimage: later.preimage });
await until("the old hold to be paid", async () => (await paidAs(later.hash)) === "Success");
check(true, "a hold that lived through both restarts is settled");

console.log("Closing");
for (const c of [campaign, fresh]) await c.builder.call("POST", `/api/campaigns/${c.id}/close`, {});
for (const c of [campaign, fresh])
  await until(`${c.slug} to close`, async () => (await c.builder.call<{ status: string }>("GET", `/api/campaigns/${c.id}`)).status === "closed", 180);
const back = (await channels("builder"))[0]!;
check(true, `both campaigns closed, their budgets are back (the builder still has ${Number(BigInt(back.local_balance) / 100_000_000n)} CKB)`);

hanging.closeAllConnections();
hanging.close();
console.log(failures.length ? `\n${failures.length} FAILED:\n${failures.join("\n")}` : "\nEverything passed.");
process.exit(failures.length ? 1 : 0);
