import { nodeIdToPeerId } from "@fiber-pay/sdk";
import { loadEnv } from "./config/env.js";
import { createDb, migrate } from "./db/index.js";
import { FiberRpc } from "./fiber/rpc.js";
import { RpcHub } from "./fiber/hub.js";
import { EventBus } from "./services/events.js";
import { PayoutService } from "./services/payouts.js";
import { BUILDER_SPONSOR_SHANNONS, SponsorPool, testerDepositShannons } from "./ckb/sponsor-pool.js";
import { existsSync } from "node:fs";
import { CKB, addressOf, balanceShannons, ckbClient, signerFor } from "./ckb/l1.js";
import { closeTerms } from "./ckb/settlement.js";
import { keyPath, loadOrCreateKey, readKey } from "./ckb/keys.js";
import { HubFunds } from "./services/hub-funds.js";
import { HubCoins, dropStaleOpenings } from "./services/hub-openings.js";
import { splitHubCells } from "./ckb/hub-cells.js";
import { settleSponsorships } from "./services/nodes.js";
import { ClosedChannels } from "./services/closed-channels.js";
import { retryChannelCloses } from "./services/recovery.js";
import { buildApp } from "./http/app.js";
import { JobRunner } from "./workers/runner.js";
import { TrancheService } from "./services/tranches.js";
import { finishAllConfirmed } from "./services/app-confirm.js";
import { SecretBox } from "./services/secrets.js";
import { fundingRoutes } from "./http/routes/funding.js";
import { SampleMerchant } from "./services/merchant.js";
import { reconcile } from "./services/reconcile.js";
import { CustodyService, RpcCustodyNode } from "./services/custody.js";
import { custodyRoutes } from "./http/routes/custody.js";
import { DemoFunder } from "./services/demo-funder.js";
import { setSampleMerchantPubkey } from "./services/sample-merchant.js";
import { appRoutes } from "./http/routes/app.js";
import { campaignRoutes } from "./http/routes/campaigns.js";
import { testerRoutes } from "./http/routes/tester.js";
import { evidenceRoutes } from "./http/routes/evidence.js";
import { reportRoutes } from "./http/routes/reports.js";
import { statsRoutes } from "./http/routes/stats.js";
import { marketRoutes } from "./http/routes/market.js";
import { mcpRoutes } from "./http/routes/mcp.js";
import { opsRoutes } from "./http/routes/ops.js";
import { reviewTimeoutsJob } from "./workers/review-timeouts.js";
import { claimExpiryJob } from "./workers/claim-expiry.js";
import { campaignCloserJob } from "./workers/campaign-closer.js";
import { evidenceRetentionJob } from "./workers/evidence-retention.js";
import { mediaCopiesJob } from "./workers/media-copies.js";
import { Ffmpeg } from "./services/media.js";
import { storageJob } from "./services/storage.js";
import { StandingCampaigns } from "./services/standing.js";
import { Watch, watchJob, watched } from "./services/watch.js";
import { relayUrl } from "./ckb/relay.js";
import { WebPushSender, loadVapidKeys } from "./services/push.js";
import { remindersJob } from "./services/reminders.js";
import { campaignEndsJob } from "./services/running.js";
import { pushRoutes } from "./http/routes/push.js";
import { scriptToAddress } from "@fiber-pay/sdk";
import { PORTS } from "./config/ports.js";
import type { Ctx } from "./context.js";

