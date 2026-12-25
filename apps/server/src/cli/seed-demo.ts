/**
 * Seed the standing judge-path campaign: Proba's own demo builder node funds a Validation pack on the
 * labelled demo clock (1 s = 1 h), with the sample merchant as the app under test, so a judge can run the
 * tester journey alone and be paid on testnet within seconds of auto-approval.
 *
 *   pnpm proba:seed-demo [testers=20] [--fresh]   (--fresh closes the live demo campaign first)
 *
 * Idempotent: reuses the demo builder account and an existing live demo campaign.
 */
import { createDb, migrate } from "../db/index.js";
import { loadEnv } from "../config/env.js";
import { FiberRpc, sleep } from "../fiber/rpc.js";
import { PORTS } from "../config/ports.js";
import { createSessionToken } from "../services/auth.js";
import { scriptToAddress } from "@fiber-pay/sdk";

const env = loadEnv();
const db = createDb(env.DATABASE_URL, 2);
await migrate(db);
const API = process.env.PROBA_API_URL ?? `http://127.0.0.1:${PORTS.api}`;
const args = process.argv.slice(2);
const testers = Number(args.find((a) => /^\d+$/.test(a)) ?? (env.PROBA_NETWORK === "mainnet" ? "3" : "20"));
// --fresh: close the live demo campaign first (its unused budget returns to the demo builder), then open a new one.
const fresh = args.includes("--fresh");
const builderRpc = new FiberRpc(`http://127.0.0.1:${PORTS.builderRpc}`);
const merchantInfo = await new FiberRpc(`http://127.0.0.1:${PORTS.merchantRpc}`).call<{ pubkey: string }>("node_info");
const builderInfo = await builderRpc.call<{ pubkey: string; default_funding_lock_script: never }>("node_info");

// 1. The demo builder account owns the server-side builder node (Proba's own, labelled as such in the UI).
let account = await db.selectFrom("account").selectAll().where("display_name", "=", "Proba demo builder").where("role", "=", "builder").executeTakeFirst();
if (!account) account = await db.insertInto("account").values({ role: "builder", display_name: "Proba demo builder" }).returningAll().executeTakeFirstOrThrow();
const pubkey = builderInfo.pubkey.replace(/^0x/, "").toLowerCase();
const node = await db.selectFrom("fiber_node").selectAll().where("account_id", "=", account.id).where("retired_at", "is", null).executeTakeFirst();
if (!node) {
  await db.insertInto("fiber_node").values({ account_id: account.id, pubkey, ckb_address: scriptToAddress(builderInfo.default_funding_lock_script, env.PROBA_NETWORK), custodial: true }).execute();
}
const cookie = `proba_sid=${await createSessionToken(db, account.id)}`;

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${API}${path}`, { method, headers: { cookie, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text.slice(0, 400)}`);
  return JSON.parse(text) as T;
}

// 2. Reuse a live demo campaign or create one. Half-funded leftovers (a failed earlier run) are closed, which
//    cancels their holds and returns the funds to the demo builder.
for (const stale of await db.selectFrom("campaign").select(["id", "slug"]).where("builder_id", "=", account.id).where("demo", "=", true).where("deleted_at", "is", null).where("status", "in", ["draft", "funding"]).execute()) {
  const tranches = await db.selectFrom("tranche").select("status").where("campaign_id", "=", stale.id).execute();
  if (tranches.length > 0 && tranches.every((t) => t.status === "received")) {
    // Fully funded by an earlier run (the demo funder finished the job): publish it rather than start over.
    await call("POST", `/api/campaigns/${stale.id}/publish`, { policyAttested: true });
    console.log(`demo campaign live: ${env.PUBLIC_ORIGIN}/c/${stale.slug}`);
    process.exit(0);
  }
  await call("POST", `/api/campaigns/${stale.id}/close`).catch((err: unknown) => console.log(`could not close ${stale.id}: ${(err as Error).message}`));
}
if (fresh) {
  const live = await db.selectFrom("campaign").select(["id", "slug"]).where("builder_id", "=", account.id).where("demo", "=", true).where("status", "=", "live").executeTakeFirst();
  if (live) {
    await call("POST", `/api/campaigns/${live.id}/close`);
    console.log(`closing demo campaign /c/${live.slug}`);
    for (let i = 0; ; i++) {
      const c = await db.selectFrom("campaign").select("status").where("id", "=", live.id).executeTakeFirstOrThrow();
      const refunding = await db.selectFrom("payout").select("id").where("campaign_id", "=", live.id).where("kind", "=", "refund").where("status", "<>", "paid").executeTakeFirst();
      if (c.status === "closed" && !refunding) break;
      if (i > 450) throw new Error(`demo campaign ${live.slug} did not finish closing in 15 minutes`);
      await sleep(2000);
    }
    console.log(`closed /c/${live.slug}: used budget settled, the rest refunded to the demo builder`);
  }
}

