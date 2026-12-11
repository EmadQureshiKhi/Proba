/**
 * Day-one hold-invoice checks against testnet, with the local builder fnn as the payer and the hub as receiver.
 *  1. A tranche hold with pinned tlc_expiry_limit: is pending_tlcs[].expiry = send + final_expiry_delta + 4 h?
 *  2. cancel_invoice on a Received hold: does the payer see Failed and get the funds back?
 *  3. settle_invoice while the payer is offline, then the payer reconnects: does it complete cleanly?
 *  4. settle_invoice on a Received hold whose invoice expiry has passed.
 *  5. README conflict: minimum final_expiry_delta (160 min per code, 16 h per README).
 * Prints a JSON report; writes .data/holdcheck/report.json.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { FiberRpc, RpcRemoteError, sleep } from "../fiber/rpc.js";
import { RpcHub } from "../fiber/hub.js";
import { PORTS } from "../config/ports.js";
import { DATA_DIR } from "../config/paths.js";
import { start, stop } from "./fnn.js";
import { nodeIdToPeerId } from "@fiber-pay/sdk";

const CKB = 100_000_000n;
const MIN = 60_000n;
const HOUR = 60n * MIN;
const hex = (v: bigint | number) => `0x${BigInt(v).toString(16)}`;
const hub = new RpcHub(new FiberRpc(`http://127.0.0.1:${PORTS.hubRpc}`));
const builderRpc = new FiberRpc(`http://127.0.0.1:${PORTS.builderRpc}`);
const builder = new RpcHub(builderRpc);

function preimage() {
  const k = randomBytes(32);
  return { preimage: `0x${k.toString("hex")}`, hash: `0x${createHash("sha256").update(k).digest("hex")}` };
}

async function hold(amountCkb: bigint, finalExpiryDeltaMs: bigint, expirySeconds: number) {
  const k = preimage();
  const invoice = await hub.newHoldInvoice({ amount: amountCkb * CKB, paymentHash: k.hash, description: `proba:v1:tranche:holdcheck:${Date.now()}`, expirySeconds, finalExpiryDeltaMs });
  return { ...k, invoice };
}

async function pay(invoice: string, tlcExpiryLimitMs: bigint) {
  const sentAt = Date.now();
  const r = await builderRpc.call<{ payment_hash: string; status: string }>("send_payment", [{ invoice, tlc_expiry_limit: hex(tlcExpiryLimitMs) }]);
  return { sentAt, status: r.status };
}

async function waitInvoice(hash: string, want: string, ms = 60_000) {
  const deadline = Date.now() + ms;
  let s: string | null = null;
  while (Date.now() < deadline) {
    s = await hub.getInvoiceStatus(hash);
    if (s === want) return s;
    await sleep(500);
  }
  return s;
}

async function waitPayment(node: RpcHub, hash: string, want: string[], ms = 60_000) {
  const deadline = Date.now() + ms;
  let s: string | null = null;
  while (Date.now() < deadline) {
    s = (await node.getPayment(hash))?.status ?? null;
    if (s && want.includes(s)) return s;
    await sleep(500);
  }
  return s;
}

async function builderChannel() {
  const [c] = (await hub.listChannels({ pubkey: (await builder.nodeInfo()).pubkey })).filter((x) => x.stateName === "ChannelReady");
  if (!c) throw new Error("no ready builder channel");
  return c;
}

const report: Record<string, unknown> = { at: new Date().toISOString() };

// 1. Pinned hold window.
{
  const H = 1n * HOUR;
  const finalDelta = H + 160n * MIN + 60n * MIN;
  const limit = finalDelta + 4n * HOUR;
  const t = await hold(10n, finalDelta, Number(H / 1000n) + 3600);
  const p = await pay(t.invoice, limit);
  const received = await waitInvoice(t.hash, "Received");
  const chan = await builderChannel();
  const tlc = chan.pendingTlcs.find((x) => x.paymentHash === t.hash);
  const expected = p.sentAt + Number(finalDelta + 4n * HOUR);
  report.pinnedWindow = {
    finalExpiryDeltaMin: Number(finalDelta / MIN),
    tlcExpiryLimitMin: Number(limit / MIN),
    invoiceStatus: received,
    tlcExpiry: tlc?.expiry.toISOString(),
    expectedExpiry: new Date(expected).toISOString(),
    deviationS: tlc ? Math.round((tlc.expiry.getTime() - expected) / 1000) : null,
    usableHoldMin: tlc ? Math.round((tlc.expiry.getTime() - Date.now()) / 60_000 - 161) : null,
  };
  // 2. Cancel on Received.
  const before = (await builderChannel()).remoteBalance;
  await hub.cancelInvoice(t.hash);
  const invAfter = await waitInvoice(t.hash, "Cancelled", 10_000);
  const payerStatus = await waitPayment(builder, t.hash, ["Failed", "Success"], 30_000);
  await sleep(2000);
  const after = await builderChannel();
  report.cancelReceived = {
    invoiceStatus: invAfter,
    payerStatus,
    pendingTlcsLeft: after.pendingTlcs.filter((x) => x.paymentHash === t.hash).length,
    payerBalanceRestored: after.remoteBalance >= before + 10n * CKB,
  };
}

// 3. Settle while the payer is offline, then reconnect.
{
  const finalDelta = 160n * MIN + 60n * MIN;
  const t = await hold(10n, finalDelta, 3 * 3600);
  await pay(t.invoice, finalDelta + 4n * HOUR);
  await waitInvoice(t.hash, "Received");
  const stoppedAt = Date.now();
  await stop("builder");
  await sleep(3000);
  let settleError: string | null = null;
  try {
    await hub.settleInvoice(t.hash, t.preimage);
  } catch (e) {
    settleError = (e as Error).message;
  }
  const statusWhileOffline = await hub.getInvoiceStatus(t.hash);
  const tlcWhileOffline = (await hub.listChannels({})).flatMap((c) => c.pendingTlcs).some((x) => x.paymentHash === t.hash);
  await sleep(20_000);
  start("builder");
  await sleep(8000);
  // Reconnect the builder to the hub (the hub is in its peer store, but dial explicitly).
  const id = (await hub.nodeInfo()).pubkey;
  const peers = await hub.listPeers();
  const hubAddr = `/ip4/127.0.0.1/tcp/${PORTS.hubP2p}/p2p/${await nodeIdToPeerId(id)}`;
  await builder.connectPeer(hubAddr).catch(() => undefined);
  const payerStatus = await waitPayment(builder, t.hash, ["Success", "Failed"], 120_000);
  await sleep(3000);
  const chan = await builderChannel().catch((e) => ({ stateName: `error ${(e as Error).message}`, pendingTlcs: [] as Array<{ paymentHash: string }> }));
  report.settleWhilePayerOffline = {
    offlineForS: Math.round((Date.now() - stoppedAt) / 1000),
    settleError,
    invoiceStatusWhileOffline: statusWhileOffline,
    tlcPendingWhileOffline: tlcWhileOffline,
    payerStatusAfterReconnect: payerStatus,
    channelState: chan.stateName,
    tlcPendingAfter: chan.pendingTlcs.some((x) => x.paymentHash === t.hash),
    peersBefore: peers.length,
  };
}

// 4. Settle a Received hold after its invoice expiry passed.
{
  const finalDelta = 160n * MIN + 60n * MIN;
  const t = await hold(5n, finalDelta, 45);
  await pay(t.invoice, finalDelta + 4n * HOUR);
  const rec = await waitInvoice(t.hash, "Received");
  await sleep(50_000);
  let err: string | null = null;
  try {
    await hub.settleInvoice(t.hash, t.preimage);
  } catch (e) {
    err = (e as Error).message;
  }
  report.settleAfterExpiry = { receivedBeforeExpiry: rec, settleError: err, invoiceStatus: await hub.getInvoiceStatus(t.hash), payerStatus: await waitPayment(builder, t.hash, ["Success", "Failed"], 30_000) };
}

// 5. Minimum final_expiry_delta.
{
  const tryDelta = async (m: bigint) => {
    try {
      await hold(1n, m * MIN, 3600);
      return "accepted";
    } catch (e) {
      return e instanceof RpcRemoteError ? `rejected: ${e.message.slice(0, 160)}` : String(e);
    }
  };
  report.minFinalExpiryDelta = { "159min": await tryDelta(159n), "160min": await tryDelta(160n), hubDefaultTlcExpiryDeltaMin: null as number | null };
  const info = await hubRpcInfo();
  (report.minFinalExpiryDelta as Record<string, unknown>).hubDefaultTlcExpiryDeltaMin = info;
}

async function hubRpcInfo(): Promise<number> {
  const r = await new FiberRpc(`http://127.0.0.1:${PORTS.hubRpc}`).call<{ tlc_expiry_delta: string }>("node_info");
  return Number(BigInt(r.tlc_expiry_delta) / MIN);
}

const out = path.join(DATA_DIR, "holdcheck");
mkdirSync(out, { recursive: true });
writeFileSync(path.join(out, "report.json"), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
process.exit(0);
