/**
 * Kill-test driver (lab mode only). Uses the same wallet code as the product: a fresh browser profile goes
 * from link to a receiving channel, then takes payouts on invoices it issued with an evidence hash in the
 * description. Playwright calls these functions through window.probaLab.
 */
import { payoutDescription, sha256Hex } from "@proba/shared";
import { api, type HubInfo } from "../api/client";
import { ChannelGaveUpError, reopenDelayMs, WalletNode, sleep } from "../wallet/node";
import { bytesToHex, hexToBytes, randomBytes } from "../wallet/hex";
import { acquireNodeLock } from "../wallet/leader";

const PROBE_CAMPAIGN_ID = "00000000-0000-4000-8000-000000000000";
const KEYS_STORAGE = "proba.lab.keys";
const CHANNEL_FUNDING = 500n * 100_000_000n;

export interface SetupTimings {
  reused: boolean;
  msToNodeStarted: number;
  msToConnected: number;
  msToSponsorSent?: number;
  msToSponsorCommitted?: number;
  msToChannelOpenSent?: number;
  msToChannelReady: number;
  pubkey: string;
  ckbAddress: string;
  channelStates: string[];
}

export interface ProbeResult {
  payoutId: string;
  paymentHash: string;
  evidenceSha256: string;
  submittedAt: number;
  clientPaidAt?: number;
}

let node: WalletNode | null = null;
let release: (() => void) | null = null;
const log: string[] = [];
const note = (s: string) => {
  log.push(`${new Date().toISOString()} ${s}`);
  console.log(`[lab] ${s}`);
};

function loadKeys(): { fiberKey: Uint8Array; ckbKey: Uint8Array; fresh: boolean } {
  const raw = localStorage.getItem(KEYS_STORAGE);
  if (raw) {
    const k = JSON.parse(raw) as { fiberKey: string; ckbKey: string };
    return { fiberKey: hexToBytes(k.fiberKey), ckbKey: hexToBytes(k.ckbKey), fresh: false };
  }
  const keys = { fiberKey: randomBytes(32), ckbKey: randomBytes(32) };
  localStorage.setItem(KEYS_STORAGE, JSON.stringify({ fiberKey: bytesToHex(keys.fiberKey), ckbKey: bytesToHex(keys.ckbKey) }));
  return { ...keys, fresh: true };
}

export async function setup(): Promise<SetupTimings> {
  const t0 = performance.now();
  const ms = () => Math.round(performance.now() - t0);
  const hub = await api<HubInfo>("/api/hub");
  const me = await api<{ account: { id: string } }>("/api/me").catch(() => null);
  if (!me) await api("/api/lab/session", { body: { role: "tester" } });
  release = await acquireNodeLock("lab");
  if (!release) throw new Error("Proba is open in another tab");
  const keys = loadKeys();
  node = new WalletNode(hub, "/proba-lab");
  await node.start(keys);
  const msToNodeStarted = ms();
  note(`node started ${node.pubkey}`);
  await node.ensureConnected();
  const msToConnected = ms();
  await api("/api/me/node", { body: { pubkey: node.pubkey, ckbAddress: node.ckbAddress } });
  const timings: SetupTimings = { reused: !keys.fresh, msToNodeStarted, msToConnected, msToChannelReady: 0, pubkey: node.pubkey, ckbAddress: node.ckbAddress, channelStates: [] };
  if (!(await node.readyChannel())) {
    const s = await api<{ status: string; txHash: string }>("/api/me/sponsor", { method: "POST" });
    timings.msToSponsorSent = ms();
    note(`sponsor ${s.status} ${s.txHash}`);
    for (;;) {
      const st = await api<{ sponsorship: { status: string } | null }>("/api/me/sponsor");
      if (st.sponsorship?.status === "committed") break;
      if (st.sponsorship?.status === "failed") throw new Error("sponsorship failed");
      await sleep(1500);
    }
    timings.msToSponsorCommitted = ms();
    for (let attempt = 1; ; attempt++) {
      const before = new Set((await node.openings()).map((c) => c.channelId));
      // The node's wallet may need a moment to see the new cell; retry the open on "not enough" errors.
      for (let i = 0; ; i++) {
        try {
          await node.openChannelToHub(CHANNEL_FUNDING);
          break;
        } catch (err) {
          if (i >= 20) throw err;
          note(`open_channel retry: ${(err as Error).message}`);
          await sleep(3000);
        }
      }
      timings.msToChannelOpenSent ??= ms();
      try {
        await node.waitChannelReady(300_000, (s) => timings.channelStates.push(`${ms()}ms ${s}`), { before });
        break;
      } catch (err) {
        if (!(err instanceof ChannelGaveUpError) || attempt >= 8) throw err;
        note(`channel opened again: ${err.detail ?? "the hub gave up"}`);
        await sleep(reopenDelayMs(attempt));
      }
    }
  }
  timings.msToChannelReady = ms();
  await api("/api/me/presence", { method: "POST" });
  note(`ready in ${timings.msToChannelReady} ms`);
  return timings;
}

