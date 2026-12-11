/**
 * Day-one Fiber kill test, against testnet and the local hub.
 *
 * Three fresh Chromium profiles each go from the link to a ready receiving channel, then take 20 payouts
 * on invoices their own browser node issued with an evidence hash in the description. Tester 1 closes its
 * tab with five payouts queued, then reopens: each must be paid exactly once.
 *
 * Exactly-once is checked four ways: payout rows, send attempts, the hub's payment records, and the hub's
 * channel balance to each tester, which must fall by exactly the sum paid.
 *
 * Usage: pnpm killtest   (needs the hub, Postgres, the API with PROBA_LAB=1 and the web dev server running)
 */
import { chromium, type BrowserContext, type Page } from "@playwright/test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";

const ROOT = path.resolve(import.meta.dirname, "../..");
const OUT = path.join(ROOT, ".data", "killtest");
const WEB = process.env.PROBA_WEB_URL ?? "http://localhost:42000";
const HUB_RPC = process.env.HUB_RPC_URL ?? "http://127.0.0.1:42020";
const DB_URL = process.env.DATABASE_URL ?? "postgres://proba@127.0.0.1:42010/proba";
const TESTERS = Number(process.env.KILLTEST_TESTERS ?? 3);
const PAYOUTS = Number(process.env.KILLTEST_PAYOUTS ?? 20);
const AMOUNT = process.env.KILLTEST_AMOUNT_SHANNONS ?? "100000000"; // 1 CKB
/** Reuse existing profiles (and their channels) to rerun payouts without opening new channels. */
const REUSE = process.env.KILLTEST_REUSE === "1";

interface Probe { payoutId: string; paymentHash: string; evidenceSha256: string; submittedAt: number; clientPaidAt?: number }

async function rpc<T>(method: string, params: unknown[] = []): Promise<T> {
  const res = await fetch(HUB_RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const body = (await res.json()) as { result?: T; error?: { message: string } };
  if (body.error) throw new Error(`${method}: ${body.error.message}`);
  return body.result as T;
}

async function hubLocalBalance(pubkey: string): Promise<bigint> {
  const r = await rpc<{ channels: Array<{ local_balance: string; state: { state_name: string } }> }>("list_channels", [{ pubkey }]);
  return r.channels.filter((c) => /channel_?ready/i.test(c.state.state_name)).reduce((s, c) => s + BigInt(c.local_balance), 0n);
}

async function openProfile(i: number, fresh: boolean): Promise<{ ctx: BrowserContext; page: Page }> {
  const dir = path.join(OUT, `profile-${i}`);
  if (fresh) rmSync(dir, { recursive: true, force: true });
  const ctx = await chromium.launchPersistentContext(dir, { headless: process.env.HEADED !== "1" });
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  page.on("console", (m) => {
    const t = m.text();
    if (t.startsWith("[lab]")) console.log(`  tester${i} ${t}`);
  });
  page.on("pageerror", (e) => console.log(`  tester${i} pageerror ${e.message}`));
  await page.goto(`${WEB}/lab/killtest`);
  await page.waitForFunction(() => !!window.probaLab);
  return { ctx, page };
}

function pct(xs: number[], p: number): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)] ?? NaN;
}