// Closing cancels the stale holds; wait until the builder's channel has them back before funding a new campaign.
// The practice campaigns (services/standing.ts) keep theirs.
const kept = await db.selectFrom("tranche as t").innerJoin("campaign as c", "c.id", "t.campaign_id").select((eb) => eb.fn.sum<string>("t.amount_shannons").as("n")).where("c.builder_id", "=", account.id).where("c.standing_key", "is not", null).where("t.status", "in", ["received", "settling"]).executeTakeFirst();
for (let i = 0; i < 120; i++) {
  const r = await builderRpc.call<{ channels: Array<{ offered_tlc_balance: string }> }>("list_channels", [{}]);
  if (r.channels.reduce((n, c) => n + BigInt(c.offered_tlc_balance), 0n) <= BigInt(kept?.n ?? 0)) break;
  if (i === 0) console.log("waiting for cancelled holds to return to the demo builder");
  await sleep(2000);
}
const existing = await db.selectFrom("campaign").selectAll().where("builder_id", "=", account.id).where("demo", "=", true).where("status", "=", "live").executeTakeFirst();
if (existing) {
  console.log(`demo campaign already live: /c/${existing.slug}`);
  process.exit(0);
}
// Mainnet: real CKB, so the first step pays just enough to cover the tester's 262 CKB wallet deposit by itself (the
// deposit is paid from those earnings and the channel opens), priced at today's rate, which the campaign then freezes.
const { ckbUsdRate } = await call<{ ckbUsdRate: number }>("GET", "/api/hub");
const DEPOSIT_COVER_CKB = 270;
const firstRunUsd = env.PROBA_NETWORK === "mainnet" ? Math.ceil(DEPOSIT_COVER_CKB * ckbUsdRate * 100) / 100 : 0.1;
const paymentUsd = env.PROBA_NETWORK === "mainnet" ? 0.05 : 0.1;
console.log(`steps: first run $${firstRunUsd}, payment $${paymentUsd} at $${ckbUsdRate} per CKB`);
const created = await call<{ id: string; slug: string }>("POST", "/api/campaigns", {
  template: "validation_pack",
  title: "Proba sample shop: first run and checkout",
  appUrl: `${env.PUBLIC_ORIGIN}/sample-shop.html`,
  appNodePubkey: merchantInfo.pubkey,
  testers,
  demoClock: true,
  steps: [
    { kind: "first_run", title: "First run", instructions: "Start the recording on your session code, open the sample shop, and add any item to the cart. Keep the URL bar visible.", priceUsd: firstRunUsd, maxPerTester: 1 },
    { kind: "make_payment", title: "Make a payment", instructions: "Pay the sample shop's 10 CKB test invoice from your Proba wallet. The payment proof verifies this step by itself.", priceUsd: paymentUsd, maxPerTester: 1 },
    // Mainnet: real CKB in one demo channel, so the demo keeps to the two steps that show the whole path.
    ...(env.PROBA_NETWORK === "mainnet"
      ? []
      : [{ kind: "bug_report", title: "Report a bug", instructions: "Find something broken or confusing in the sample shop and report it with steps and a short recording.", priceUsd: 0.2, maxPerTester: 2 }]),
  ],
});
console.log(`created demo campaign ${created.id} (/c/${created.slug})`);

// 3. Fund it: the builder node pays each tranche hold invoice with the pinned TLC limit; the money stays locked.
// Every tranche hold goes over the builder's one channel, so the whole budget must fit in what it can spend.
const row = await db.selectFrom("campaign").select("tranche_shannons").where("id", "=", created.id).executeTakeFirstOrThrow();
const budget = { total: (BigInt(row.tranche_shannons) * 3n).toString() };
const channels = await builderRpc.call<{ channels: Array<{ state: { state_name: string }; local_balance: string; offered_tlc_balance: string }> }>("list_channels", [{}]);
// Each side of a channel keeps a 100 CKB reserve it can never spend.
const RESERVE = 100n * 100_000_000n;
const free = (c: { local_balance: string; offered_tlc_balance: string }) => BigInt(c.local_balance) - BigInt(c.offered_tlc_balance) - RESERVE;
const spendable = channels.channels.filter((c) => c.state.state_name === "ChannelReady").reduce((m, c) => (free(c) > m ? free(c) : m), 0n);
if (budget?.total && BigInt(budget.total) > spendable) {
  await call("POST", `/api/campaigns/${created.id}/close`);
  console.error(`the demo budget (${BigInt(budget.total) / 100_000_000n} CKB) does not fit in the demo builder's channel (${spendable / 100_000_000n} CKB spendable): lower the testers or prices, or open a bigger channel. Campaign closed.`);
  process.exit(1);
}
const { tranches } = await call<{ tranches: Array<{ id: string; idx: number; sendParams: { invoice: string; tlc_expiry_limit: string } | null }> }>("POST", `/api/campaigns/${created.id}/tranches`, { count: 3 });
for (const t of tranches) {
  if (!t.sendParams) continue;
  await builderRpc.call("send_payment", [{ invoice: t.sendParams.invoice, tlc_expiry_limit: t.sendParams.tlc_expiry_limit }]);
  console.log(`tranche ${t.idx}: hold payment sent`);
}
for (let i = 0; i < 60; i++) {
  const r = await call<{ tranches: Array<{ status: string }> }>("POST", `/api/campaigns/${created.id}/tranches/check`);
  if (r.tranches.every((t) => t.status === "received")) break;
  await sleep(1000);
}

// 4. Publish with the policy attestation.
await call("POST", `/api/campaigns/${created.id}/publish`, { policyAttested: true });
console.log(`demo campaign live: ${env.PUBLIC_ORIGIN}/c/${created.slug}`);
await db.destroy();
process.exit(0);