const env = loadEnv();
const db = createDb(env.DATABASE_URL);
const applied = await migrate(db);
const rpc = new FiberRpc(env.HUB_RPC_URL);
const hub = new RpcHub(rpc, env.PROBA_NETWORK);
const info = await hub.nodeInfo();
const peerId = await nodeIdToPeerId(info.pubkey);
const ckb = ckbClient(env.PROBA_NETWORK, env.CKB_RPC_URL);
// The hub's own on-chain wallet funds its side of new channels; watch it where the hub's key lives on this host.
const hubAddress = existsSync(keyPath("hub")) ? await addressOf(ckb, readKey("hub")) : null;
const hubFunds = hubAddress ? new HubFunds(() => balanceShannons(ckb, hubAddress), (BigInt(env.PROBA_HUB_AUTO_ACCEPT_CKB) + 100n) * CKB) : null;
const hubCoins = hubFunds && env.PROBA_HUB_CELLS > 0 ? new HubCoins(db, hub, () => splitHubCells(signerFor(ckb, readKey("hub")), hubFunds.perChannel, env.PROBA_HUB_CELLS)) : null;
// Not waited for: a public CKB node that hangs must not keep Proba from starting. The job below reads it every minute.
void hubFunds?.refresh().catch(() => undefined);
// The labelled sample merchant (our own fnn) is optional: without it, make_payment steps need a partner node.
const merchantRpc = new FiberRpc(process.env.MERCHANT_RPC_URL ?? `http://127.0.0.1:${PORTS.merchantRpc}`);
const merchantPubkey = await merchantRpc
  .call<{ pubkey: string }>("node_info")
  .then((r) => r.pubkey.replace(/^0x/, "").toLowerCase())
  .catch(() => null);
setSampleMerchantPubkey(merchantPubkey);
const bus = new EventBus();
// Custodial fallback wallets are optional: they need Proba's custody node. Never on mainnet, where Proba would
// hold people's money.
const custodyRpc = new FiberRpc(process.env.CUSTODY_RPC_URL ?? `http://127.0.0.1:${PORTS.custodyRpc}`);
const custodyInfo =
  env.PROBA_NETWORK === "mainnet"
    ? null
    : await custodyRpc
        .call<{ pubkey: string; default_funding_lock_script: { code_hash: string; hash_type: string; args: string } }>("node_info")
        .catch(() => null);
const custody = custodyInfo
  ? new CustodyService(db, hub, new RpcCustodyNode(custodyRpc, custodyInfo.pubkey.replace(/^0x/, "").toLowerCase(), scriptToAddress(custodyInfo.default_funding_lock_script as never, "testnet"), env.PROBA_NETWORK))
  : null;
// Proba's own demo builder node (optional) keeps the judge-path demo campaigns funded.
const builderRpc = new FiberRpc(process.env.BUILDER_RPC_URL ?? `http://127.0.0.1:${PORTS.builderRpc}`);
const builderPubkey = await builderRpc
  .call<{ pubkey: string }>("node_info")
  .then((r) => r.pubkey.replace(/^0x/, "").toLowerCase())
  .catch(() => null);
const payouts = new PayoutService(db, hub, bus, { closeTerms: (closeTxHash) => closeTerms(ckb, closeTxHash) });
const demoFunder = builderPubkey ? new DemoFunder(db, builderRpc, builderPubkey, payouts, env.PROBA_NETWORK) : null;
const box = SecretBox.fromEnvOrFile();
const tranches = new TrancheService(db, hub, bus, box, payouts);
payouts.setGuard(tranches);
const ctx: Ctx = {
  env,
  db,
  hub,
  hubIdentity: { pubkey: info.pubkey, peerId, wsAddr: `${env.HUB_PUBLIC_WS}/p2p/${peerId}` },
  bus,
  payouts,
  sponsor: new SponsorPool(signerFor(ckb, loadOrCreateKey("treasury")), testerDepositShannons(env.PROBA_POLICY)),
  // Mainnet rules: builders bring their own CKB; no top-ups.
  builderSponsor: env.PROBA_POLICY === "mainnet" ? null : new SponsorPool(signerFor(ckb, loadOrCreateKey("treasury")), BUILDER_SPONSOR_SHANNONS),
  ckb,
  hubFunds,
  rpcStats: () => rpc.stats,
  box,
  funding: tranches,
  media: await Ffmpeg.detect(),
  // Push services want to know who is calling: an https address of this site.
  push: new WebPushSender(loadVapidKeys(), env.PUBLIC_ORIGIN.startsWith("https://") ? env.PUBLIC_ORIGIN : "https://proba.fyi"),
  paymentSteps: new SampleMerchant(hub, merchantPubkey ? { rpc: merchantRpc, pubkey: merchantPubkey } : null),
};