async function main() {
  mkdirSync(OUT, { recursive: true });
  const startedAt = new Date();
  console.log(`kill test: ${TESTERS} testers x ${PAYOUTS} payouts of ${AMOUNT} shannons`);
  const statsBefore = await (await fetch(`${WEB}/api/lab/stats`)).json();

  // 1. Link to ready receiving channel, all testers in parallel.
  const profiles = await Promise.all(Array.from({ length: TESTERS }, (_, i) => openProfile(i + 1, !REUSE)));
  const setups = await Promise.all(profiles.map((p) => p.page.evaluate(() => window.probaLab!.setup())));
  setups.forEach((s, i) => console.log(`tester${i + 1} ready in ${(s.msToChannelReady / 1000).toFixed(1)} s (sponsor committed ${((s.msToSponsorCommitted ?? 0) / 1000).toFixed(1)} s)`));
  const balanceBefore = await Promise.all(setups.map((s) => hubLocalBalance(s.pubkey)));

  const probes: Probe[][] = setups.map(() => []);
  const half = Math.floor(PAYOUTS / 2);
  const closed = 5;

  // 2. First half for everyone, concurrently.
  const first = await Promise.all(profiles.map((p) => p.page.evaluate(([n, a]) => window.probaLab!.runPayouts(n, a), [half, AMOUNT] as [number, string])));
  first.forEach((r, i) => probes[i]!.push(...r));
  console.log(`first ${half} payouts each done`);

  // 3. Tester 1 queues payouts and closes the tab at once; the others keep going.
  const t1 = profiles[0]!;
  const queued = await t1.page.evaluate(([n, a]) => window.probaLab!.submitProbes(n, a), [closed, AMOUNT] as [number, string]);
  await t1.ctx.close();
  const closedAt = Date.now();
  console.log(`tester1 closed its tab with ${closed} payouts queued`);
  const others = await Promise.all(profiles.slice(1).map((p) => p.page.evaluate(([n, a]) => window.probaLab!.runPayouts(n, a), [PAYOUTS - half, AMOUNT] as [number, string])));
  others.forEach((r, i) => probes[i + 1]!.push(...r));

  const db = new pg.Client({ connectionString: DB_URL });
  await db.connect();
  await new Promise((r) => setTimeout(r, Math.max(0, 20_000 - (Date.now() - closedAt))));
  const whileClosed = (await db.query("SELECT status, count(*)::int AS n FROM payout WHERE id = ANY($1) GROUP BY status", [queued.map((q) => q.payoutId)])).rows;
  console.log(`while tester1 was away: ${JSON.stringify(whileClosed)}`);

  // 4. Reopen: same profile, same node; queued payouts must land exactly once.
  const reopenedAt = Date.now();
  const re = await openProfile(1, false);
  profiles[0] = re;
  const resetup = await re.page.evaluate(() => window.probaLab!.setup());
  const afterReopen = await re.page.evaluate((q) => window.probaLab!.waitPaid(q, 180_000), queued);
  const reopenPaidMs = Math.max(...afterReopen.map((q) => (q.clientPaidAt ?? NaN) - reopenedAt));
  probes[0]!.push(...afterReopen);
  const rest = await re.page.evaluate(([n, a]) => window.probaLab!.runPayouts(n, a), [PAYOUTS - half - closed, AMOUNT] as [number, string]);
  probes[0]!.push(...rest);
  console.log(`tester1 reopened (node reused: ${resetup.reused}); queued payouts paid within ${(reopenPaidMs / 1000).toFixed(1)} s of reopening`);

  // 5. Exactly-once verification, once the outbox has recorded every receipt.
  const all = probes.flat();
  const ids = all.map((p) => p.payoutId);
  for (let i = 0; i < 120; i++) {
    const open = (await db.query("SELECT count(*)::int AS n FROM payout WHERE id = ANY($1) AND status <> 'paid'", [ids])).rows[0].n;
    if (open === 0) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  const rows = (await db.query("SELECT id, status, payment_hash, amount_shannons::text AS amount, approved_at, paid_at, attempts FROM payout WHERE id = ANY($1)", [ids])).rows;
  const attempts = (await db.query("SELECT payout_id, outcome, count(*)::int AS n FROM payout_attempt WHERE payout_id = ANY($1) GROUP BY payout_id, outcome", [ids])).rows;
  const successByPayout = new Map<string, number>();
  for (const a of attempts) if (a.outcome === "success") successByPayout.set(a.payout_id, (successByPayout.get(a.payout_id) ?? 0) + a.n);
  const notPaid = rows.filter((r) => r.status !== "paid");
  const doubleSuccess = [...successByPayout.entries()].filter(([, n]) => n !== 1);
  const missingSuccess = rows.filter((r) => !successByPayout.has(r.id));
  const hubStates = await Promise.all(rows.map((r) => rpc<{ status: string }>("get_payment", [{ payment_hash: r.payment_hash }]).then((x) => x.status).catch((e) => `error ${e.message}`)));
  const hubNotSuccess = hubStates.filter((s) => s !== "Success");
  const receiverStates = await Promise.all(profiles.map((p, i) => p.page.evaluate((hs) => window.probaLab!.invoiceStatuses(hs), probes[i]!.map((x) => x.paymentHash))));
  const receiverNotPaid = receiverStates.flatMap((m) => Object.values(m)).filter((s) => s !== "Paid");
  const balanceAfter = await Promise.all(setups.map((s) => hubLocalBalance(s.pubkey)));
  const balanceChecks = setups.map((_, i) => {
    const expected = BigInt(AMOUNT) * BigInt(probes[i]!.length);
    const actual = balanceBefore[i]! - balanceAfter[i]!;
    return { tester: i + 1, payouts: probes[i]!.length, expectedShannons: expected.toString(), actualShannons: actual.toString(), ok: actual === expected };
  });

  const latencyMs = rows.map((r) => new Date(r.paid_at).getTime() - new Date(r.approved_at).getTime());
  const normalLatency = rows.filter((r) => !queued.some((q) => q.payoutId === r.id)).map((r) => new Date(r.paid_at).getTime() - new Date(r.approved_at).getTime());
  const clientMs = all.filter((p) => p.clientPaidAt && !queued.some((q) => q.payoutId === p.payoutId)).map((p) => p.clientPaidAt! - p.submittedAt);
  const statsAfter = await (await fetch(`${WEB}/api/lab/stats`)).json();
  const rateLimited = (statsAfter.rpc?.rateLimited ?? 0) - (statsBefore.rpc?.rateLimited ?? 0);
  const transportErrors = (statsAfter.rpc?.transportErrors ?? 0) - (statsBefore.rpc?.transportErrors ?? 0);
  const failedAttempts = attempts.filter((a) => a.outcome !== "success").reduce((s, a) => s + a.n, 0);

  const pass =
    notPaid.length === 0 && doubleSuccess.length === 0 && missingSuccess.length === 0 && hubNotSuccess.length === 0 &&
    receiverNotPaid.length === 0 && balanceChecks.every((b) => b.ok) && (REUSE || setups.every((s) => s.msToChannelReady < 180_000));

  const report = {
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    reusedProfiles: REUSE,
    testers: TESTERS,
    payoutsPerTester: PAYOUTS,
    amountShannons: AMOUNT,
    setup: setups,
    linkToReadyChannelS: setups.map((s) => +(s.msToChannelReady / 1000).toFixed(1)),
    approvalToPaidMs: { n: normalLatency.length, p50: pct(normalLatency, 50), p95: pct(normalLatency, 95), max: Math.max(...normalLatency) },
    clientSubmitToPaidMs: { n: clientMs.length, p50: pct(clientMs, 50), p95: pct(clientMs, 95) },
    allIncludingClosedTab: { p50: pct(latencyMs, 50), p95: pct(latencyMs, 95) },
    closedTab: { queued: closed, statusesWhileClosed: whileClosed, paidWithinSOfReopen: +(reopenPaidMs / 1000).toFixed(1), nodeReused: resetup.reused },
    failures: { notPaid: notPaid.length, failedOrUnknownAttempts: failedAttempts, rateLimited429: rateLimited, transportErrors },
    exactlyOnce: { doubleSuccess, missingSuccess: missingSuccess.length, hubNotSuccess, receiverNotPaid: receiverNotPaid.length, balanceChecks },
    verdict: pass ? "GO" : "NO-GO",
  };
  writeFileSync(path.join(OUT, "report.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  await db.end();
  for (const p of profiles) {
    await p.page.evaluate(() => window.probaLab!.shutdown()).catch(() => undefined);
    await p.ctx.close().catch(() => undefined);
  }
  process.exit(pass ? 0 : 1);
}

declare global {
  interface Window {
    probaLab?: {
      setup(): Promise<{ msToChannelReady: number; msToSponsorCommitted?: number; pubkey: string; reused: boolean }>;
      runPayouts(n: number, amount: string): Promise<Probe[]>;
      submitProbes(n: number, amount: string): Promise<Probe[]>;
      waitPaid(p: Probe[], timeoutMs?: number): Promise<Probe[]>;
      invoiceStatuses(h: string[]): Promise<Record<string, string | null>>;
      shutdown(): Promise<void>;
    };
  }
}

await main();