/** Issue an evidence-hash invoice for one probe payout and hand it to the outbox. */
export async function submitProbe(amountShannons: bigint): Promise<ProbeResult> {
  if (!node) throw new Error("not set up");
  const evidence = randomBytes(32 * 1024);
  const evidenceSha256 = await sha256Hex(evidence);
  const refId = crypto.randomUUID();
  const description = payoutDescription({ kind: "probe", campaignId: PROBE_CAMPAIGN_ID, refId, evidenceSha256 });
  const inv = await node.newInvoice(amountShannons, description);
  const submittedAt = Date.now();
  const res = await api<{ payoutId: string; paymentHash: string }>("/api/lab/probes", {
    body: { invoice: inv.invoice, refId, evidenceSha256, amountShannons: amountShannons.toString() },
  });
  if (res.paymentHash !== inv.paymentHash) throw new Error("server parsed a different payment hash");
  return { payoutId: res.payoutId, paymentHash: inv.paymentHash, evidenceSha256, submittedAt };
}

export async function submitProbes(n: number, amountShannons: string, concurrency = 4): Promise<ProbeResult[]> {
  const out: ProbeResult[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, n) }, async () => {
      while (next < n) {
        next++;
        out.push(await submitProbe(BigInt(amountShannons)));
      }
    }),
  );
  return out;
}

/** Wait until this node sees every invoice Paid (the receiver's own view). */
export async function waitPaid(results: ProbeResult[], timeoutMs = 120_000): Promise<ProbeResult[]> {
  if (!node) throw new Error("not set up");
  const deadline = Date.now() + timeoutMs;
  const pending = new Set(results.filter((r) => !r.clientPaidAt));
  while (pending.size && Date.now() < deadline) {
    for (const r of [...pending]) {
      if ((await node.invoiceStatus(r.paymentHash)) === "Paid") {
        r.clientPaidAt = Date.now();
        pending.delete(r);
      }
    }
    if (pending.size) await sleep(200);
  }
  return results;
}

export async function runPayouts(n: number, amountShannons: string): Promise<ProbeResult[]> {
  const submitted = await submitProbes(n, amountShannons);
  return waitPaid(submitted);
}

export async function invoiceStatuses(hashes: string[]): Promise<Record<string, string | null>> {
  if (!node) throw new Error("not set up");
  const out: Record<string, string | null> = {};
  for (const h of hashes) out[h] = await node.invoiceStatus(h);
  return out;
}

export async function channelView() {
  return node ? (await node.channels()).map((c) => ({ ...c, localBalance: c.localBalance.toString(), remoteBalance: c.remoteBalance.toString() })) : [];
}

export async function shutdown(): Promise<void> {
  await node?.stop();
  node = null;
  release?.();
}

export function logs(): string[] {
  return log;
}

/** Pay the sample merchant's invoice from this node through the hub (trampoline) and return the proof. */
export async function payMerchant(mode: "trampoline" | "direct" = "trampoline") {
  if (!node) throw new Error("not set up");
  const hub = await api<HubInfo>("/api/hub");
  const { invoice, merchantPubkey } = await api<{ invoice: string; merchantPubkey: string }>("/api/lab/merchant-invoice", { method: "POST" });
  const { payee } = await node.invoiceTarget(invoice);
  const t0 = Date.now();
  const sent = await node.payInvoice(invoice, mode === "trampoline" ? { trampolineHops: [hub.pubkey], maxFeeShannons: 10_000_000n } : {});
  let p = await node.payment(sent.paymentHash);
  while (p && p.status !== "Success" && p.status !== "Failed" && Date.now() - t0 < 30_000) {
    await sleep(300);
    p = await node.payment(sent.paymentHash);
  }
  return { payee, merchantPubkey, paymentHash: sent.paymentHash, status: p?.status, preimage: p?.preimage, failedError: p?.failedError, ms: Date.now() - t0, invoice };
}