const closedChannels = new ClosedChannels(db, hub, bus);
/** The nodes that were there at the start should stay there. */
const watchedNodes = [
  ...(merchantPubkey ? [{ name: "the sample shop", rpc: merchantRpc }] : []),
  ...(custodyInfo ? [{ name: "the custodial wallets", rpc: custodyRpc }] : []),
  ...(builderPubkey ? [{ name: "Proba's own campaigns", rpc: builderRpc }] : []),
].map((n) => ({ name: n.name, ask: () => n.rpc.call("node_info") }));
const standing =
  env.PROBA_STANDING && builderPubkey && merchantPubkey
    ? new StandingCampaigns(ctx, tranches, builderRpc, builderPubkey, merchantPubkey, (msg, err) => (err ? app.log.error({ err }, msg) : app.log.info(msg)))
    : null;
const watch = new Watch(ctx, [...watched(ctx, watchedNodes, env.PROBA_CKB_RELAY ? relayUrl() : null), ...(standing ? [{ kind: "practice", look: async () => standing.problem() }] : [])]);

const app = await buildApp(ctx, [campaignRoutes, appRoutes, testerRoutes, evidenceRoutes, reportRoutes, statsRoutes, marketRoutes, mcpRoutes, opsRoutes, pushRoutes, fundingRoutes(tranches), ...(custody ? [custodyRoutes(custody)] : [])]);
if (applied.length) app.log.info({ applied }, "migrations applied");
if (!ctx.media) app.log.warn("ffmpeg is not installed: recording lengths come from the browser and iPhone recordings are not converted");
await app.listen({ host: env.PROBA_API_HOST, port: env.PROBA_API_PORT });

const runner = new JobRunner((msg, err) => app.log.error({ err }, msg));
if (env.PROBA_WORKERS === "1") {
  runner.start([
    { name: "payout-outbox", everyMs: 250, run: () => payouts.drain() },
    { name: "tranche-watcher", everyMs: 2000, run: () => tranches.watch() },
    { name: "tranche-deadline-guard", everyMs: 60_000, run: () => tranches.guardDeadlines() },
    { name: "late-settlements", everyMs: 5 * 60_000, run: () => tranches.recoverLate() },
    { name: "reconcile", everyMs: 5 * 60_000, run: () => reconcile(db, hub, payouts) },
    { name: "sponsorships", everyMs: 15_000, run: () => settleSponsorships(db, ckb, { onDepositPaid: (p) => payouts.paidByDeposit(p) }) },
    { name: "closed-channels", everyMs: 5000, run: () => closedChannels.run() },
    { name: "channel-closes", everyMs: 60_000, run: () => retryChannelCloses(db, hub, (msg, err) => app.log.error({ err }, msg)) },
    reviewTimeoutsJob(ctx),
    claimExpiryJob(ctx),
    { name: "confirmed-steps", everyMs: 15_000, run: () => finishAllConfirmed(ctx, new Date()) },
    campaignEndsJob(ctx),
    campaignCloserJob(ctx),
    remindersJob(ctx),
    evidenceRetentionJob(ctx),
    mediaCopiesJob(ctx),
    storageJob(ctx),
    watchJob(watch),
    ...(custody ? [{ name: "custody-credits", everyMs: 5000, run: () => custody.refresh() }] : []),
    ...(demoFunder ? [{ name: "demo-funder", everyMs: 30_000, run: () => demoFunder.run() }] : []),
    ...(standing ? [{ name: "practice-campaigns", everyMs: 60_000, run: () => standing.run() }] : []),
    ...(hubFunds ? [{ name: "hub-funds", everyMs: 60_000, run: () => hubFunds.refresh() }] : []),
    { name: "stale-openings", everyMs: 30_000, run: () => dropStaleOpenings(hub, (msg, err) => app.log.error({ err }, msg)) },
    ...(hubCoins
      ? [
          {
            name: "hub-coins",
            everyMs: 60_000,
            run: async () => {
              const tx = await hubCoins.run();
              if (tx) app.log.info({ tx }, "the hub's CKB was split into more cells");
            },
          },
        ]
      : []),
  ]);
}

const shutdown = async () => {
  // A stuck job or a slow upload must not hold a restart; every payout state is in the database, so exiting is safe.
  setTimeout(() => {
    app.log.error("shutdown took over 20 s, exiting");
    process.exit(1);
  }, 20_000).unref();
  ctx.media?.stop();
  await runner.stop();
  await app.close();
  await db.destroy();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
