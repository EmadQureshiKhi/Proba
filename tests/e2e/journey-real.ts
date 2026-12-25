/**
 * Real end-to-end journeys against the running stack (testnet hub, API, web), through the real screens,
 * with a CDP virtual passkey authenticator that supports PRF. Screenshots go to .data/journey/.
 *
 *   tester: npx tsx tests/e2e/journey-real.ts tester <campaign-slug>
 *   builder: npx tsx tests/e2e/journey-real.ts builder <app-node-pubkey>
 *   record: npx tsx tests/e2e/journey-real.ts record <app-node-pubkey>   (a step recorded in the page)
 *   mainnet-tester: npx tsx tests/e2e/journey-real.ts mainnet-tester <campaign-slug>   (real CKB; see the function)
 *   reload-payout: npx tsx tests/e2e/journey-real.ts reload-payout <app-node-pubkey>   (a page reload races an approval)
 *   budget-change: npx tsx tests/e2e/journey-real.ts budget-change <app-node-pubkey>   (too big a budget, change it, reword, delete)
 *   partner-pay: npx tsx tests/e2e/journey-real.ts partner-pay   (an app with its own node: paste its invoice, pay both ways; local stack)
 *   custom: npx tsx tests/e2e/journey-real.ts custom   (a campaign from scratch: own steps, proofs, codes, reviews and an appeal; local stack)
 *   app-confirm: npx tsx tests/e2e/journey-real.ts app-confirm   (the sample partner app confirms steps while Proba is closed; local stack)
 *   media: npx tsx tests/e2e/journey-real.ts media   (an iPhone recording with a broken upload, pictures, deletion; needs ffmpeg; local stack)
 *   running: npx tsx tests/e2e/journey-real.ts running   (pause, a broken app, late work, the end by itself, and real notifications in Google Chrome; local stack)
 *   limits: npx tsx tests/e2e/journey-real.ts limits   (unused places, three steps at a time, two accounts in one browser, a block list; local stack)
 *   closed-channel: npx tsx tests/e2e/journey-real.ts closed-channel   (the hub closes a wallet's channel while its page is open: a new one opens by itself, the waiting payout lands, and with PROBA_WAIT_CLAIM=1 the old balance comes back hours later; local stack)
 *   cash-out: CKB that lies at a wallet's own address, as a closed channel's balance does once it is back, goes out to another one (same stack as closed-mainnet; no channel needed, about 2 minutes)
 *   closed-mainnet: the same for both sides under mainnet's rules (nobody gets free CKB): a tester's next channel opens from their next approved step, a builder's with the balance that comes back, also with tranches locked in it (local stack with PROBA_POLICY=mainnet, API, site and hub; PROBA_WAIT_CLAIM=1 waits for the balances and cashes out)
 *   closed-channel frozen: the same as it happens to people: their browser is put to sleep with a payout on its way, so the hub closes the channel by itself; that payout is paid again once Fiber gave it back (hours, PROBA_WAIT_CLAIM=1)
 *   market: npx tsx tests/e2e/journey-real.ts market   (listed and tagged with the budget locked, found and joined from the public list, paid, taken off it, reported, stopped by an operator, and the unused budget back; local stack)
 *
 * PROBA_DEVICE="Pixel 7" (or any Playwright device name, such as "iPhone 14") runs the journey with that phone's
 * screen size, touch and user agent, still on Chromium so the virtual passkey (with PRF) works.
 */
import { chromium, devices, expect, type BrowserContext, type Page } from "@playwright/test";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { templateStepsFor } from "../../packages/shared/src/index.js";
import { LabUser, appInvoice, fundHolds, labCampaign, moveTime, nodePubkey, passHours, payFrom, rpc, sleep } from "./lab.js";

const ROOT = path.resolve(import.meta.dirname, "../..");
const OUT = process.env.PROBA_JOURNEY_OUT ?? path.join(ROOT, ".data", "journey");
const BASE = process.env.PROBA_WEB_URL ?? "http://localhost:42000";
mkdirSync(OUT, { recursive: true });

let shot = 0;
async function snap(page: Page, name: string) {
  shot++;
  await page.screenshot({ path: path.join(OUT, `${String(shot).padStart(2, "0")}-${name}.png`), fullPage: true });
  console.log(`  [${shot}] ${name} (${page.url().replace(BASE, "")})`);
}

/** Notifications need Google Chrome itself, with the connection to its push service that test runs normally cut. */
const PUSH = { channel: "chrome", ignoreDefaultArgs: ["--disable-background-networking", "--disable-component-update", "--disable-default-apps", "--disable-sync"] };

async function profile(name: string, opts: { push?: boolean; device?: string } = {}): Promise<{ ctx: BrowserContext; page: Page }> {
  const dir = path.join(OUT, `profile-${name}`);
  rmSync(dir, { recursive: true, force: true });
  const wanted = opts.device ?? process.env.PROBA_DEVICE;
  const device = wanted ? devices[wanted] : undefined;
  if (wanted && !device) throw new Error(`unknown device ${wanted}`);
  // Chromium for every device: WebKit has no virtual authenticator. defaultBrowserType is not a context option.
  const { defaultBrowserType: _engine, ...emulation } = device ?? { defaultBrowserType: "chromium", viewport: { width: 1280, height: 900 } };
  // Screen capture without a picker: Chrome's own getDisplayMedia path, answered by its fake capture source.
  const args = ["--auto-select-desktop-capture-source=Entire screen", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"];
  // PROBA_BROWSER_CHANNEL=chrome runs Google Chrome itself (with its back-forward cache) instead of Playwright's Chromium.
  const ctx = await chromium.launchPersistentContext(dir, { headless: process.env.HEADED !== "1", args, ...emulation, ...(process.env.PROBA_BROWSER_CHANNEL ? { channel: process.env.PROBA_BROWSER_CHANNEL } : {}), ...(opts.push ? PUSH : {}) });
  if (opts.push) await ctx.grantPermissions(["notifications"], { origin: BASE });
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  page.on("pageerror", (e) => console.log(`  PAGE ERROR ${e.message}`));
  page.on("console", (m) => {
    if (m.type() === "error" && !/Failed to load resource: the server responded with a status of 401/.test(m.text())) console.log(`  console.error ${m.text().slice(0, 200)}`);
  });
  const cdp = await ctx.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: true, automaticPresenceSimulation: true },
  });
  return { ctx, page };
}

/** Follow a navigation link: the desktop header, the phone's bottom tab bar, or the phone menu. */
async function nav(page: Page, name: string) {
  const link = page.getByRole("navigation").getByRole("link", { name, exact: true });
  for (const l of await link.all()) {
    if (await l.isVisible()) return l.click();
  }
  await page.getByRole("button", { name: "Menu" }).click();
  for (const l of await link.all()) {
    if (await l.isVisible()) return l.click();
  }
  throw new Error(`no visible navigation link ${name}`);
}

async function waitWalletReady(page: Page, timeoutMs = 480_000) {
  const t0 = Date.now();
  const ready = page.locator("a.wallet-chip.ready");
  const locked = page.locator("button.wallet-chip.locked");
  while (Date.now() - t0 < timeoutMs) {
    if (await ready.isVisible().catch(() => false)) {
      console.log(`  wallet ready after ${Math.round((Date.now() - t0) / 1000)} s`);
      return;
    }
    // Right after sign-up the chip shows "locked" for a moment before the wallet starts; only a wallet that stays
    // locked (after a reload) needs the one passkey touch, which the virtual authenticator answers.
    if (await locked.isVisible().catch(() => false)) {
      await page.waitForTimeout(4000);
      if (await locked.isVisible().catch(() => false)) await locked.click({ timeout: 5000 }).catch(() => undefined);
    }
    await page.waitForTimeout(1000);
  }
  // Say why: the wallet chip and the setup steps the page shows.
  const chip = await page.locator(".wallet-chip").first().innerText().catch(() => "(no wallet chip)");
  const main = await page.locator("main").innerText().catch(() => "");
  await snap(page, "wallet-not-ready");
  throw new Error(`wallet did not become ready in time: ${chip.replace(/\s+/g, " ")} | ${main.replace(/\s+/g, " ").slice(0, 600)}`);
}

async function tester(slug: string) {
  const { ctx, page } = await profile("tester");
  const t0 = Date.now();
  await page.goto(`${BASE}/c/${slug}`);
  await expect(page.getByRole("link", { name: "Join with a passkey" })).toBeVisible({ timeout: 30_000 });
  await snap(page, "campaign-card");
  await page.getByRole("link", { name: "Join with a passkey" }).click();
  await page.getByLabel("Display name").fill("Journey Tester");
  await snap(page, "signup");
  await page.getByRole("button", { name: "Create passkey and continue" }).click();
  await expect(page.getByRole("heading", { name: /You joined/ })).toBeVisible({ timeout: 60_000 });
  await snap(page, "joined");
  await waitWalletReady(page);
  await snap(page, "wallet-ready");
  await nav(page, "Tasks");
  await snap(page, "tasks");
  await page.getByRole("link", { name: "Start: Make a payment" }).click();
  await page.getByRole("button", { name: "Start this step" }).click();
  await page.getByRole("button", { name: "Get the app's invoice" }).click();
  await snap(page, "payment-step");
  await page.getByRole("button", { name: "Pay with my wallet" }).click({ timeout: 30_000 });
  await expect(page.getByText(/Paid\. The preimage proves the payment/)).toBeVisible({ timeout: 60_000 });
  await snap(page, "app-paid");
  await page.getByRole("button", { name: "Submit step" }).click();
  await expect(page.getByRole("heading", { name: "Paid" })).toBeVisible({ timeout: 60_000 });
  console.log(`  tester paid ${Math.round((Date.now() - t0) / 1000)} s after opening the link`);
  await snap(page, "step-paid");
  await page.getByRole("link", { name: "See the receipt" }).click();
  await expect(page.getByText("Receipts")).toBeVisible();
  await snap(page, "receipt");
  // The channel's keys were backed up, encrypted, as soon as the channel was ready.
  await nav(page, "Wallet");
  await expect(page.getByText("Channel keys backed up.").first()).toBeVisible({ timeout: 60_000 });
  console.log("  channel keys backed up");
  await snap(page, "wallet-backed-up");
  await ctx.close();
}

const MEDIA = path.join(ROOT, ".data", "journey", "media");

/**
 * A byte-unique copy of a test recording (a fresh title tag, stream copied), because the server refuses evidence
 * whose hash it has seen before, in any campaign. Needs ffmpeg on the PATH.
 */
function freshRecording(name: string): string {
  const out = path.join(OUT, `${randomUUID()}-${name}`);
  execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-i", path.join(MEDIA, name), "-c", "copy", "-metadata", `title=journey ${randomUUID()}`, out]);
  return out;
}

/** Builder: sign up, create a 1-tester validation pack on the demo clock, fund it from the browser wallet, publish. */
interface CampaignSpec {
  /** Template card name; the Validation pack by default. */
  template?: string;
  testers?: number;
  /** Pay per approved step and times per tester, per step in template order; unset keeps the template's. */
  prices?: string[];
  times?: string[];
  /** Mainnet rules: CKB the builder sends to their own wallet when it asks (from the local builder role wallet). */
  deposit?: number;
}

/** The CKB amount a deposit card asks for ("Send at least N CKB"). */
async function askedCkb(page: Page): Promise<number> {
  const m = (await page.locator(".banner").filter({ hasText: "Send" }).first().innerText()).match(/Send at least\s+([\d,]+(?:\.\d+)?)/);
  if (!m) throw new Error("no deposit amount on the page");
  return Math.ceil(Number(m[1]!.replace(/,/g, "")));
}

/** The wallet's own CKB address, as the page shows it. */
async function walletAddress(page: Page): Promise<string> {
  for (let i = 0; i < 30; i++) {
    const m = (await page.content()).match(/ck[bt]1[0-9a-z]{40,120}/);
    if (m) return m[0];
    await page.waitForTimeout(1000);
  }
  throw new Error("no wallet address on the page");
}

/** Testnet CKB from a local role wallet (stands in for the user's exchange). */
function sendCkb(from: string, address: string, ckb: number): string {
  return execFileSync("npx", ["tsx", "apps/server/src/cli/send.ts", from, address, String(ckb)], { cwd: ROOT, env: { ...process.env, NODE_OPTIONS: "--no-deprecation" } }).toString().trim().split("\n").pop()!;
}

function roleAddress(role: string): string {
  const out = execFileSync("npx", ["tsx", "apps/server/src/cli/wallets.ts"], { cwd: ROOT, env: { ...process.env, NODE_OPTIONS: "--no-deprecation" } }).toString();
  const line = out.split("\n").find((l) => l.startsWith(`${role} `));
  if (!line) throw new Error(`this stack has no ${role} wallet`);
  return line.split(/\s+/)[1]!;
}

/** On-chain CKB at an address (CKB RPC get_cells_capacity). */
async function onChainCkb(address: string): Promise<number> {
  const network = address.startsWith("ckb1") ? "mainnet" : "testnet";
  const out = execFileSync("npx", ["tsx", "apps/server/src/cli/balance.ts", address], { cwd: ROOT, env: { ...process.env, PROBA_NETWORK: network, NODE_OPTIONS: "--no-deprecation" } }).toString().trim();
  return Number(BigInt(out.split("\n").pop()!) / 1000000n) / 100;
}

/**
 * The user clears this site's data (the passkey survives, as it lives in the authenticator), signs in again and gets
 * the same wallet back. Its channel's keys were in the cleared storage, so the wallet says so; a tester starts a new
 * channel (the old one's balance stays locked), and a builder with live campaigns is refused.
 */
async function recoverAfterClearedData(page: Page, who: "tester" | "builder") {
  await nav(page, "Wallet");
  // The channel's keys are backed up (encrypted) as soon as it is ready.
  if (who === "tester") {
    await expect(page.getByText("Channel keys backed up.").first()).toBeVisible({ timeout: 120_000 });
    console.log("  channel keys backed up, encrypted with the wallet's passkey-derived key");
  }
  const address = await walletAddress(page);
  const before = await onChainCkb(address);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Storage.clearDataForOrigin", { origin: new URL(BASE).origin, storageTypes: "all" });
  await page.goto(`${BASE}/signin`);
  await page.getByRole("button", { name: "Sign in with passkey" }).click();
  // With a key backup the wallet offers recovery; without one (or for a builder with budget locked) it explains.
  await expect(page.getByText(/Recover your wallet's channel|This browser has no data for your wallet's channel/).first()).toBeVisible({ timeout: 240_000 });
  await nav(page, "Wallet");
  const again = await walletAddress(page);
  if (again !== address) throw new Error(`a different wallet came back: ${again} vs ${address}`);
  console.log("  cleared site data: the same wallet came back from the passkey alone");
  await snap(page, `${who[0]}-lost-channel`);
  if (who === "builder") {
    // Campaign budget is locked in the channel: only the browser that funded it may settle or return it.
    await page.getByRole("button", { name: /Recover my channel|Start a new channel/ }).first().click();
    await page.getByRole("button", { name: /Close and recover|Close the old channel/ }).click();
    await expect(page.getByText(/budget is locked in this channel|from the browser that funded them/).first()).toBeVisible({ timeout: 30_000 });
    await snap(page, "b-recover-refused");
    console.log("  builder with live campaigns: recovery refused, nothing closed");
    return;
  }
  await page.getByRole("button", { name: "Recover my channel" }).first().click();
  await page.getByRole("button", { name: "Close and recover" }).click();
  await expect(page.getByText("Your old channel's balance is on its way back").first()).toBeVisible({ timeout: 60_000 });
  await snap(page, "t-restoring");
  const closedAt = Date.now();
  console.log(`  recovery started: ${before} CKB at ${address}; waiting for Fiber's delay (one epoch) and the claim`);
  // One CKB epoch (about four hours) before the hub settles its side; the wallet claims within a minute after.
  const deadline = closedAt + 6 * 3600_000;
  let claimed = false;
  while (Date.now() < deadline) {
    await page.waitForTimeout(60_000);
    const text = await page.locator("main").innerText().catch(() => "");
    if (/collected: view the claim/.test(text) || (await page.locator("a.wallet-chip.ready").isVisible().catch(() => false))) {
      claimed = true;
      break;
    }
  }
  if (!claimed) throw new Error("the restored channel was not claimed within 6 hours");
  console.log(`  claim sent ${Math.round((Date.now() - closedAt) / 60_000)} min after the close`);
  let after = before;
  for (let i = 0; i < 30 && after <= before; i++) {
    after = await onChainCkb(address);
    if (after <= before) await page.waitForTimeout(10_000);
  }
  console.log(`  wallet address: ${before} CKB before, ${after} CKB after the claim (less a new channel if one already opened)`);
  await snap(page, "t-restored");
  // The new channel opens from what came back.
  await expect(page.locator("a.wallet-chip.ready")).toBeVisible({ timeout: 600_000 });
  console.log("  new channel ready from the restored balance");
  await snap(page, "t-new-channel-after-restore");
}

/**
 * Mainnet rules on the local testnet stack (API PROBA_POLICY=mainnet, web VITE_PROBA_RULES=mainnet, hub auto-accept
 * 1,000 CKB): the builder deposits their own CKB; a new tester earns before any deposit, their first approval
 * brings the 262 CKB deposit and a 200 CKB channel, the payout lands, and the tester cashes out to an outside address.
 */
async function mainnetRules(appPubkey: string) {
  // $0.40 is about 326 CKB at the reference rate: one approved step covers the tester's 262 CKB deposit.
  const b = await builderSetup(appPubkey, { prices: ["0.40"], deposit: 1100, testers: 1 });
  const tStart = Date.now();
  const t = await testerFirstRun(b.slug);
  console.log(`  tester submitted ${Math.round((Date.now() - tStart) / 1000)} s after opening the link, with no deposit and no channel`);
  await nav(t.page, "Wallet");
  await expect(t.page.getByText(/Ready to earn|first approved step/).first()).toBeVisible({ timeout: 30_000 });
  await snap(t.page, "t-wallet-before-approval");
  await nav(b.page, "Campaigns");
  await b.page.getByRole("link", { name: "Journey: sample shop first run" }).first().click();
  await b.page.getByRole("main").getByRole("link", { name: /Review queue/ }).click();
  await b.page.locator("button.review-item").first().click();
  const approvedAt = Date.now();
  await b.page.getByRole("button", { name: "Approve and pay" }).click();
  await expect(b.page.getByText(/Approved/).first()).toBeVisible({ timeout: 30_000 });
  await nav(t.page, "My payouts");
  await expect(t.page.locator("article.receipt-card").filter({ hasText: "First run" })).toBeVisible({ timeout: 480_000 });
  console.log(`  approval to paid, including the deposit and the new channel: ${Math.round((Date.now() - approvedAt) / 1000)} s`);
  // The deposit was paid from this step's earnings, on chain; only the rest went over Fiber.
  await expect(t.page.getByText(/paid on chain as your wallet's deposit/).first()).toBeVisible({ timeout: 30_000 });
  await snap(t.page, "t-paid-after-deposit");
  if (process.env.PROBA_FINISH === "builder-recover") {
    await recoverAfterClearedData(b.page, "builder");
    await t.ctx.close();
    await b.ctx.close();
    return;
  }
  if (process.env.PROBA_FINISH === "recover") {
    await recoverAfterClearedData(t.page, "tester");
    await t.ctx.close();
    await b.ctx.close();
    return;
  }
  // Cash out to an outside address (the local merchant's) and watch the CKB arrive on chain.
  const outside = roleAddress("merchant");
  const before = await onChainCkb(outside);
  await nav(t.page, "Wallet");
  await expect(t.page.getByRole("heading", { name: "Cash out" })).toBeVisible({ timeout: 60_000 });
  await t.page.getByLabel("Your CKB address").fill(outside);
  await snap(t.page, "t-cashout");
  await t.page.getByRole("button", { name: "Cash out", exact: true }).click();
  await t.page.getByRole("button", { name: "Close channel and send" }).click();
  await expect(t.page.getByText(/Cashing out/).first()).toBeVisible({ timeout: 60_000 });
  const cashedAt = Date.now();
  let after = before;
  while (Date.now() - cashedAt < 300_000 && after <= before) {
    await t.page.waitForTimeout(5000);
    after = await onChainCkb(outside);
  }
  if (after <= before) throw new Error("cash-out did not arrive on chain");
  console.log(`  cash-out: ${(after - before).toFixed(2)} CKB arrived at the outside address ${Math.round((Date.now() - cashedAt) / 1000)} s after confirming`);
  await snap(t.page, "t-after-cashout");
  await t.ctx.close();
  await b.ctx.close();
}

/**
 * A tester on the real mainnet site (PROBA_WEB_URL=https://proba.fyi, PROBA_NETWORK=mainnet for the
 * on-chain checks): join the demo campaign with no CKB, submit the first run, and wait for the demo clock's automatic
 * approval to pay it: the deposit on chain from those earnings, the rest over Fiber. Then cash out to
 * PROBA_CASHOUT_TO (the mainnet treasury), so a headless profile never holds real CKB after the run.
 */
async function mainnetTester(slug: string) {
  const to = process.env.PROBA_CASHOUT_TO;
  if (!to?.startsWith("ckb1")) throw new Error("set PROBA_CASHOUT_TO to a mainnet address");
  const tStart = Date.now();
  const t = await testerFirstRun(slug);
  const submittedAt = Date.now();
  console.log(`  tester submitted ${Math.round((submittedAt - tStart) / 1000)} s after opening the link, with no CKB and no channel`);
  await nav(t.page, "My payouts");
  await expect(t.page.locator("article.receipt-card").filter({ hasText: "First run" })).toBeVisible({ timeout: 900_000 });
  console.log(`  submit to paid (automatic approval on the demo clock, deposit, new channel, payout): ${Math.round((Date.now() - submittedAt) / 1000)} s`);
  await expect(t.page.getByText(/paid on chain as your wallet's deposit/).first()).toBeVisible({ timeout: 30_000 });
  await snap(t.page, "m-paid");
  writeFileSync(path.join(OUT, "mainnet-receipt.txt"), await t.page.locator("article.receipt-card").first().innerText());
  const before = await onChainCkb(to);
  await nav(t.page, "Wallet");
  await expect(t.page.getByRole("heading", { name: "Cash out" })).toBeVisible({ timeout: 120_000 });
  await t.page.getByLabel("Your CKB address").fill(to);
  await t.page.getByRole("button", { name: "Cash out", exact: true }).click();
  await t.page.getByRole("button", { name: "Close channel and send" }).click();
  await expect(t.page.getByText(/Cashing out/).first()).toBeVisible({ timeout: 60_000 });
  const cashedAt = Date.now();
  let after = before;
  while (Date.now() - cashedAt < 600_000 && after <= before) {
    await t.page.waitForTimeout(10_000);
    after = await onChainCkb(to);
  }
  if (after <= before) throw new Error("cash-out did not arrive on chain");
  console.log(`  cash-out: ${(after - before).toFixed(2)} CKB arrived at ${to} ${Math.round((Date.now() - cashedAt) / 1000)} s after confirming`);
  await snap(t.page, "m-after-cashout");
  await t.ctx.close();
}

async function builderSetup(appPubkey: string, spec: CampaignSpec = {}) {
  const { ctx, page } = await profile("builder");
  const t0 = Date.now();
  await page.goto(`${BASE}/`);
  await page.getByRole("link", { name: /I build apps/ }).first().click();
  await page.getByLabel("Display name").fill("Journey Builder");
  await page.getByRole("button", { name: "Create passkey and continue" }).click();
  await expect(page.getByRole("heading", { name: "Pick a template" })).toBeVisible({ timeout: 60_000 });
  await snap(page, "b-templates");
  await page.locator("article.template-card").filter({ hasText: spec.template ?? "Validation pack" }).getByRole("link", { name: "Use template" }).click();
  await page.getByLabel("Campaign title").fill("Journey: sample shop first run");
  await page.getByLabel("App address").fill(`${BASE}/sample-shop.html`);
  const appNode = page.getByLabel("App's Fiber node public key");
  if (await appNode.isVisible().catch(() => false)) await appNode.fill(appPubkey);
  await page.getByLabel("How many testers").fill(String(spec.testers ?? 1));
  // Default: a cheaper first step than the tranche size leaves part of tranche 1 unused, so the close must refund it.
  const prices = spec.prices ?? ["0.50"];
  for (const [i, v] of prices.entries()) await page.getByLabel("Pay per approved step").nth(i).fill(v);
  for (const [i, v] of (spec.times ?? []).entries()) await page.getByLabel("Times per tester").nth(i).fill(v);
  const demo = page.getByRole("switch", { name: /Demo clock/ });
  if (!(await demo.isChecked())) await demo.check();
  // On a hosted site the public list is for real campaigns.
  if (!/\/\/(localhost|127\.)/.test(BASE)) await page.getByRole("radio", { name: /Link only/ }).check();
  await snap(page, "b-editor");
  await page.getByRole("button", { name: "Save and fund" }).click();
  await expect(page.getByRole("heading", { name: "Lock the budget" })).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: /Create \d+ hold invoices/ }).click();
  await expect(page.getByText("Waiting for payment").first()).toBeVisible({ timeout: 30_000 });
  await snap(page, "b-tranches");
  const fund = page.getByRole("button", { name: "Fund with my wallet" });
  if (spec.deposit) {
    // Mainnet rules: the builder's wallet waits for their own CKB before it opens a channel. The card asks for the
    // whole campaign; this sends only part of it, so the top-up path (a second channel) runs too.
    const card = page.getByText("Send CKB to your wallet to open its channel");
    await expect(card).toBeVisible({ timeout: 300_000 });
    await snap(page, "b-deposit");
    const asked = await askedCkb(page);
    const address = await walletAddress(page);
    console.log(`  builder deposit asked (${asked} CKB) ${Math.round((Date.now() - t0) / 1000)} s after opening the site; sending ${spec.deposit} CKB first`);
    sendCkb("builder", address, spec.deposit);
    await expect(fund).toBeEnabled({ timeout: 480_000 });
    console.log(`  builder wallet ready ${Math.round((Date.now() - t0) / 1000)} s after opening the site`);
    await fund.click();
    await expect(page.getByText("Locked, not sent").first()).toBeVisible({ timeout: 120_000 });
    await expect(page.getByText("Send more CKB to lock every tranche")).toBeVisible({ timeout: 60_000 });
    await page.waitForTimeout(12_000); // one channel refresh, so the amount reflects the locked tranche
    await snap(page, "b-top-up");
    const more = await askedCkb(page);
    console.log(`  top-up asked: ${more} CKB; sending it`);
    sendCkb("builder", address, more);
    await expect(page.getByText("Opening a channel with your new deposit")).toBeVisible({ timeout: 120_000 });
    const topUpAt = Date.now();
    await expect(fund).toBeEnabled({ timeout: 480_000 });
    console.log(`  second channel ready ${Math.round((Date.now() - topUpAt) / 1000)} s after the top-up showed`);
  }
  await expect(fund).toBeEnabled({ timeout: 480_000 });
  console.log(`  builder wallet ready ${Math.round((Date.now() - t0) / 1000)} s after opening the site`);
  await page.getByRole("button", { name: "Fund with my wallet" }).click();
  await expect(page.getByText("Locked, not sent").nth(2)).toBeVisible({ timeout: 120_000 });
  await snap(page, "b-funded");
  await page.getByRole("button", { name: "Publish campaign" }).click();
  const attest = page.getByRole("checkbox");
  if (await attest.isVisible().catch(() => false)) {
    await attest.check();
    await page.getByRole("button", { name: "Publish campaign" }).click();
  }
  await expect(page.getByRole("heading", { name: "Your campaign is live" })).toBeVisible({ timeout: 30_000 });
  await snap(page, "b-live");
  const link = await page.locator(".share-url").innerText();
  const campaignPath = new URL(page.url()).pathname;
  console.log(`  builder: live at ${link} in ${Math.round((Date.now() - t0) / 1000)} s`);
  return { ctx, page, slug: link.replace(/^.*\/c\//, "").trim(), campaignPath };
}

/**
 * A builder is never stuck on the funding page: a budget far beyond the wallet fails to lock; the builder changes the
 * tranches (every hold cancelled), goes back to the steps with everything kept, lowers the budget, funds and
 * publishes; then rewords the live campaign from the campaign list, deletes a second, unpublished campaign, and closes.
 */
/** The tranche picker is a range input: Home, then one step right per extra tranche. */
async function setTranches(page: Page, n: number) {
  const range = page.getByLabel("Number of tranches");
  await range.focus();
  await range.press("Home");
  for (let i = 1; i < n; i++) await range.press("ArrowRight");
  await expect(range).toHaveValue(String(n));
}

async function budgetChange(appPubkey: string) {
  const { ctx, page } = await profile("builder");
  await page.goto(`${BASE}/`);
  await page.getByRole("link", { name: /I build apps/ }).first().click();
  await page.getByLabel("Display name").fill("Journey Builder");
  await page.getByRole("button", { name: "Create passkey and continue" }).click();
  await expect(page.getByRole("heading", { name: "Pick a template" })).toBeVisible({ timeout: 60_000 });
  await page.locator("article.template-card").filter({ hasText: "Validation pack" }).getByRole("link", { name: "Use template" }).click();
  await page.getByLabel("Campaign title").fill("Journey: too big a budget");
  await page.getByLabel("App address").fill(`${BASE}/sample-shop.html`);
  const appNode = page.getByLabel("App's Fiber node public key");
  if (await appNode.isVisible().catch(() => false)) await appNode.fill(appPubkey);
  // 8 testers at $2.30 is about 15,000 CKB in 5 tranches of about 3,000: the builder channel (about 4,700 CKB
  // spendable) locks the first and cannot fit the second, the mixed case a builder actually meets.
  await page.getByLabel("How many testers").fill("8");
  await page.getByLabel("Pay per approved step").first().fill("0.30");
  const demo = page.getByRole("switch", { name: /Demo clock/ });
  if (!(await demo.isChecked())) await demo.check();
  await page.getByRole("button", { name: "Save and fund" }).click();
  await expect(page.getByRole("heading", { name: "Lock the budget" })).toBeVisible({ timeout: 30_000 });
  await setTranches(page, 5);
  await page.getByRole("button", { name: "Create 5 hold invoices" }).click();
  const fund = page.getByRole("button", { name: "Fund with my wallet" });
  await expect(fund).toBeEnabled({ timeout: 480_000 });
  await fund.click();
  await expect(page.getByText("Budget too large for your wallet?")).toBeVisible({ timeout: 120_000 });
  await expect(page.locator(".tranche-list").getByText("Locked, not sent")).toHaveCount(1, { timeout: 60_000 });
  await snap(page, "bc-too-big");
  console.log("  reproduced: the first tranche locked, the rest did not fit the wallet");

  // Way out 1: change the tranches. Every hold is cancelled and the picker is back.
  await page.getByRole("button", { name: "Change the tranches" }).click();
  await page.getByRole("button", { name: "Cancel the holds and continue" }).click();
  await expect(page.getByLabel("Number of tranches")).toBeVisible({ timeout: 30_000 });
  await snap(page, "bc-picker-again");

  // Way out 2: back to the steps, with everything as saved; lower the budget.
  await page.getByRole("link", { name: "Back to steps" }).click();
  await expect(page.getByLabel("Campaign title")).toHaveValue("Journey: too big a budget", { timeout: 30_000 });
  await expect(page.getByLabel("How many testers")).toHaveValue("8");
  await page.getByLabel("How many testers").fill("1");
  await page.getByLabel("Pay per approved step").first().fill("0.50");
  await page.getByRole("button", { name: "Save and fund" }).click();
  await expect(page.getByRole("heading", { name: "Lock the budget" })).toBeVisible({ timeout: 30_000 });
  await setTranches(page, 2);
  await page.getByRole("button", { name: "Create 2 hold invoices" }).click();
  await expect(fund).toBeEnabled({ timeout: 120_000 });
  // The new budget needs part of the cancelled hold back in the channel; fund straight away, as a builder would.
  const refundAt = Date.now();
  await fund.click();
  const retry = page.locator(".tranche-list").getByRole("button", { name: "Retry" });
  while (Date.now() - refundAt < 120_000 && (await page.locator(".tranche-list").getByText("Locked, not sent").count()) < 2) {
    if (await retry.first().isVisible().catch(() => false)) await retry.first().click();
    await page.waitForTimeout(2_000);
  }
  await expect(page.locator(".tranche-list").getByText("Locked, not sent")).toHaveCount(2, { timeout: 10_000 });
  console.log(`  both new tranches locked ${Math.round((Date.now() - refundAt) / 1000)} s after funding again`);
  await page.getByRole("checkbox").check();
  await page.getByRole("button", { name: "Publish campaign" }).click();
  await expect(page.getByRole("heading", { name: "Your campaign is live" })).toBeVisible({ timeout: 30_000 });
  console.log("  lowered the budget from the steps, funded 2 tranches and published");

  // Live: reword it from the campaign list's menu; prices stay locked.
  await nav(page, "Campaigns");
  const row = page.locator("li.campaign-row").filter({ hasText: "Journey: too big a budget" });
  await row.getByRole("button", { name: /Actions for/ }).click();
  await page.getByRole("menuitem", { name: "Edit wording" }).click();
  await expect(page.getByLabel("Pay per approved step").first()).toBeDisabled({ timeout: 30_000 });
  await page.getByLabel("Campaign title").fill("Journey: right-sized budget");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByText("Changes saved. Testers see the new wording now.")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("heading", { name: "Journey: right-sized budget" })).toBeVisible();
  await snap(page, "bc-reworded");

  // A second campaign, never published, deleted from the list after its hold invoices exist.
  await page.goto(`${BASE}/build/new`);
  await page.locator("article.template-card").filter({ hasText: "Validation pack" }).getByRole("link", { name: "Use template" }).click();
  await page.getByLabel("Campaign title").fill("Journey: delete me");
  await page.getByLabel("App address").fill(`${BASE}/sample-shop.html`);
  if (await appNode.isVisible().catch(() => false)) await appNode.fill(appPubkey);
  await page.getByRole("button", { name: "Save and fund" }).click();
  await page.getByRole("button", { name: /Create \d+ hold invoices?/ }).click();
  await expect(page.getByText("Waiting for payment").first()).toBeVisible({ timeout: 30_000 });
  await nav(page, "Campaigns");
  const doomed = page.locator("li.campaign-row").filter({ hasText: "Journey: delete me" });
  await doomed.getByRole("button", { name: /Actions for/ }).click();
  await page.getByRole("menuitem", { name: "Delete campaign" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Delete campaign" }).click();
  await expect(doomed).toHaveCount(0, { timeout: 30_000 });
  console.log("  deleted an unpublished campaign from the list");

  // Close the live one (renamed above) from its menu so no hold is left on the hub.
  const renamed = page.locator("li.campaign-row").filter({ hasText: "Journey: right-sized budget" });
  await renamed.getByRole("button", { name: /Actions for/ }).click();
  await page.getByRole("menuitem", { name: "Close campaign" }).click();
  await page.getByRole("button", { name: "Close and return unused budget" }).click();
  await expect(page.getByText(/Closed|Closing/).first()).toBeVisible({ timeout: 120_000 });
  await snap(page, "bc-closed");
  await ctx.close();
}

/** A new tester joins a campaign with a passkey and waits until their wallet can be paid. */
async function joinCampaign(slug: string, profileName: string, displayName: string, walletFirst = true, device?: string) {
  const { ctx, page } = await profile(profileName, { device });
  await page.goto(`${BASE}/c/${slug}`);
  await page.getByRole("link", { name: "Join with a passkey" }).click();
  await page.getByLabel("Display name").fill(displayName);
  await page.getByRole("button", { name: "Create passkey and continue" }).click();
  await expect(page.getByRole("heading", { name: /You joined/ })).toBeVisible({ timeout: 60_000 });
  if (walletFirst) await waitWalletReady(page);
  return { ctx, page };
}

/** Desktop offers in-page recording first with an upload link; phones open straight on the upload. */
async function chooseUpload(page: Page) {
  const instead = page.getByRole("button", { name: "Upload a recording instead" });
  if (await instead.waitFor({ state: "visible", timeout: 5000 }).then(() => true, () => false)) await instead.click();
}

/** Upload a short recording in the step runner and wait until the step can be submitted. */
async function uploadClip(page: Page, name: string) {
  await chooseUpload(page);
  await page.locator("input[type=file]").setInputFiles(freshRecording(name));
  await page.getByRole("button", { name: "Upload recording" }).click({ timeout: 30_000 });
  await expect(page.getByRole("button", { name: "Submit step" })).toBeEnabled({ timeout: 120_000 });
}

/** Tester: join and submit the first-run step with an uploaded recording. */
async function testerFirstRun(slug: string, opts: { record?: boolean } = {}) {
  const { ctx, page } = await joinCampaign(slug, "tester-rec", "Recording Tester");
  await nav(page, "Tasks");
  await page.getByRole("link", { name: "Start: First run" }).click();
  await page.getByRole("button", { name: "Start this step" }).click();
  if (opts.record) {
    // Record in the page, as a desktop tester does: Start, 62 s of capture, Stop, then upload.
    await page.getByRole("button", { name: "Start recording" }).click();
    // The recording opens on the session code for 3 s, then offers the app or a way back to Proba.
    await expect(page.getByRole("dialog", { name: "Session code" })).toBeVisible({ timeout: 30_000 });
    await snap(page, "t-recording-code");
    await page.getByRole("button", { name: "Back to Proba" }).click({ timeout: 15_000 });
    await expect(page.getByRole("button", { name: "Stop recording" })).toBeVisible();
    await snap(page, "t-recording");
    await page.waitForTimeout(62_000);
    await expect(page.getByRole("button", { name: "Stop recording" })).toBeEnabled();
    await page.getByRole("button", { name: "Stop recording" }).click();
    await page.getByRole("button", { name: "Upload recording" }).click({ timeout: 60_000 });
  } else {
    await chooseUpload(page);
    await page.locator("input[type=file]").setInputFiles(freshRecording("first-run-66s.webm"));
    await page.getByRole("button", { name: "Upload recording" }).click({ timeout: 30_000 });
  }
  await expect(page.getByRole("button", { name: "Submit step" })).toBeEnabled({ timeout: 120_000 });
  await snap(page, "t-uploaded");
  await page.getByRole("button", { name: "Submit step" }).click();
  await expect(page.getByText(/Submitted for review|In review/).first()).toBeVisible({ timeout: 60_000 });
  await snap(page, "t-submitted");
  return { ctx, page };
}

async function builderReviewAndClose(b: { page: Page; campaignPath: string }, tPage: Page) {
  const page = b.page;
  await page.getByRole("main").getByRole("link", { name: /Review queue/ }).click();
  await page.locator("button.review-item").first().click();
  await snap(page, "b-review");
  const approvedAt = Date.now();
  await page.getByRole("button", { name: "Approve and pay" }).click();
  await expect(page.getByText(/Approved/).first()).toBeVisible({ timeout: 30_000 });
  // The tester's own page shows the payout landing.
  await nav(tPage, "My payouts");
  await expect(tPage.getByText(/Paid\s+[\d.]+\s*s/).first()).toBeVisible({ timeout: 60_000 });
  console.log(`  approval to the tester's receipt on screen: ${((Date.now() - approvedAt) / 1000).toFixed(1)} s`);
  await snap(tPage, "t-earnings");
  await page.goto(`${BASE}${b.campaignPath}`);
  await waitWalletReady(page);
  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Close campaign" }).click();
  await page.getByRole("button", { name: "Close and return unused budget" }).click();
  await expect(page.getByText(/Closing|Closed/).first()).toBeVisible({ timeout: 30_000 });
  // The closer settles what testers earned and cancels the rest; the page follows it to Closed on its own.
  await expect(page.getByText("Every submission is decided. Unused tranches were cancelled")).toBeVisible({ timeout: 300_000 });
  await snap(page, "b-closed");
}

/**
 * Failure handling on screen against the real stack: a payout approved while the tester's tab is closed lands when
 * they reopen Proba; a rejected think-aloud shows its reason, takes one appeal, and the undecided appeal pays out.
 */
async function failures(appPubkey: string) {
  const b = await builderSetup(appPubkey);
  const t = await testerFirstRun(b.slug);
  const tp = t.page;
  const page = b.page;

  // 1. The tester closes Proba before the builder decides: their browser node stops with the page.
  await tp.goto("about:blank");
  await page.getByRole("main").getByRole("link", { name: /Review queue/ }).click();
  await page.locator("button.review-item").first().click();
  const approvedAt = Date.now();
  await page.getByRole("button", { name: "Approve and pay" }).click();
  await expect(page.getByText(/Approved/).first()).toBeVisible({ timeout: 30_000 });
  await page.waitForTimeout(5000);
  await page.getByRole("link", { name: "Journey: sample shop first run" }).first().click();
  await snap(page, "f-b-tester-away");
  // Reopened, but still locked: the payout waits for the tester's node and says so.
  await tp.goto(`${BASE}/submissions`);
  await expect(tp.getByText(/Payment queued, it lands when Proba is open|signs a fresh invoice next time Proba is open/).first()).toBeVisible({ timeout: 30_000 });
  await snap(tp, "f-t-queued");
  const reopenedAt = Date.now();
  await waitWalletReady(tp);
  await nav(tp, "My payouts");
  await expect(tp.locator("article.receipt-card").filter({ hasText: "First run" })).toBeVisible({ timeout: 120_000 });
  console.log(`  queued payout landed ${((Date.now() - reopenedAt) / 1000).toFixed(1)} s after reopening (approved ${Math.round((reopenedAt - approvedAt) / 1000)} s before)`);
  await snap(tp, "f-t-paid-after-reopen");

  // 2. A think-aloud is rejected with a reason; the tester sees it and appeals.
  await nav(tp, "Tasks");
  await tp.getByRole("link", { name: "Start: Think-aloud" }).click();
  await tp.getByRole("button", { name: "Start this step" }).click();
  await chooseUpload(tp);
  await tp.locator("input[type=file]").setInputFiles(freshRecording("think-aloud-305s.webm"));
  await tp.getByRole("button", { name: "Upload recording" }).click({ timeout: 30_000 });
  await expect(tp.getByRole("button", { name: "Submit step" })).toBeEnabled({ timeout: 180_000 });
  await tp.getByRole("button", { name: "Submit step" }).click();
  await expect(tp.getByText(/Submitted for review|In review/).first()).toBeVisible({ timeout: 60_000 });
  await page.getByRole("main").getByRole("link", { name: /Review queue/ }).click();
  await page.locator("button.review-item").first().click();
  await page.getByLabel("Reject with a reason").selectOption("step_not_completed");
  await page.getByLabel("Note to the tester").fill("The recording stops before the checkout screen.");
  await snap(page, "f-b-rejecting");
  await page.getByRole("button", { name: "Reject", exact: true }).click();
  await expect(page.getByText(/Rejected/).first()).toBeVisible({ timeout: 30_000 });
  // The operator is signed in and on the appeals screen before the tester appeals: on the demo clock an
  // undecided appeal pays out after 48 s.
  const byOperator = process.env.PROBA_APPEAL !== "timeout";
  const op = byOperator ? await profile("operator") : null;
  if (op) {
    await op.page.goto(`${BASE}/`);
    const session = await op.page.request.post(`${BASE}/api/lab/session`, { data: { role: "operator", name: "Journey Operator" } });
    expect(session.ok()).toBe(true);
    await op.page.goto(`${BASE}/ops/appeals`);
    await expect(op.page.getByRole("heading", { name: "Appeals", exact: true })).toBeVisible({ timeout: 30_000 });
  }
  await nav(tp, "Submissions");
  await expect(tp.getByText("Step not completed").first()).toBeVisible({ timeout: 60_000 });
  await snap(tp, "f-t-rejected");
  await tp.getByRole("button", { name: "Appeal this decision" }).click();
  await tp.getByLabel("Why should this be approved?").fill("At 4:40 the checkout screen is on screen, and the recording runs on to the confirmation.");
  await tp.getByRole("button", { name: "Send appeal" }).click();
  await expect(tp.getByText(/Appeal open\./).first()).toBeVisible({ timeout: 30_000 });
  await snap(tp, "f-t-appealed");
  if (op) {
    // 3a. The operator watches the recording, explains, and upholds the rejection; the tester sees why.
    const note = "The recording ends before checkout, so the step was not completed.";
    await op.page.locator("button.review-item").filter({ hasText: "Recording Tester" }).first().click({ timeout: 20_000 });
    await expect(op.page.getByText("At 4:40 the checkout screen")).toBeVisible();
    await op.page.getByLabel("Note to the tester").fill(note);
    await snap(op.page, "f-o-appeal");
    await op.page.getByRole("button", { name: "Uphold the rejection" }).click();
    await expect(op.page.getByText("Rejection upheld").first()).toBeVisible({ timeout: 20_000 });
    await snap(op.page, "f-o-decided");
    await nav(tp, "My payouts");
    await nav(tp, "Submissions");
    await expect(tp.getByText("Appeal decided: the rejection stands.")).toBeVisible({ timeout: 30_000 });
    await expect(tp.getByText(`Operator's note: "${note}"`)).toBeVisible();
    await snap(tp, "f-t-appeal-upheld");
    await page.getByRole("link", { name: "Journey: sample shop first run" }).first().click();
    await page.getByRole("main").getByRole("link", { name: "Public report" }).first().click();
    await expect(page.getByRole("table").getByText("Appeal upheld the rejection")).toBeVisible({ timeout: 30_000 });
    await snap(page, "f-public-report");
    await op.ctx.close();
  } else {
    // 3b. Nobody decides the appeal in time (48 h on the demo clock), so it is paid from the campaign budget.
    await nav(tp, "My payouts");
    await expect(tp.locator("article.receipt-card").filter({ hasText: "Think-aloud" })).toBeVisible({ timeout: 300_000 });
    await snap(tp, "f-t-appeal-timeout-paid");
    await page.getByRole("link", { name: "Journey: sample shop first run" }).first().click();
    await page.getByRole("main").getByRole("link", { name: "Public report" }).first().click();
    // The overturned rejection stays on the public record.
    await expect(page.getByRole("table").getByText("Rejected (Step not completed), appeal not decided in time, so paid")).toBeVisible({ timeout: 30_000 });
    await snap(page, "f-public-report");
  }
  await t.ctx.close();
  await b.ctx.close();
}

/**
 * Bug bash: a tester files a bug with a recording, the builder rejects it as not reproducible, the tester appeals,
 * and a second tester's reproduction decides the appeal: the bug is approved and paid, then the reproduction too.
 */
async function bugBash(appPubkey: string) {
  const b = await builderSetup(appPubkey, { template: "Bug bash", testers: 2, prices: ["1", "0.25"], times: ["1", "1"] });
  const [a, r] = await Promise.all([joinCampaign(b.slug, "tester-bug", "Bug Reporter"), joinCampaign(b.slug, "tester-repro", "Bug Reproducer")]);
  const title = "Removing an item does not update the total";

  await nav(a.page, "Tasks");
  await a.page.getByRole("link", { name: "Start: Reproducible bug" }).click();
  await a.page.getByRole("button", { name: "Start this step" }).click();
  await a.page.getByLabel("Title").fill(title);
  await a.page.getByLabel("Steps to reproduce").fill("Open the sample shop\nAdd two items\nRemove one item");
  await a.page.getByLabel("Expected result").fill("The total drops by the removed item's price.");
  await a.page.getByLabel("Actual result").fill("The total stays the same.");
  await a.page.getByLabel("Device and browser").fill("MacBook, Chrome 160");
  await a.page.getByLabel("Severity").selectOption("medium");
  await uploadClip(a.page, "bug-12s.webm");
  await snap(a.page, "bb-a-bug");
  await a.page.getByRole("button", { name: "Submit step" }).click();
  await expect(a.page.getByText(/Submitted for review|In review/).first()).toBeVisible({ timeout: 60_000 });

  // The builder rejects it; the tester appeals, which a reproduction decides.
  await b.page.getByRole("main").getByRole("link", { name: /Review queue/ }).click();
  await b.page.locator("button.review-item").first().click();
  await expect(b.page.getByText(title).first()).toBeVisible();
  await b.page.getByLabel("Reject with a reason").selectOption("not_reproducible");
  await snap(b.page, "bb-b-review");
  await b.page.getByRole("button", { name: "Reject", exact: true }).click();
  await expect(b.page.getByText(/Rejected/).first()).toBeVisible({ timeout: 30_000 });
  await nav(a.page, "Submissions");
  await expect(a.page.getByText("Not reproducible").first()).toBeVisible({ timeout: 60_000 });
  await a.page.getByRole("button", { name: "Appeal this decision" }).click();
  await a.page.getByLabel("Why should this be approved?").fill("It happens every time: add two items, remove one, the total does not change.");
  await a.page.getByRole("button", { name: "Send appeal" }).click();
  await expect(a.page.getByText(/a second tester reproducing the bug/).first()).toBeVisible({ timeout: 30_000 });
  await snap(a.page, "bb-a-appealed");

  // The second tester reproduces it.
  await nav(r.page, "Tasks");
  await r.page.getByRole("link", { name: "Start: Reproduce a bug" }).click();
  await r.page.getByRole("button", { name: "Start this step" }).click({ timeout: 30_000 });
  await expect(r.page.getByText(title).first()).toBeVisible({ timeout: 30_000 });
  await r.page.getByText("Yes, it reproduces").click();
  await uploadClip(r.page, "bug-12s.webm");
  await snap(r.page, "bb-r-repro");
  await r.page.getByRole("button", { name: "Submit step" }).click();
  await expect(r.page.getByText(/Submitted for review|In review/).first()).toBeVisible({ timeout: 60_000 });

  // The reproduction overturns the rejection: the reporter is paid.
  await nav(a.page, "My payouts");
  await expect(a.page.locator("article.receipt-card").filter({ hasText: "Reproducible bug" })).toBeVisible({ timeout: 120_000 });
  await snap(a.page, "bb-a-paid");
  // The builder approves the reproduction: the reproducer is paid.
  await b.page.getByRole("link", { name: "Journey: sample shop first run" }).first().click();
  await b.page.getByRole("main").getByRole("link", { name: /Review queue/ }).click();
  await b.page.locator("button.review-item").first().click();
  await b.page.getByRole("button", { name: "Approve and pay" }).click();
  await nav(r.page, "My payouts");
  await expect(r.page.locator("article.receipt-card").filter({ hasText: "Reproduce a bug" })).toBeVisible({ timeout: 120_000 });
  await snap(r.page, "bb-r-paid");
  await b.page.getByRole("link", { name: "Journey: sample shop first run" }).first().click();
  await b.page.getByRole("main").getByRole("link", { name: "Public report" }).first().click();
  await expect(b.page.getByRole("table").getByText("Rejected (Not reproducible), then approved on appeal")).toBeVisible({ timeout: 30_000 });
  await snap(b.page, "bb-report");
  await Promise.all([a.ctx.close(), r.ctx.close(), b.ctx.close()]);
}

/**
 * Play pass: a tester opens the app on three demo days (a day passes in 24 s on the demo clock), each open is
 * attested and paid automatically, and the completion bonus follows the last day.
 */
async function playPass(appPubkey: string) {
  const b = await builderSetup(appPubkey, { template: "Play 12-tester pass", testers: 1, prices: ["0.12"], times: ["3"] });
  const t = await joinCampaign(b.slug, "tester-play", "Play Tester");
  const start = t.page.getByRole("link", { name: "Start: Daily open" });
  for (let day = 1; day <= 3; day++) {
    // The next day unlocks on the demo clock; the task list says "come back tomorrow" until then.
    const t0 = Date.now();
    for (;;) {
      await nav(t.page, "Tasks");
      if (await start.waitFor({ state: "visible", timeout: 5000 }).then(() => true, () => false)) break;
      if (Date.now() - t0 > 90_000) throw new Error(`day ${day} never unlocked`);
      if (day > 1 && Date.now() - t0 < 4000) await snap(t.page, "pp-wait-next-day");
      await t.page.waitForTimeout(4000);
      await nav(t.page, "My payouts");
    }
    await start.click();
    await t.page.getByRole("button", { name: "Start this step" }).click();
    await t.page.getByRole("button", { name: "Run today's check" }).click();
    await expect(t.page.getByRole("button", { name: "Submit step" })).toBeEnabled({ timeout: 30_000 });
    await t.page.getByRole("button", { name: "Submit step" }).click();
    await expect(t.page.getByRole("heading", { name: "Paid" })).toBeVisible({ timeout: 60_000 });
    console.log(`  day ${day} paid`);
    if (day === 1) await snap(t.page, "pp-day1-paid");
  }
  await nav(t.page, "My payouts");
  await expect(t.page.locator("article.receipt-card").filter({ hasText: "Daily open" })).toHaveCount(3, { timeout: 60_000 });
  await expect(t.page.locator("article.receipt-card").filter({ hasText: "Completion bonus" })).toBeVisible({ timeout: 60_000 });
  await snap(t.page, "pp-earnings");
  await Promise.all([t.ctx.close(), b.ctx.close()]);
}

/**
 * Custodial wallet: this tester's wallet setup stops (the top-up is answered as if the hub could not open
 * channels), they switch to the custodial wallet, earn a first-run payout into it, then pay the app from it.
 */
async function custodial(appPubkey: string) {
  const b = await builderSetup(appPubkey);
  const { ctx, page } = await profile("tester-custodial");
  await page.route("**/api/me/sponsor", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: { code: "hub_out_of_funds", message: "Proba's hub cannot open new payment channels right now. Use the custodial wallet below, or try again later." } }) })
      : route.continue(),
  );
  await page.goto(`${BASE}/c/${b.slug}`);
  await page.getByRole("link", { name: "Join with a passkey" }).click();
  await page.getByLabel("Display name").fill("Custodial Tester");
  await page.getByRole("button", { name: "Create passkey and continue" }).click();
  await expect(page.getByRole("heading", { name: /You joined/ })).toBeVisible({ timeout: 60_000 });
  await nav(page, "Wallet");
  await expect(page.getByText("Setup stopped")).toBeVisible({ timeout: 120_000 });
  await page.getByRole("button", { name: "Use a custodial wallet" }).click();
  await expect(page.locator("a.wallet-chip.ready")).toBeVisible({ timeout: 30_000 });
  await page.unroute("**/api/me/sponsor");
  await snap(page, "cu-wallet");

  await nav(page, "Tasks");
  await page.getByRole("link", { name: "Start: First run" }).click();
  await page.getByRole("button", { name: "Start this step" }).click();
  await uploadClip(page, "first-run-66s.webm");
  await page.getByRole("button", { name: "Submit step" }).click();
  await expect(page.getByText(/Submitted for review|In review/).first()).toBeVisible({ timeout: 60_000 });
  await b.page.getByRole("main").getByRole("link", { name: /Review queue/ }).click();
  await b.page.locator("button.review-item").first().click();
  await b.page.getByRole("button", { name: "Approve and pay" }).click();
  await nav(page, "My payouts");
  await expect(page.locator("article.receipt-card").filter({ hasText: "First run" })).toBeVisible({ timeout: 90_000 });
  await nav(page, "Wallet");
  await expect(page.getByText("407 testnet CKB").first()).toBeVisible({ timeout: 30_000 });
  await snap(page, "cu-balance");

  // The payment step pays the app from the custodial balance.
  await nav(page, "Tasks");
  await page.getByRole("link", { name: "Start: Make a payment" }).click();
  await page.getByRole("button", { name: "Start this step" }).click();
  await page.getByRole("button", { name: "Get the app's invoice" }).click();
  await page.getByRole("button", { name: "Pay with my wallet" }).click({ timeout: 30_000 });
  await expect(page.getByText(/Paid\. The preimage proves the payment/)).toBeVisible({ timeout: 60_000 });
  await page.getByRole("button", { name: "Submit step" }).click();
  await expect(page.getByRole("heading", { name: "Paid" })).toBeVisible({ timeout: 90_000 });
  await snap(page, "cu-payment-paid");
  await Promise.all([ctx.close(), b.ctx.close()]);
}

/** Sign out and back in with the same passkey: the same wallet (node public key) comes back and unlocks. */
async function signInAgain() {
  const { ctx, page } = await profile("tester-signin");
  // The wallet's code is the largest download: on a slow line it takes a while, and nobody may be told to unlock meanwhile.
  await page.route(/browser-controller/, async (route) => {
    await new Promise((r) => setTimeout(r, 8000));
    await route.continue();
  });
  await page.goto(`${BASE}/signup?role=tester`);
  await page.getByLabel("Display name").fill("Returning Tester");
  await page.getByRole("button", { name: "Create passkey and continue" }).click();
  await expect(page.locator(".wallet-chip")).toContainText("Starting wallet", { timeout: 6000 });
  await snap(page, "si-loading");
  await waitWalletReady(page);
  const pubkey = async () => {
    await nav(page, "Wallet");
    return (await page.locator("dd").filter({ hasText: /^0[23][0-9a-f]{20}/ }).first().innerText({ timeout: 30_000 })).replace(/\s+/g, "");
  };
  const signOut = async () => {
    await page.getByRole("button", { name: "Returning Tester" }).click();
    await page.getByRole("menuitem", { name: "Sign out" }).click();
    await expect(page.getByRole("link", { name: "Sign in" }).first()).toBeVisible({ timeout: 30_000 });
  };
  const signIn = async () => {
    await page.getByRole("link", { name: "Sign in" }).first().click();
    await page.getByRole("button", { name: "Sign in with passkey" }).click();
  };
  const before = await pubkey();
  await signOut();
  await signIn();
  await waitWalletReady(page);
  if ((await pubkey()) !== before) throw new Error("wallet changed after sign-in");
  console.log("  same wallet after signing back in");
  await snap(page, "si-wallet");
  // Out again while the wallet is still starting, and straight back in: nothing may be left holding it.
  await signOut();
  for (const pause of [0, 400, 1500]) {
    await signIn();
    await expect(page.getByRole("button", { name: "Returning Tester" })).toBeVisible({ timeout: 30_000 });
    await page.waitForTimeout(pause);
    console.log(`  signs out ${pause} ms after signing in: ${(await page.locator(".wallet-chip").first().innerText()).replace(/\s+/g, " ")}`);
    await signOut();
  }
  await signIn();
  await waitWalletReady(page, 60_000);
  if ((await pubkey()) !== before) throw new Error("wallet changed after signing out in the middle");
  console.log("  same wallet after signing out while it was starting");
  await ctx.close();
}

/** An operator invite link: it makes an operator account once, then refuses a second use. */
async function operatorInvite(url: string) {
  const first = await profile("operator-invite");
  await first.page.goto(url);
  await expect(first.page.getByRole("heading", { name: "Set up your operator account" })).toBeVisible({ timeout: 30_000 });
  await snap(first.page, "op-invite");
  await first.page.getByLabel("Display name").fill("Proba Operator");
  await first.page.getByRole("button", { name: "Create passkey and continue" }).click();
  await expect(first.page.getByRole("heading", { name: "Operations" })).toBeVisible({ timeout: 30_000 });
  await nav(first.page, "Appeals");
  await expect(first.page.getByRole("heading", { name: "Appeals", exact: true })).toBeVisible();
  await snap(first.page, "op-appeals");
  const second = await profile("operator-invite-2");
  await second.page.goto(url);
  await second.page.getByLabel("Display name").fill("Someone Else");
  await second.page.getByRole("button", { name: "Create passkey and continue" }).click();
  await expect(second.page.getByText("This operator invite was used or has expired")).toBeVisible({ timeout: 30_000 });
  await snap(second.page, "op-invite-used");
  await Promise.all([first.ctx.close(), second.ctx.close()]);
}

/** A channel's state on the local hub (JSON-RPC on 127.0.0.1), for checks no screen shows. */
async function hubChannelStates(peerPubkey: string): Promise<string[]> {
  const url = process.env.PROBA_HUB_RPC ?? "http://127.0.0.1:42020";
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "list_channels", params: [{ pubkey: peerPubkey, include_closed: true }] }) });
  const { result } = (await res.json()) as { result: { channels: Array<{ state: { state_name: string } }> } };
  return result.channels.map((c) => c.state.state_name);
}

/**
 * The tester's page reloads (their wallet locks until a passkey touch) at the moment the builder approves, and they
 * stay away longer than fnn's 30 s peer-response window. The hub must not start a payment to a wallet that is going
 * away (fnn force-closes a channel whose peer leaves a payment unacknowledged for 30 s); the payout waits and lands
 * once the tester is back, over the same channel.
 */
async function reloadDuringPayout(appPubkey: string) {
  const b = await builderSetup(appPubkey);
  const t = await testerFirstRun(b.slug);
  await nav(t.page, "Wallet");
  const key = t.page.locator("dd").filter({ hasText: /^0[23][0-9a-f]{20}/ }).first();
  const pubkey = (await key.innerText()).replace(/\s+/g, "");
  console.log(`  tester node ${pubkey.slice(0, 16)}..., channels ${JSON.stringify(await hubChannelStates(pubkey))}`);
  await b.page.getByRole("main").getByRole("link", { name: /Review queue/ }).click();
  await b.page.locator("button.review-item").first().click();
  // The race: the tester's page stops answering as the approval lands. By default Chrome freezes it, as it does a
  // background tab or a page in its back-forward cache: the node's socket stays open, so the hub still lists the peer.
  const race = process.env.PROBA_RACE ?? "freeze";
  const cdp = await t.ctx.newCDPSession(t.page);
  if (race === "freeze") await cdp.send("Page.setWebLifecycleState", { state: "frozen" });
  else void (race === "reload" ? t.page.reload() : t.page.goto(`${BASE}/earnings`)).catch(() => undefined);
  await b.page.getByRole("button", { name: "Approve and pay" }).click();
  await expect(b.page.getByText(/Approved/).first()).toBeVisible({ timeout: 30_000 });
  console.log(`  approved while the tester's page ${race === "freeze" ? "was frozen" : "went away"}; it stays so for 75 s`);
  await b.page.waitForTimeout(75_000);
  const after = await hubChannelStates(pubkey);
  console.log(`  hub channels to the tester after 75 s away: ${JSON.stringify(after)}`);
  if (!after.includes("ChannelReady")) throw new Error(`the hub closed the tester's channel: ${JSON.stringify(after)}`);
  // Back: the page resumes (or, after a reload, one passkey touch unlocks the wallet), and the payout lands.
  if (race === "freeze") await cdp.send("Page.setWebLifecycleState", { state: "active" });
  else await t.page.waitForLoadState().catch(() => undefined);
  await waitWalletReady(t.page);
  await nav(t.page, "My payouts");
  await expect(t.page.locator("article.receipt-card").filter({ hasText: "First run" })).toBeVisible({ timeout: 120_000 });
  console.log(`  paid after the tester came back; hub channels ${JSON.stringify(await hubChannelStates(pubkey))}`);
  await snap(t.page, "rp-paid");
  await Promise.all([t.ctx.close(), b.ctx.close()]);
}

/** The hub closes a wallet's channel alone, as fnn does to one whose peer went silent with a payment in flight. */
async function hubForceCloses(pubkey: string): Promise<string[]> {
  const { channels } = await rpc<{ channels: Array<{ channel_id: string; state: { state_name: string } }> }>("hub", "list_channels", { pubkey });
  const ids = channels.filter((x) => /^channel_?ready$/i.test(x.state.state_name)).map((x) => x.channel_id);
  if (ids.length === 0) throw new Error("the hub has no ready channel with this wallet");
  for (const channel_id of ids) await rpc("hub", "shutdown_channel", { channel_id, force: true });
  return ids;
}

/**
 * Puts a journey's own browser to sleep, every process of it, as a closed laptop lid does: its connections stay open
 * and nobody answers. Gives the function that wakes it up again.
 */
function sleepBrowser(profileName: string): () => void {
  const rows = execFileSync("ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8" }).split("\n").flatMap((l) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l);
    return m ? [{ pid: Number(m[1]), parent: Number(m[2]), command: m[3]! }] : [];
  });
  const mine = new Set(rows.filter((r) => r.command.includes(`--user-data-dir=${path.join(OUT, `profile-${profileName}`)}`)).map((r) => r.pid));
  if (mine.size === 0) throw new Error(`no browser runs the profile ${profileName}`);
  for (let grew = true; grew; ) {
    grew = false;
    for (const r of rows) if (mine.has(r.parent) && !mine.has(r.pid)) grew = !!mine.add(r.pid);
  }
  for (const pid of mine) process.kill(pid, "SIGSTOP");
  const wake = () => {
    for (const pid of mine) {
      try {
        process.kill(pid, "SIGCONT");
      } catch {
        // A helper that ended meanwhile.
      }
    }
  };
  process.once("exit", wake);
  return wake;
}

/** Wait until the hub has closed this wallet's channel by itself; gives the closed channels' ids. */
async function hubGivesUp(pubkey: string, waitMs: number): Promise<string[]> {
  for (const until = Date.now() + waitMs; Date.now() < until; ) {
    const { channels } = await rpc<{ channels: Array<{ channel_id: string }> }>("hub", "list_channels", { pubkey });
    if (channels.length === 0) {
      const all = await rpc<{ channels: Array<{ channel_id: string }> }>("hub", "list_channels", { pubkey, include_closed: true });
      return all.channels.map((x) => x.channel_id);
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error("the hub kept the channel open");
}

/** This wallet's public key, from its Wallet page. */
async function walletPubkey(page: Page): Promise<string> {
  await nav(page, "Wallet");
  return (await page.locator("dd").filter({ hasText: /^0[23][0-9a-f]{20}/ }).first().innerText()).replace(/\s+/g, "");
}

/**
 * The hub closes a tester's channel while their page is open. The page has to say so, open a new channel by itself
 * (nothing to press), and be paid for a step approved meanwhile; the old channel's balance comes back when Fiber's delay
 * of one epoch is over (about four hours; PROBA_WAIT_CLAIM=1 waits for it).
 */
async function closedChannel(frozen: boolean) {
  const who = frozen ? "closed-channel-frozen" : "closed-channel";
  const step = (title: string) => ({
    kind: "custom",
    title,
    instructions: "Open the shop and look around.",
    priceUsd: 0.1,
    maxPerTester: 1,
    custom: { doneRule: "The answer names one thing on the first screen.", proofs: [{ id: "p1", type: "text", label: "What did you see first?", format: "free" }], review: "builder", claimWindowS: 7200, reviewWindowS: 86_400, device: "any", daily: false },
  });
  const c = await labCampaign({ template: "custom", title: "Journey: a closed channel", durationDays: 3, demoClock: false, testers: 1, steps: ["First shelf", "Second shelf"].map(step) });
  const { ctx, page } = await joinCampaign(c.slug, who, "Closed Channel Cleo");
  const handIn = async (title: string) => {
    await nav(page, "Tasks");
    await page.getByRole("link", { name: `Start: ${title}` }).click();
    await page.getByRole("button", { name: "Start this step" }).click();
    await page.getByRole("textbox", { name: "Your answer" }).fill(`${title}: three candles and a plate.`);
    await page.getByRole("button", { name: "Submit step" }).click();
    await expect(page.getByText(/Submitted for review|In review/).first()).toBeVisible({ timeout: 60_000 });
  };
  const approve = async () => {
    const { submissions } = await c.builder.call<{ submissions: Array<{ id: string; status: string }> }>("GET", `/api/campaigns/${c.id}/review-queue`);
    for (const s of submissions.filter((x) => x.status === "pending_review")) await c.builder.call("POST", `/api/submissions/${s.id}/approve`, {});
  };
  const receipt = (title: string) => page.locator("article.receipt-card").filter({ hasText: title });
  await handIn("First shelf");
  await approve();
  await nav(page, "My payouts");
  await expect(receipt("First shelf")).toBeVisible({ timeout: 60_000 });
  const pubkey = await walletPubkey(page);
  await handIn("Second shelf");
  await nav(page, "Wallet");
  await snap(page, "cc-before");

  let closed: string | undefined;
  if (frozen) {
    const wake = sleepBrowser(who);
    const asleep = Date.now();
    await approve();
    try {
      [closed] = await hubGivesUp(pubkey, 180_000);
    } finally {
      wake();
    }
    console.log(`  the browser slept; the hub closed channel ${closed!.slice(0, 14)}... by itself after ${Math.round((Date.now() - asleep) / 1000)} s, then the browser woke up`);
  } else {
    [closed] = await hubForceCloses(pubkey);
    console.log(`  the hub closed channel ${closed!.slice(0, 14)}... with the page open`);
  }
  const t0 = Date.now();
  const at = () => `${Math.round((Date.now() - t0) / 1000)} s`;
  if (!frozen) await approve();
  const chip = page.locator("a.wallet-chip");
  await expect(chip).not.toHaveClass(/\bready\b/, { timeout: Number(process.env.PROBA_NOTICE_MS ?? 45_000) });
  console.log(`  ${at()}: the page says "${(await chip.innerText()).replace(/\s+/g, " ")}"`);
  await expect(page.getByText("Your payment channel closed").first()).toBeVisible();
  await snap(page, "cc-noticed");
  await expect(chip).toHaveClass(/\bready\b/, { timeout: 480_000 });
  console.log(`  ${at()}: a new channel is ready, nothing was pressed`);
  await expect(page.getByText(/on its way back/).first()).toBeVisible({ timeout: 15_000 });
  await snap(page, "cc-ready-again");
  await nav(page, "My payouts");
  if (frozen) {
    await expect(page.getByText(/This was on its way when the payment channel closed/)).toBeVisible({ timeout: 30_000 });
    await expect(receipt("Second shelf")).toHaveCount(0);
    console.log(`  ${at()}: the payout caught in the old channel says so`);
    await snap(page, "cc-caught");
  } else {
    await expect(receipt("Second shelf")).toBeVisible({ timeout: 90_000 });
    console.log(`  ${at()}: the step approved meanwhile is paid over the new channel`);
    await snap(page, "cc-paid");
  }
  // Reloading must not forget the balance that is still on its way.
  await page.reload();
  await waitWalletReady(page);
  await nav(page, "Wallet");
  await expect(page.getByText(/on its way back/).first()).toBeVisible({ timeout: 60_000 });
  if (!frozen) await c.builder.call("POST", `/api/campaigns/${c.id}/close`, {});
  if (process.env.PROBA_WAIT_CLAIM === "1") {
    const address = await walletAddress(page);
    const before = await onChainCkb(address);
    await expect(page.getByRole("link", { name: /view the claim/ })).toBeVisible({ timeout: 10 * 3600_000 });
    await expect.poll(() => onChainCkb(address), { timeout: 300_000, intervals: [10_000] }).toBeGreaterThan(before);
    console.log(`  ${at()}: the old balance came back by itself: ${before} CKB on chain before, ${await onChainCkb(address)} CKB after`);
    await snap(page, "cc-claimed");
    if (frozen) {
      await nav(page, "My payouts");
      await expect(receipt("Second shelf")).toBeVisible({ timeout: 3600_000 });
      console.log(`  ${at()}: the caught payout is paid again over the new channel`);
      await snap(page, "cc-paid-again");
      await c.builder.call("POST", `/api/campaigns/${c.id}/close`, {});
    }
  }
  await ctx.close();
}

/** Hand in a step that asks for one line of text. */
async function answerStep(page: Page, title: string) {
  await nav(page, "Tasks");
  await page.getByRole("link", { name: `Start: ${title}` }).click();
  await page.getByRole("button", { name: "Start this step" }).click();
  await page.getByRole("textbox", { name: "Your answer" }).fill(`${title}: three candles and a plate.`);
  await page.getByRole("button", { name: "Submit step" }).click();
  await expect(page.getByText(/Submitted for review|In review/).first()).toBeVisible({ timeout: 60_000 });
}

/**
 * Mainnet's rules, where nobody gets free CKB. A builder's own deposit funds three tranches; a tester's first approved
 * step brings their deposit and channel. Then the hub closes the tester's channel, and the next approved step opens a
 * new one; then the builder's, with tranches locked in it, and the builder's wallet waits for its own balance.
 */
async function closedMainnet() {
  const from = process.env.PROBA_DEPOSIT_FROM ?? "merchant";
  const titles = ["First shelf", "Second shelf", "Third shelf"];
  // Where the tester cashes out to at the end. Not the hub's address: its own balance moves all the time.
  const outside = roleAddress("merchant");
  const b = await profile("closed-builder");
  await b.page.goto(`${BASE}/signup?role=builder`);
  await b.page.getByLabel("Display name").fill("Closed Channel Bo");
  await b.page.getByRole("button", { name: "Create passkey and continue" }).click();
  await expect(b.page.getByRole("heading", { name: "Pick a template" })).toBeVisible({ timeout: 60_000 });
  const call = async <T>(method: string, url: string, data?: unknown): Promise<T> => {
    const r = await b.page.request.fetch(`${BASE}${url}`, { method, headers: { origin: new URL(BASE).origin }, ...(data === undefined ? {} : { data }) });
    if (!r.ok()) throw new Error(`${method} ${url}: ${r.status()} ${await r.text()}`);
    return (await r.json()) as T;
  };
  const c = await call<{ id: string }>("POST", "/api/campaigns", {
    template: "custom",
    title: "Journey: a closed channel, real money rules",
    appUrl: `${BASE}/sample-shop.html`,
    durationDays: 3,
    demoClock: false,
    testers: 1,
    // About 326 CKB each at the reference rate: one approved step covers a tester's 262 CKB deposit.
    steps: titles.map((title) => ({
      kind: "custom",
      title,
      instructions: "Open the shop and look around.",
      priceUsd: 0.4,
      maxPerTester: 1,
      custom: { doneRule: "The answer names one thing on the first screen.", proofs: [{ id: "p1", type: "text", label: "What did you see first?", format: "free" }], review: "builder", claimWindowS: 7200, reviewWindowS: 86_400, device: "any", daily: false },
    })),
  });
  await call("POST", `/api/campaigns/${c.id}/tranches`, {});
  await b.page.goto(`${BASE}/build/${c.id}/fund`);
  const locked = b.page.locator("button.wallet-chip.locked");
  if (await locked.waitFor({ state: "visible", timeout: 10_000 }).then(() => true, () => false)) await locked.click();
  await expect(b.page.getByText("Send CKB to your wallet to open its channel")).toBeVisible({ timeout: 300_000 });
  const asked = await askedCkb(b.page);
  sendCkb(from, await walletAddress(b.page), asked);
  console.log(`  builder: ${asked} CKB asked for and sent`);
  const fund = b.page.getByRole("button", { name: "Fund with my wallet" });
  await expect(fund).toBeEnabled({ timeout: 480_000 });
  await fund.click();
  await expect(b.page.getByText("Locked, not sent").first()).toBeVisible({ timeout: 120_000 });
  let tranches: Array<{ status: string }> = [];
  for (let i = 0; i < 60 && (tranches.length === 0 || tranches.some((t) => t.status !== "received")); i++) {
    await sleep(2000);
    ({ tranches } = await call<{ tranches: Array<{ status: string }> }>("POST", `/api/campaigns/${c.id}/tranches/check`, {}));
  }
  const { slug } = await call<{ slug: string }>("POST", `/api/campaigns/${c.id}/publish`, { policyAttested: true });
  console.log(`  builder: live at /c/${slug} with ${tranches.map((t) => t.status).join(", ")}`);

  const approve = async () => {
    const { submissions } = await call<{ submissions: Array<{ id: string; status: string }> }>("GET", `/api/campaigns/${c.id}/review-queue`);
    for (const s of submissions.filter((x) => x.status === "pending_review")) await call("POST", `/api/submissions/${s.id}/approve`, {});
  };
  const { ctx, page } = await joinCampaign(slug, "closed-tester", "Closed Channel Cleo", false);
  const receipt = (title: string) => page.locator("article.receipt-card").filter({ hasText: title });
  const chip = page.locator("a.wallet-chip");
  await answerStep(page, titles[0]!);
  await approve();
  await nav(page, "My payouts");
  await expect(receipt(titles[0]!)).toBeVisible({ timeout: 480_000 });
  const pubkey = await walletPubkey(page);
  const builderPubkey = await walletPubkey(b.page);
  let t0 = Date.now();
  const at = () => `${Math.round((Date.now() - t0) / 1000)} s`;

  await hubForceCloses(pubkey);
  console.log("  the hub closed the tester's channel with the page open");
  await expect(chip).toContainText("Balance on its way back", { timeout: 45_000 });
  await nav(page, "Wallet");
  await expect(page.getByText(/it opens without waiting/)).toBeVisible({ timeout: 15_000 });
  console.log(`  ${at()}: the tester reads that the balance comes back, and how to go on sooner`);
  await snap(page, "cm-tester-restoring");
  await answerStep(page, titles[1]!);
  t0 = Date.now();
  await approve();
  await expect(chip).toHaveClass(/\bready\b/, { timeout: 480_000 });
  await nav(page, "My payouts");
  await expect(receipt(titles[1]!)).toBeVisible({ timeout: 120_000 });
  console.log(`  ${at()} after the next approval: a deposit from those earnings, a new channel, and the rest paid over it`);
  await snap(page, "cm-tester-paid");

  await answerStep(page, titles[2]!);
  t0 = Date.now();
  await hubForceCloses(builderPubkey);
  console.log("  the hub closed the builder's channel with the page open and tranches locked in it");
  const builderChip = b.page.locator("a.wallet-chip");
  await expect(builderChip).toContainText("Balance on its way back", { timeout: 45_000 });
  await nav(b.page, "Wallet");
  await expect(b.page.getByText(/send at least 1,000 CKB to your wallet's address/)).toBeVisible({ timeout: 15_000 });
  await expect(b.page.getByText(/326(\.\d+)? (testnet )?CKB locked in tranches\. Testers are still paid from those/)).toBeVisible();
  await snap(b.page, "cm-builder-restoring");
  await b.page.goto(`${BASE}/build/${c.id}/fund`);
  if (await locked.waitFor({ state: "visible", timeout: 10_000 }).then(() => true, () => false)) await locked.click();
  await expect(builderChip).toContainText("Balance on its way back", { timeout: 120_000 });
  await expect(b.page.getByText(/Its channel closed\. Testers are still paid from it/)).toBeVisible();
  await snap(b.page, "cm-builder-budget");
  console.log(`  ${at()}: the builder's wallet waits for its balance, also after a reload`);
  await approve();
  await nav(page, "My payouts");
  await expect(receipt(titles[2]!)).toBeVisible({ timeout: 120_000 });
  console.log(`  ${at()}: a step approved after that is still paid, from the tranches the hub holds`);
  await expect(b.page.getByText("Collecting a tranche on chain")).toBeVisible({ timeout: 60_000 });
  await snap(b.page, "cm-builder-collecting");
  await call("POST", `/api/campaigns/${c.id}/close`, {});

  if (process.env.PROBA_WAIT_CLAIM === "1") {
    await expect.poll(async () => (await call<{ tranches: Array<{ status: string }> }>("POST", `/api/campaigns/${c.id}/tranches/check`, {})).tranches.map((t) => t.status).join(), { timeout: 4 * 3600_000, intervals: [60_000] }).toBe("settled,settled,settled");
    console.log(`  ${at()}: the hub has collected the last tranche on chain`);
    await nav(page, "Wallet");
    await expect(page.getByRole("link", { name: /view the claim/ })).toBeVisible({ timeout: 10 * 3600_000 });
    const claimTx = async (p: Page) => ((await p.getByRole("link", { name: /view the claim/ }).first().getAttribute("href")) ?? "").split("/").pop();
    console.log(`  ${at()}: the tester's old balance is back: ${await claimTx(page)}`);
    const before = await onChainCkb(outside);
    await page.getByLabel("Your CKB address").fill(outside);
    await expect(page.getByText(/at your wallet's address, to an exchange/)).toBeVisible({ timeout: 60_000 });
    await snap(page, "cm-tester-back");
    await page.getByRole("button", { name: "Cash out", exact: true }).click();
    await page.getByRole("button", { name: "Close channel and send" }).click();
    await expect(page.getByText(/^Cashed out/).first()).toBeVisible({ timeout: 120_000 });
    await expect.poll(() => onChainCkb(outside), { timeout: 300_000, intervals: [10_000] }).toBeGreaterThan(before + 400);
    console.log(`  ${at()}: cashed out, channel and old balance: ${before} CKB outside before, ${await onChainCkb(outside)} CKB after`);
    await snap(page, "cm-tester-cashed-out");

    await nav(b.page, "Wallet");
    await expect(b.page.getByRole("link", { name: /view the claim/ }).first()).toBeVisible({ timeout: 10 * 3600_000 });
    console.log(`  ${at()}: the builder's old balance is back (${await claimTx(b.page)}); the wallet says "${(await b.page.locator(".wallet-chip").first().innerText()).replace(/\s+/g, " ")}"`);
    await snap(b.page, "cm-builder-back");
  }
  await ctx.close();
  await b.ctx.close();
}

/** What lies at a wallet's own address goes out to another one, with no channel: all of it but the network fee, and no more. */
async function cashOutOnChain() {
  const outside = roleAddress("merchant");
  const { ctx, page } = await profile("tester-cash-out");
  await page.goto(`${BASE}/signup?role=tester`);
  await page.getByLabel("Display name").fill("Cash Out Tester");
  await page.getByRole("button", { name: "Create passkey and continue" }).click();
  await waitWalletReady(page);
  await nav(page, "Wallet");
  const wallet = await walletAddress(page);
  // Too little for a channel, so the wallet leaves it where it is.
  sendCkb("merchant", wallet, 150);
  await page.getByLabel("Your CKB address").fill(outside, { timeout: 180_000 });
  await expect(page.getByText(/lies at your wallet's own address/)).toBeVisible();
  const before = await onChainCkb(outside);
  await snap(page, "co-before");
  await page.getByRole("button", { name: "Cash out", exact: true }).click();
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByText(/^Cashed out/).first()).toBeVisible({ timeout: 60_000 });
  await expect.poll(() => onChainCkb(outside), { timeout: 300_000, intervals: [5000] }).toBeGreaterThan(before + 149);
  const [there, left] = [await onChainCkb(outside), await onChainCkb(wallet)];
  console.log(`  cashed out: ${before} CKB outside before, ${there} CKB after, ${left} CKB left at the wallet's address`);
  if (there > before + 150 || left !== 0) throw new Error("the cash-out did not send exactly what was there");
  // The network's index needs a moment: the page must not offer the same CKB again meanwhile.
  await page.waitForTimeout(45_000);
  await expect(page.getByText(/lies at your wallet's own address/)).toHaveCount(0);
  await snap(page, "co-after");
  await ctx.close();
}

const [mode, arg] = process.argv.slice(2);
/**
 * An app that sells through its own Fiber node: the tester pastes the app's invoice, sees what is wrong with a bad
 * one, pays the first from the Proba wallet and proves the second, paid from another wallet, with its preimage.
 */
async function partnerPay() {
  const c = await labCampaign({
    title: "Journey: partner app checkout",
    appNodePubkey: await nodePubkey("partner"),
    steps: [{ kind: "make_payment", title: "Buy one play", instructions: "Pay for one play in the app.", priceUsd: 0.5, maxPerTester: 2 }],
  });
  const { ctx, page } = await joinCampaign(c.slug, "partner", "Partner Tester");
  const field = page.getByLabel("The app's invoice");
  /** Starts the step and returns the code the app finds in its own address. */
  const start = async () => {
    await nav(page, "Tasks");
    await page.getByRole("link", { name: "Start: Buy one play" }).click();
    await page.getByRole("button", { name: "Start this step" }).click();
    await expect(field).toBeVisible();
    await expect(page.getByRole("button", { name: "Get the app's invoice" })).toHaveCount(0);
    return new URL((await page.getByRole("link", { name: "Open the app" }).first().getAttribute("href"))!).searchParams.get("proba")!;
  };
  let code = await start();
  await field.fill("not an invoice");
  await expect(page.getByText(/That is not a Fiber invoice/)).toBeVisible();
  await field.fill(await appInvoice("merchant", 3));
  await expect(page.getByText(/not issued by the app under test/)).toBeVisible();
  await field.fill(await appInvoice("partner", 3));
  await expect(page.getByText(/does not carry your code/)).toBeVisible();
  await snap(page, "pp-wrong-app");
  await field.fill(await appInvoice("partner", 3, `One play, ${code}`));
  await expect(page.getByText("3 testnet CKB")).toBeVisible();
  await snap(page, "pp-invoice-checked");
  await page.getByRole("button", { name: "Pay with my wallet" }).click();
  await expect(page.getByText(/Paid\. The preimage proves the payment/)).toBeVisible({ timeout: 60_000 });
  await page.getByRole("button", { name: "Submit step" }).click();
  await expect(page.getByRole("heading", { name: "Paid" })).toBeVisible({ timeout: 60_000 });
  await snap(page, "pp-paid-from-wallet");
  console.log("  invoice pasted and paid from the Proba wallet");

  code = await start();
  const invoice = await appInvoice("partner", 2, `One play, ${code}`);
  await field.fill(invoice);
  await expect(page.getByText("2 testnet CKB")).toBeVisible();
  const preimage = await payFrom("builder", invoice);
  await page.getByLabel("Preimage").fill(`00${preimage.slice(4)}`);
  await page.getByRole("button", { name: "Check the payment" }).click();
  await expect(page.getByText(/The preimage does not match this invoice/)).toBeVisible();
  await page.getByLabel("Preimage").fill(preimage);
  await page.getByRole("button", { name: "Check the payment" }).click();
  await expect(page.getByText(/Paid\. The preimage proves the payment/)).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "Submit step" }).click();
  await expect(page.getByRole("heading", { name: "Paid" })).toBeVisible({ timeout: 60_000 });
  await snap(page, "pp-paid-in-app");
  console.log("  paid in the app, proven by the pasted preimage");
  await ctx.close();
  await c.builder.call("POST", `/api/campaigns/${c.id}/close`, {});
}

/** A signed-in lab account in a browser of its own, for the people whose wallet is not part of the journey. */
async function labPage(user: LabUser, name: string, opts: { push?: boolean } = {}) {
  const p = await profile(name, opts);
  const [key, value] = user.cookie.split(/=(.*)/s);
  await p.ctx.addCookies([{ name: key!, value: value!, url: BASE }]);
  return p;
}

/**
 * A campaign written from scratch: the builder's own three steps, set up in the editor. A tester records and writes
 * a number (rejected, appealed, overturned by the operator), gets a single-use code wrong and then right (paid with
 * nobody looking), and pays the app's own invoice carrying their code and hands in a link (approved by the builder).
 */
async function custom() {
  const lab = await LabUser.login("builder");
  const b = await labPage(lab, "custom-builder");
  const page = b.page;
  await page.goto(`${BASE}/build/new`);
  await page.getByRole("link", { name: "Start from scratch" }).click();
  await page.getByLabel("Campaign title").fill("Journey: three steps of our own");
  await page.getByLabel("App address").fill(`${BASE}/sample-shop.html`);
  await page.getByLabel("How many testers").fill("1");
  await page.getByLabel("How many days it runs").fill("2");

  const step = (n: number) => page.locator("article.step-card").nth(n);
  const write = async (n: number, title: string, instructions: string, done: string, price: string) => {
    await step(n).getByLabel("Step title").fill(title);
    await step(n).getByLabel("Instructions for testers").fill(instructions);
    await step(n).getByLabel("What counts as done").fill(done);
    await step(n).getByLabel("Pay per approved step").fill(price);
  };
  await write(0, "Finish one order", "Buy anything in the shop and stay on the receipt.", "The recording shows the receipt, and the total you write matches it.", "0.10");
  await step(0).getByLabel("Shortest, in seconds").fill("10");
  await step(0).getByLabel("Longest, in seconds").fill("30");
  await step(0).getByRole("button", { name: "Add another proof" }).click();
  await step(0).getByLabel("Proof 2", { exact: true }).selectOption("text");
  await step(0).getByLabel("What to ask for").nth(1).fill("The total on the receipt");
  await step(0).getByLabel("Kind of answer").selectOption("number");

  const add = async () => {
    await page.getByLabel("Step type to add").selectOption("custom");
    await page.getByRole("button", { name: "Add step" }).click();
  };
  const code = `SHOP-${randomUUID().slice(0, 8).toUpperCase()}`;
  await add();
  await write(1, "Find the hidden code", "Open the page of offers. The code is at the bottom.", "The code comes from the page of offers.", "0.05");
  await step(1).getByLabel("Proof 1", { exact: true }).selectOption("text");
  await step(1).getByLabel("Kind of answer").selectOption("codes");
  await step(1).getByLabel("Your codes, one per line").fill(code);
  await step(1).getByText("Proba alone").click();

  await add();
  await write(2, "Pay and share the order page", "Pay for one play and paste the address of your order page.", "The payment reached the app and the order page is public.", "0.10");
  await step(2).getByLabel("Proof 1", { exact: true }).selectOption("payment");
  await step(2).getByLabel("Smallest payment, in CKB").fill("2");
  await step(2).getByRole("button", { name: "Add another proof" }).click();
  await step(2).getByLabel("Proof 2", { exact: true }).selectOption("link");
  await step(2).getByText("Proba, then you").click();
  await page.getByLabel("App's Fiber node public key").fill(await nodePubkey("partner"));
  await snap(page, "cu-b-editor");
  await page.getByRole("button", { name: "Save and fund" }).click();
  await expect(page.getByRole("heading", { name: "Lock the budget" })).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: /Create \d+ hold invoices?/ }).click();
  await expect(page.getByText("Waiting for payment").first()).toBeVisible({ timeout: 30_000 });
  const id = new URL(page.url()).pathname.split("/")[2]!;
  await fundHolds(lab, id);
  await expect(page.getByText("Locked, not sent").first()).toBeVisible({ timeout: 60_000 });
  await page.getByRole("checkbox").check();
  await page.getByRole("button", { name: "Publish campaign" }).click();
  await expect(page.getByRole("heading", { name: "Your campaign is live" })).toBeVisible({ timeout: 30_000 });
  const slug = (await page.locator(".share-url").innerText()).replace(/^.*\/c\//, "").trim();
  console.log(`  campaign from scratch live: /c/${slug}`);

  const { ctx, page: tp } = await joinCampaign(slug, "custom-tester", "Custom Tester");
  const start = async (title: string) => {
    await nav(tp, "Tasks");
    await tp.getByRole("link", { name: `Start: ${title}` }).click();
    await tp.getByRole("button", { name: "Start this step" }).click();
    await expect(tp.locator(".session-code").first()).toBeVisible();
    return (await tp.locator(".code-strip .session-code").innerText()).trim();
  };
  const submit = tp.getByRole("button", { name: "Submit step" });
  const answer = tp.getByRole("textbox", { name: "Your answer" });
  const link = tp.getByRole("textbox", { name: "Link" });
  const receipt = (title: string) => tp.locator("article.receipt-card").filter({ hasText: title });

  // A code that is wrong costs one of five tries; the right one pays with nobody looking.
  await start("Find the hidden code");
  await answer.fill("SHOP-00000000");
  await submit.click();
  await expect(tp.getByText(/You have 4 tries left/).first()).toBeVisible({ timeout: 30_000 });
  await snap(tp, "cu-t-wrong-code");
  await answer.fill(` ${code.toLowerCase()} `);
  await submit.click();
  await expect(tp.getByRole("heading", { name: "Paid" })).toBeVisible({ timeout: 60_000 });
  console.log("  single-use code: wrong once, then paid");

  // Two proofs for one step; the page keeps them over a reload.
  await start("Finish one order");
  await answer.fill("three");
  await answer.blur();
  await expect(tp.getByText("This answer has to be a number.")).toBeVisible();
  await answer.fill("1840");
  await chooseUpload(tp);
  await tp.locator("input[type=file]").setInputFiles(freshRecording("bug-12s.webm"));
  await tp.getByRole("button", { name: "Upload recording" }).click({ timeout: 30_000 });
  await expect(submit).toBeEnabled({ timeout: 120_000 });
  await tp.reload();
  await waitWalletReady(tp);
  await expect(submit).toBeEnabled({ timeout: 30_000 });
  await expect(answer).toHaveValue("1840");
  await tp.getByLabel("Note for the builder").fill("The shop was quick.");
  await snap(tp, "cu-t-two-proofs");
  await submit.click();
  await expect(tp.getByText(/Submitted for review|In review/).first()).toBeVisible({ timeout: 60_000 });

  await page.goto(`${BASE}/build/${id}/review`);
  await page.locator("button.review-item").first().click();
  await expect(page.getByText("1840")).toBeVisible();
  await expect(page.getByText("The shop was quick.")).toBeVisible();
  await expect.poll(() => page.locator("video").evaluate((v: HTMLVideoElement) => v.readyState), { timeout: 30_000 }).toBeGreaterThan(0);
  await snap(page, "cu-b-review");
  await page.getByLabel("Reject with a reason").selectOption("step_not_completed");
  await page.getByLabel("Note to the tester").fill("I cannot see the receipt.");
  await page.getByRole("button", { name: "Reject", exact: true }).click();
  await expect(page.getByText(/Rejected/).first()).toBeVisible({ timeout: 30_000 });
  await nav(tp, "Submissions");
  await tp.getByRole("button", { name: "Appeal this decision" }).click({ timeout: 60_000 });
  await tp.getByLabel("Why should this be approved?").fill("The receipt is on screen from second eight.");
  await tp.getByRole("button", { name: "Send appeal" }).click();
  await expect(tp.getByText(/Appeal open\./).first()).toBeVisible({ timeout: 30_000 });
  const op = await labPage(await LabUser.login("operator"), "custom-operator");
  await op.page.goto(`${BASE}/ops/appeals`);
  await op.page.locator("button.review-item").filter({ hasText: "Custom Tester" }).first().click({ timeout: 20_000 });
  await expect(op.page.getByText("The receipt is on screen from second eight.")).toBeVisible();
  await expect(op.page.getByText("The recording shows the receipt, and the total you write matches it.")).toBeVisible();
  await snap(op.page, "cu-o-appeal");
  await op.page.getByRole("button", { name: "Overturn and pay" }).click();
  await op.ctx.close();
  await nav(tp, "My payouts");
  await expect(receipt("Finish one order")).toBeVisible({ timeout: 60_000 });
  console.log("  recording and number: rejected, appealed, overturned, paid");

  // The app's own invoice has to carry this tester's code and reach the smallest amount.
  const mine = await start("Pay and share the order page");
  const href = await tp.getByRole("link", { name: "Open the app" }).first().getAttribute("href");
  expect(new URL(href!, BASE).searchParams.get("proba")).toBe(mine);
  const field = tp.getByLabel("The app's invoice");
  await field.fill(await appInvoice("partner", 3, "One play"));
  await expect(tp.getByText(`This invoice does not carry your code ${mine}.`)).toBeVisible();
  await expect(tp.getByRole("button", { name: "Pay with my wallet" })).toHaveCount(0);
  await snap(tp, "cu-t-invoice-without-code");
  await field.fill(await appInvoice("partner", 1, `One play ${mine}`));
  await expect(tp.getByText(/The step asks for a payment of 2(\.00)? CKB or more/)).toBeVisible();
  await field.fill(await appInvoice("partner", 3, `One play, ${mine.toLowerCase()}`));
  await expect(tp.getByText("3 testnet CKB").first()).toBeVisible();
  await tp.getByRole("button", { name: "Pay with my wallet" }).click();
  await expect(tp.getByText(/Paid\. The preimage proves the payment/)).toBeVisible({ timeout: 60_000 });
  await link.fill("shop.example/orders/12");
  await expect(submit).toBeDisabled();
  await link.fill("https://shop.example/orders/12");
  await submit.click();
  await expect(tp.getByText(/Submitted for review|In review/).first()).toBeVisible({ timeout: 60_000 });
  await page.goto(`${BASE}/build/${id}/review`);
  await page.locator("button.review-item").first().click();
  await expect(page.getByRole("link", { name: "Open shop.example" })).toHaveAttribute("rel", /noreferrer/);
  await snap(page, "cu-b-review-payment");
  await page.getByRole("button", { name: "Approve and pay" }).click();
  await nav(tp, "My payouts");
  await expect(receipt("Pay and share the order page")).toBeVisible({ timeout: 60_000 });
  await snap(tp, "cu-t-three-receipts");
  console.log("  payment with the tester's code and a link: approved and paid");
  await page.goto(`${BASE}/r/${slug}`);
  await expect(page.getByRole("table")).toBeVisible({ timeout: 30_000 });
  await snap(page, "cu-public-report");
  await lab.call("POST", `/api/campaigns/${id}/close`, {});
  await ctx.close();
  await b.ctx.close();
}

/** The sample app a builder can copy from (examples/partner-app), run as its own server with the campaign's key. */
async function partnerApp(env: Record<string, string>): Promise<{ url: string; stop: () => void }> {
  const url = "http://localhost:42095";
  const app = spawn(process.execPath, ["server.mjs"], { cwd: path.join(ROOT, "examples/partner-app"), env: { PATH: process.env.PATH, PORT: "42095", ...env }, stdio: "inherit" });
  for (let i = 0; ; i++) {
    if (app.exitCode !== null) throw new Error("the sample app did not start");
    if (await fetch(url).then((r) => r.ok, () => false)) return { url, stop: () => void app.kill() };
    if (i > 50) throw new Error("the sample app does not answer");
    await new Promise((r) => setTimeout(r, 100));
  }
}

/**
 * "Your app confirms it", with the sample app from this repository. The builder makes the key, sees a badly signed message
 * refused, tests both events and only then can publish. One tester finishes a step in the app with Proba closed and is paid
 * on return; then buys a minute from their balance in the app, which ticks itself, and hands in an answer the builder reads.
 */
async function appConfirms() {
  const lab = await LabUser.login("builder");
  const b = await labPage(lab, "app-builder");
  const page = b.page;
  await page.goto(`${BASE}/build/new/custom`);
  await page.getByLabel("Campaign title").fill("Journey: the arcade confirms it");
  await page.getByLabel("App address").fill("http://localhost:42095/");
  await page.getByLabel("How many testers").fill("1");
  const step = (n: number) => page.locator("article.step-card").nth(n);
  const write = async (n: number, title: string, instructions: string, done: string, event: string) => {
    await step(n).getByLabel("Step title").fill(title);
    await step(n).getByLabel("Instructions for testers").fill(instructions);
    await step(n).getByLabel("What counts as done").fill(done);
    await step(n).getByLabel("Pay per approved step").fill("0.10");
    await step(n).getByLabel("Proof 1", { exact: true }).selectOption("confirm");
    await step(n).getByLabel("Event name").fill(event);
  };
  await write(0, "Reach level three", "Score points until the arcade shows level 3.", "The arcade counts level 3 for you.", "Level 3");
  await expect(step(0).getByLabel("Event name")).toHaveValue("level_3");
  await step(0).getByText("Proba alone").click();
  await page.getByLabel("Step type to add").selectOption("custom");
  await page.getByRole("button", { name: "Add step" }).click();
  await write(1, "Buy a minute", "Buy one minute from your arcade balance and say how it went.", "The arcade counts one bought minute, and the answer says something about buying it.", "level_3");
  await step(1).getByRole("button", { name: "Add another proof" }).click();
  await step(1).getByLabel("Proof 2", { exact: true }).selectOption("text");
  await step(1).getByLabel("What to ask for").last().fill("What was unclear while buying?");
  await step(1).getByText("Proba, then you").click();
  await page.getByRole("button", { name: "Save and fund" }).click();
  await expect(page.getByText("Another step already waits for level_3.")).toBeVisible();
  await step(1).getByLabel("Event name").fill("paid_minute");
  await snap(page, "ac-b-editor");
  await page.getByRole("button", { name: "Save and fund" }).click();
  await expect(page.getByRole("heading", { name: "Lock the budget" })).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: /Create \d+ hold invoices?/ }).click();
  await expect(page.getByText("Waiting for payment").first()).toBeVisible({ timeout: 30_000 });
  const id = new URL(page.url()).pathname.split("/")[2]!;
  await fundHolds(lab, id);
  await expect(page.getByText("Locked, not sent").first()).toBeVisible({ timeout: 60_000 });
  const publish = page.getByRole("button", { name: "Publish campaign" });
  await expect(publish).toBeDisabled();
  await page.locator("main").getByRole("link", { name: "Connect your app" }).click();
  await expect(page.getByText("2 events still to test")).toBeVisible();

  // The first key is replaced, as after a leak; a message signed with it is refused in front of the builder.
  const key = async () => (await page.getByLabel("Signing key", { exact: true }).innerText()).trim();
  await page.getByRole("button", { name: "Make the key" }).click();
  const leaked = await key();
  await page.getByRole("button", { name: "Replace it" }).click();
  await page.getByRole("button", { name: "Make a new key" }).click();
  await expect.poll(key).not.toBe(leaked);
  const PROBA_APP_KEY = await key();
  const PROBA_CONFIRM_URL = `${BASE}/api/app/confirm/${id}`;
  const badApp = await partnerApp({ PROBA_APP_KEY: leaked, PROBA_CONFIRM_URL });
  let app = badApp;
  const play = async (p: Page) => {
    for (let i = 0; i < 3; i++) await p.getByRole("button", { name: "Score a point" }).click();
    await expect(p.locator("#level")).toHaveText("Level 3 of 3");
  };
  const testApp = async () => {
    const [tab] = await Promise.all([b.ctx.waitForEvent("page"), page.getByRole("link", { name: "Open your app as a test tester" }).click()]);
    await expect(tab.locator("#code")).toHaveText("TEST00");
    await play(tab);
    return tab;
  };
  try {
    const first = await testApp();
    await expect(first.locator("#said")).toContainText("The signature does not match");
    await first.close();
    await expect(page.getByText("Not signed right")).toBeVisible();
    await expect(page.getByText("2 events still to test")).toBeVisible();
    console.log("  a message signed with the old key is refused, and the builder sees why");
    badApp.stop();
    app = await partnerApp({ PROBA_APP_KEY, PROBA_CONFIRM_URL, FIBER_RPC_URL: "http://127.0.0.1:42026" });
    const second = await testApp();
    await expect(second.locator("#said")).toContainText("The test arrived and its signature is right.");
    await expect(page.getByText("1 event still to test")).toBeVisible();
    await second.getByRole("button", { name: /Buy a minute/ }).click();
    await second.close();
    await expect(page.getByText("Your app reaches Proba")).toBeVisible();
    await snap(page, "ac-b-connected");
    await page.getByRole("link", { name: "Back to the budget" }).click();
    await page.getByRole("checkbox").check();
    await publish.click();
    await expect(page.getByRole("heading", { name: "Your campaign is live" })).toBeVisible({ timeout: 30_000 });
    const slug = (await page.locator(".share-url").innerText()).replace(/^.*\/c\//, "").trim();
    console.log(`  both events tested, campaign live: /c/${slug}`);

    const { ctx, page: tp } = await joinCampaign(slug, "app-tester", "Arcade Tester");
    const start = async (title: string) => {
      await nav(tp, "Tasks");
      await tp.getByRole("link", { name: `Start: ${title}` }).click();
      await tp.getByRole("button", { name: "Start this step" }).click();
      const code = (await tp.locator(".code-strip .session-code").innerText()).trim();
      const [tab] = await Promise.all([ctx.waitForEvent("page"), tp.getByRole("link", { name: "Open the app" }).click()]);
      await expect(tab.locator("#code")).toHaveText(code);
      return tab;
    };
    const receipt = (title: string) => tp.locator("article.receipt-card").filter({ hasText: title });

    // Proba is closed while the tester plays; the app's message hands the step in, and the pay waits for the wallet.
    const arcade = await start("Reach level three");
    await expect(tp.getByText("Waiting for the app")).toBeVisible();
    await snap(tp, "ac-t-waiting");
    await tp.goto("about:blank");
    await play(arcade);
    await expect(arcade.locator("#said")).toContainText("Counted.");
    await snap(arcade, "ac-t-arcade");
    const queue = () => lab.call<{ counts: { approved: number; paid: number } }>("GET", `/api/campaigns/${id}`);
    expect((await queue()).counts).toMatchObject({ approved: 1, paid: 0 });
    const t0 = Date.now();
    await tp.goto(`${BASE}/earnings`);
    await waitWalletReady(tp);
    await expect(receipt("Reach level three")).toBeVisible({ timeout: 60_000 });
    console.log(`  confirmed with Proba closed, paid ${((Date.now() - t0) / 1000).toFixed(1)} s after opening it again`);
    await snap(tp, "ac-t-paid-on-return");

    // With the page open the proof ticks itself; the rest is handed in by the tester.
    const shop = await start("Buy a minute");
    const submit = tp.getByRole("button", { name: "Submit step" });
    await tp.getByRole("textbox", { name: "Your answer" }).fill("The price shows only on the button.");
    await expect(submit).toBeDisabled();
    await expect(tp.getByText("Still missing: the app's confirmation.")).toBeVisible();
    await shop.getByRole("button", { name: /Buy a minute/ }).click();
    await expect(shop.locator("#balance")).toHaveText("Arcade balance: 3 CKB. Minutes bought: 1.");
    await expect(tp.getByText(/The app confirmed it/)).toBeVisible({ timeout: 5_000 });
    await snap(tp, "ac-t-confirmed");
    await submit.click();
    await expect(tp.getByText(/Submitted for review|In review/).first()).toBeVisible({ timeout: 60_000 });
    await page.goto(`${BASE}/build/${id}/review`);
    await page.locator("button.review-item").first().click();
    await expect(page.getByText("Paid 2 CKB from the arcade balance")).toBeVisible();
    await expect(page.getByText("The price shows only on the button.")).toBeVisible();
    await snap(page, "ac-b-review");
    await page.getByRole("button", { name: "Approve and pay" }).click();
    await nav(tp, "My payouts");
    await expect(receipt("Buy a minute")).toBeVisible({ timeout: 60_000 });
    console.log("  bought from the balance in the app, confirmed live, reviewed and paid");
    await page.goto(`${BASE}/build/${id}/connect`);
    await expect(page.getByText("Counted.")).toHaveCount(2);
    await snap(page, "ac-b-messages");
    await ctx.close();
  } finally {
    app.stop();
  }
  await lab.call("POST", `/api/campaigns/${id}/close`, {});
  await b.ctx.close();
}

/** An iPhone's screen recording: HEVC in a MOV file, large enough to go up in parts, and different every run. */
function phoneRecording(): string {
  const out = path.join(OUT, `phone-${randomUUID()}.mov`);
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", `testsrc2=size=1280x720:rate=30:duration=12,noise=alls=40:allf=t:all_seed=${Math.floor(Math.random() * 1e6)}`, "-f", "lavfi", "-i", "sine=frequency=300:duration=12", "-c:v", "libx265", "-preset", "ultrafast", "-x265-params", "log-level=error", "-b:v", "9M", "-tag:v", "hvc1", "-c:a", "aac", "-shortest", out]);
  return out;
}

/** A photo as a phone saves it, with the place it was taken in its details. */
function withPlace(jpeg: Buffer): Buffer {
  const details = Buffer.from("Exif\0\0II*\0GPSLatitude 24.8607 N", "latin1");
  const head = Buffer.from([0xff, 0xe1, 0, details.length + 2]);
  return Buffer.concat([jpeg.subarray(0, 2), head, details, jpeg.subarray(2)]);
}

/**
 * Files as proof: an iPhone recording whose upload is cut off, goes on after a reload and is copied so every browser
 * plays it, and pictures that lose their hidden details. The builder sees them all, pays, and the tester deletes them.
 */
async function media() {
  const c = await labCampaign({
    title: "Journey: files as proof",
    steps: [
      {
        kind: "custom",
        title: "Show the game and the score",
        instructions: "Play one game, record it and take pictures of the score.",
        priceUsd: 0.1,
        maxPerTester: 1,
        custom: {
          doneRule: "The recording and the pictures show the same score.",
          proofs: [
            { id: "p1", type: "recording", label: "The game", minS: 10, maxS: 30, voice: false },
            { id: "p2", type: "screenshot", label: "The score", min: 2, max: 3, showCode: true },
          ],
          review: "builder",
          claimWindowS: 7200,
          reviewWindowS: 86_400,
          device: "any",
          daily: false,
        },
      },
    ],
  });
  const { ctx, page } = await joinCampaign(c.slug, "media-tester", "Files Tester");
  await nav(page, "Tasks");
  await page.getByRole("link", { name: "Start: Show the game and the score" }).click();
  await page.getByRole("button", { name: "Start this step" }).click();

  // The connection breaks after the first part and stays away.
  const file = phoneRecording();
  const offsets: number[] = [];
  page.on("request", (r) => r.method() === "PUT" && offsets.push(Number(new URL(r.url()).searchParams.get("offset"))));
  const isPart = (u: URL) => /\/uploads\/[^/]+$/.test(u.pathname) && Number(u.searchParams.get("offset")) > 0;
  await page.route(isPart, (r) => r.abort());
  await chooseUpload(page);
  const video = page.locator('input[type=file][accept*="video"]');
  await video.setInputFiles(file);
  await page.getByRole("button", { name: "Upload recording" }).click({ timeout: 60_000 });
  await expect(page.getByText("Waiting for your connection")).toBeVisible({ timeout: 60_000 });
  await snap(page, "me-t-connection-lost");
  await page.unroute(isPart);
  await page.reload();
  await waitWalletReady(page);
  offsets.length = 0;
  await chooseUpload(page);
  await video.setInputFiles(file);
  await page.getByRole("button", { name: "Upload recording" }).click({ timeout: 60_000 });
  await expect(page.getByText(/Uploaded and checked/)).toBeVisible({ timeout: 120_000 });
  if (!(offsets[0]! > 0)) throw new Error(`the upload started again from ${offsets[0]}`);
  console.log(`  ${(statSync(file).size / 1e6).toFixed(1)} MB recording: cut off, then went on from ${(offsets[0]! / 1e6).toFixed(1)} MB after a reload`);

  const pictures = page.locator('input[type=file][accept*="image/png"]');
  await pictures.setInputFiles({ name: "notes.png", mimeType: "image/png", buffer: Buffer.from("not a picture") });
  await expect(page.getByText(/Proba cannot read this file as a picture/)).toBeVisible();
  const photo = withPlace(await page.screenshot({ type: "jpeg", quality: 80 }));
  await pictures.setInputFiles({ name: "photo.jpg", mimeType: "image/jpeg", buffer: photo });
  await expect(page.getByText("1 added, at least 2 needed.")).toBeVisible({ timeout: 30_000 });
  // The second one is pasted, the third dropped by mistake and removed.
  const paste = async (png: Buffer) =>
    page.evaluate((b64) => {
      const bytes = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
      const data = new DataTransfer();
      data.items.add(new File([bytes], "pasted.png", { type: "image/png" }));
      document.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    }, png.toString("base64"));
  await page.mouse.wheel(0, 300);
  await paste(await page.screenshot());
  await expect(page.getByText("2 added, up to 3.")).toBeVisible({ timeout: 30_000 });
  await page.mouse.wheel(0, 300);
  await paste(await page.locator(".shots").screenshot());
  await expect(page.getByText("3 added, up to 3.")).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "Remove picture 3" }).click();
  await expect(page.getByText("2 added, up to 3.")).toBeVisible();
  await page.reload();
  await waitWalletReady(page);
  await expect(page.getByText("2 added, up to 3.")).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => page.locator(".shot img").evaluateAll((all) => all.every((i) => (i as HTMLImageElement).naturalWidth > 0)), { timeout: 30_000 }).toBe(true);
  await snap(page, "me-t-ready");
  await page.getByRole("button", { name: "Submit step" }).click();
  await expect(page.getByText(/Submitted for review|In review/).first()).toBeVisible({ timeout: 60_000 });

  const b = await labPage(c.builder, "media-builder");
  await b.page.goto(`${BASE}/build/${c.id}/review`);
  await b.page.locator("button.review-item").first().click();
  const player = b.page.locator("video");
  await expect(player).toBeVisible({ timeout: 90_000 });
  await expect.poll(() => player.evaluate((v: HTMLVideoElement) => v.readyState), { timeout: 30_000 }).toBeGreaterThan(0);
  await expect.poll(() => b.page.locator(".proof-pictures img").evaluateAll((all) => all.filter((i) => (i as HTMLImageElement).naturalWidth > 0).length), { timeout: 30_000 }).toBe(2);
  await snap(b.page, "me-b-review");
  const served = await b.ctx.request.get(new URL((await b.page.locator(".proof-pictures a").first().getAttribute("href"))!, BASE).href);
  const bytes = await served.body();
  if (bytes.includes("GPSLatitude") || bytes.length >= photo.length) throw new Error("the photo still carries the place it was taken");
  const original = await b.ctx.request.get(new URL((await b.page.getByRole("link", { name: "Download the original file" }).getAttribute("href"))!, BASE).href);
  if (!(await original.body()).equals(readFileSync(file))) throw new Error("the original file is not the one the tester handed in");
  console.log("  the builder plays the copy, sees both pictures without their place, and can download the original");
  await b.page.getByRole("button", { name: "Approve and pay" }).click();
  await nav(page, "My payouts");
  await expect(page.locator("article.receipt-card").filter({ hasText: "Show the game and the score" })).toBeVisible({ timeout: 60_000 });

  await nav(page, "Submissions");
  await page.getByRole("button", { name: "Delete files" }).click({ timeout: 30_000 });
  await page.getByRole("dialog").getByRole("button", { name: "Delete files" }).click();
  await expect(page.getByText("These files were deleted on request")).toBeVisible({ timeout: 30_000 });
  await snap(page, "me-t-deleted");
  const after = await b.ctx.request.get(served.url());
  if (after.status() !== 410) throw new Error(`a deleted picture answers ${after.status()}`);
  await b.page.reload();
  await b.page.getByRole("tab", { name: /Decided/ }).click();
  await b.page.locator("button.review-item").first().click();
  await expect(b.page.getByText("These pictures were deleted on request")).toBeVisible({ timeout: 30_000 });
  console.log("  paid, then deleted by the tester");
  await Promise.all([ctx.close(), b.ctx.close()]);
  await c.builder.call("POST", `/api/campaigns/${c.id}/close`, {});
}

/** Titles of the notifications this browser shows. */
const shown = (page: Page) => page.evaluate(async () => (await (await navigator.serviceWorker.ready).getNotifications()).map((n) => n.title));

/** The notification of this kind, once it has come while no Proba page was open in the browser. */
async function arrivesClosed(page: Page, kind: string): Promise<{ title: string; body: string; url: string }> {
  let last: { title: string; body: string; url: string; tag: string } | undefined;
  await expect
    .poll(
      async () => {
        // A picture is a page of this site without the app in it.
        await page.goto(`${BASE}/favicon-32.png`);
        const found = await page.evaluate(async () => (await (await navigator.serviceWorker.getRegistration("/"))!.getNotifications()).map((n) => ({ title: n.title, body: n.body, tag: n.tag, url: (n.data as { url: string }).url })));
        await page.goto("about:blank");
        last = found.find((n) => n.tag.startsWith(kind));
        return last;
      },
      { timeout: 180_000, intervals: [10_000] },
    )
    .toBeTruthy();
  return last!;
}

/**
 * Running a campaign on the real clock. The app breaks: the tester says so, the builder hears it from a notification
 * with Proba in the background, pauses, answers and goes on. A step whose time ran out is handed in late and paid. Then
 * the campaign's last day comes and it ends by itself. Hours are moved in the local database, never waited for.
 */
async function running() {
  const step = (title: string, reviewer: "builder" | "auto" = "builder") => ({
    kind: "custom",
    title,
    instructions: "Open the shop and look around.",
    priceUsd: 0.1,
    maxPerTester: 1,
    custom: {
      doneRule: "The answer names one thing on the first screen.",
      proofs: [{ id: "p1", type: "text", label: "What did you see first?", format: "free" }],
      review: reviewer,
      claimWindowS: 7200,
      reviewWindowS: 86_400,
      device: "any",
      daily: false,
    },
  });
  const c = await labCampaign({ template: "custom", title: "Journey: a campaign on the real clock", durationDays: 3, demoClock: false, testers: 2, steps: [step("Say what you saw"), step("Say it again later"), step("Say it a third time")] });
  const { ctx: bctx, page: bp } = await labPage(c.builder, "running-builder", { push: true });
  await bp.goto(`${BASE}/build/${c.id}`);
  await expect(bp.getByText(/^Ends /)).toBeVisible();
  await bp.getByRole("button", { name: "Turn on reminders" }).click();
  await expect(bp.getByRole("button", { name: "Turn on reminders" })).toHaveCount(0, { timeout: 30_000 });
  await bp.goto(`${BASE}/settings`);
  await bp.getByRole("button", { name: "Send a test" }).click({ timeout: 30_000 });
  const asked = Date.now();
  await expect.poll(() => shown(bp), { timeout: 60_000 }).toContain("Reminders are on");
  console.log(`  reminders on, the test arrived through Chrome's push service in ${((Date.now() - asked) / 1000).toFixed(1)} s`);
  await snap(bp, "ru-b-settings");
  const arrives = (kind: string) => arrivesClosed(bp, kind);
  await bp.goto("about:blank");

  const { ctx, page } = await joinCampaign(c.slug, "running-tester", "Patient Tester");
  const open = async (title: string) => {
    await nav(page, "Tasks");
    await page.getByRole("link", { name: new RegExp(`: ${title}$`) }).click();
  };
  const start = page.getByRole("button", { name: "Start this step" });
  const answer = page.getByRole("textbox", { name: "Your answer" });
  const submit = page.getByRole("button", { name: "Submit step" });
  await open("Say what you saw");
  await start.click();
  await answer.fill("A shelf with three candles.");
  await page.getByRole("button", { name: "The app isn't working?" }).click();
  await page.getByRole("radio", { name: "It does not open" }).check();
  await page.getByLabel("In your words").fill("The shop shows a white page.");
  await page.getByRole("button", { name: "Tell the builder" }).click();
  await expect(page.getByText(/You told Lab builder/)).toBeVisible({ timeout: 15_000 });
  await arrives("problem");
  console.log("  the builder was notified with Proba closed");

  await bp.goto(`${BASE}/build/${c.id}`);
  await expect(bp.getByText('"The shop shows a white page."')).toBeVisible({ timeout: 30_000 });
  await bp.getByRole("button", { name: "More actions" }).click();
  await bp.getByRole("menuitem", { name: "Pause campaign" }).click();
  await bp.getByLabel(/A note for testers/).fill("Leave us five stars and we go faster.");
  await bp.getByRole("button", { name: "Pause campaign" }).last().click();
  await expect(bp.getByRole("dialog").getByRole("alert")).toBeVisible();
  await bp.getByLabel(/A note for testers/).fill("Our server is being repaired.");
  await bp.getByRole("button", { name: "Pause campaign" }).last().click();
  await expect(bp.getByRole("button", { name: "Continue campaign" })).toBeVisible();
  await snap(bp, "ru-b-paused");
  await expect(page.getByText(/Your time stands still/).first()).toBeVisible({ timeout: 15_000 });
  await expect(answer).toHaveValue("A shelf with three candles.");
  await snap(page, "ru-t-paused");

  // A guest meets a closed door with the reason on it; the other steps wait.
  const guest = await profile("running-guest");
  await guest.page.goto(`${BASE}/c/${c.slug}`);
  await expect(guest.page.getByText("Paused, nobody can join right now")).toBeVisible({ timeout: 30_000 });
  await expect(guest.page.getByText(/Our server is being repaired\./)).toBeVisible();
  await snap(guest.page, "ru-g-card");
  await nav(page, "Tasks");
  await expect(page.getByText(/paused this campaign/).first()).toBeVisible();
  await expect(page.getByRole("link", { name: "Start: Say it again later" })).toHaveCount(0);

  // A day passes. The tester's step still has its time; the campaign ends a day later.
  const end = () => Date.parse(moveTime(`SELECT to_char(closes_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') FROM campaign WHERE id = '${c.id}'`));
  const wasEnd = end();
  moveTime(`UPDATE campaign SET paused_at = paused_at - interval '24 hours' WHERE id = '${c.id}'; UPDATE campaign_pause SET started_at = started_at - interval '24 hours' WHERE campaign_id = '${c.id}'; UPDATE claim SET expires_at = expires_at - interval '24 hours' WHERE frozen_left_ms IS NOT NULL AND enrollment_id IN (SELECT id FROM enrollment WHERE campaign_id = '${c.id}')`);
  await bp.waitForTimeout(12_000);
  await bp.getByRole("button", { name: "It works again" }).click();
  await bp.getByLabel(/Your answer/).fill("Repaired. Load the page once more.");
  await bp.getByRole("button", { name: "Tell the tester" }).click();
  await expect(bp.getByText(/your app isn't working/)).toHaveCount(0, { timeout: 15_000 });
  await bp.getByRole("button", { name: "Continue campaign" }).click();
  await bp.getByRole("button", { name: "More actions" }).click();
  await expect(bp.getByRole("menuitem", { name: "Pause campaign" })).toBeVisible({ timeout: 15_000 });
  await bp.keyboard.press("Escape");
  const moved = (end() - wasEnd) / 3_600_000;
  expect(moved).toBeGreaterThan(23.9);
  expect(moved).toBeLessThan(24.2);
  console.log(`  paused for a day and going on; the end moved by ${moved.toFixed(1)} h`);

  await open("Say what you saw");
  await expect(page.getByText("Lab builder", { exact: false }).first()).toBeVisible();
  await expect(page.getByText(/says the app works again/)).toBeVisible();
  await expect(page.getByText('"Repaired. Load the page once more."')).toBeVisible();
  await expect(answer).toHaveValue("A shelf with three candles.");
  await snap(page, "ru-t-answered");
  await submit.click();
  await expect(page.getByText(/Submitted for review|In review/).first()).toBeVisible({ timeout: 60_000 });

  // The next step's time runs out while its page is open; the answer is kept and still taken.
  await open("Say it again later");
  await start.click();
  await answer.fill("The candles again.");
  moveTime(`UPDATE claim SET expires_at = now() - interval '40 minutes', started_at = started_at WHERE status = 'active' AND enrollment_id IN (SELECT id FROM enrollment WHERE campaign_id = '${c.id}')`);
  await page.reload();
  await waitWalletReady(page);
  await expect(page.getByRole("button", { name: "Start again" })).toBeVisible({ timeout: 30_000 });
  await snap(page, "ru-t-late-offer");
  await page.getByRole("button", { name: "Hand it in late" }).click();
  await expect(answer).toHaveValue("The candles again.");
  await submit.click();
  await expect(page.getByText(/Submitted for review|In review/).first()).toBeVisible({ timeout: 60_000 });
  await snap(page, "ru-t-late-submitted");

  await bp.goto(`${BASE}/build/${c.id}/review`);
  await bp.locator("button.review-item").filter({ hasText: "Say it again later" }).click();
  await expect(bp.getByText(/Handed in 40 min after the time ran out/)).toBeVisible();
  await snap(bp, "ru-b-review-late");
  await bp.getByRole("button", { name: "Approve and pay" }).click();
  await expect(bp.getByText(/Approved/).first()).toBeVisible({ timeout: 30_000 });
  await bp.locator("button.review-item").filter({ hasText: "Say what you saw" }).first().click();
  await bp.getByRole("button", { name: "Approve and pay" }).click();
  await nav(page, "My payouts");
  for (const t of ["Say what you saw", "Say it again later"]) await expect(page.locator("article.receipt-card").filter({ hasText: t })).toBeVisible({ timeout: 60_000 });
  await snap(page, "ru-t-paid");
  console.log("  both paid: one after a pause, one handed in late");

  // The last step is rejected just before the last day comes. Nobody closes the campaign, and it waits for an appeal.
  await open("Say it a third time");
  await start.click();
  await answer.fill("Three candles, once more.");
  await submit.click();
  await expect(page.getByText(/Submitted for review|In review/).first()).toBeVisible({ timeout: 60_000 });
  await bp.goto(`${BASE}/build/${c.id}/review`);
  await bp.locator("button.review-item").filter({ hasText: "Say it a third time" }).click();
  await bp.getByLabel("Reject with a reason").selectOption("step_not_completed");
  await bp.getByLabel("Note to the tester").fill("This is the same answer as before.");
  await bp.getByRole("button", { name: "Reject", exact: true }).click();
  await expect(bp.getByText(/Rejected/).first()).toBeVisible({ timeout: 30_000 });
  await bp.goto("about:blank");
  moveTime(`UPDATE campaign SET closes_at = now() WHERE id = '${c.id}'`);
  await guest.page.goto(`${BASE}/c/${c.slug}`);
  await expect(guest.page.getByText("This campaign has closed").first()).toBeVisible({ timeout: 60_000 });
  const state = () => c.builder.call<{ status: string; appealsUntil: string | null; budget: { returnedShannons: string }; tranches: Array<{ status: string }> }>("GET", `/api/campaigns/${c.id}`);
  await expect.poll(async () => (await state()).status, { timeout: 60_000 }).toBe("closing");
  await bp.waitForTimeout(25_000);
  expect(await state()).toMatchObject({ status: "closing" });
  expect((await state()).appealsUntil).not.toBeNull();
  await bp.goto(`${BASE}/build/${c.id}`);
  await expect(bp.getByText("Closed, waiting for a possible appeal")).toBeVisible({ timeout: 30_000 });
  await snap(bp, "ru-b-waits-appeal");
  await bp.goto("about:blank");
  await nav(page, "Submissions");
  const rejected = page.locator("article").filter({ hasText: "Say it a third time" });
  await expect(rejected.getByText(/kept for you until/)).toBeVisible({ timeout: 30_000 });
  await expect(rejected.getByText('"This is the same answer as before."')).toBeVisible();
  await snap(page, "ru-t-can-appeal");
  await rejected.getByRole("button", { name: "Appeal this decision" }).click();
  await rejected.locator("textarea").fill("The answer names what is on the first screen, as the step asks.");
  await rejected.getByRole("button", { name: "Send appeal" }).click();
  await expect(rejected.getByText("Appeal open.")).toBeVisible({ timeout: 15_000 });
  const operator = await LabUser.login("operator", "Journey Operator");
  const mine = (await operator.call<{ appeals: Array<{ id: string; campaignId: string }> }>("GET", "/api/ops/appeals")).appeals.find((a) => a.campaignId === c.id)!;
  await operator.call("POST", `/api/ops/appeals/${mine.id}/decide`, { decision: "overturn", note: "The answer does what the step asks." });
  await nav(page, "My payouts");
  await expect(page.locator("article.receipt-card").filter({ hasText: "Say it a third time" })).toBeVisible({ timeout: 60_000 });
  console.log("  rejected on the last day, appealed after the end, won and paid");
  await expect.poll(async () => (await state()).status, { timeout: 180_000 }).toBe("closed");
  await expect.poll(async () => (await state()).tranches.every((t) => ["settled", "cancelled"].includes(t.status)), { timeout: 180_000 }).toBe(true);
  await arrives("ended");
  await bp.goto(`${BASE}/build/${c.id}`);
  await snap(bp, "ru-b-ended");
  await snap(guest.page, "ru-g-ended");
  console.log(`  ended by itself: ${(await state()).tranches.map((t) => t.status).join(", ")}, and the builder was notified`);
  await guest.ctx.close();
  await ctx.close();
  await bctx.close();
}

/**
 * Fair places and steps: a tester who does nothing loses their place to the next one after a day and can come back;
 * nobody holds more than three steps or starts one again and again; and a builder sees who is who, takes no new steps
 * from one of them, and still pays what was handed in.
 */
async function limits() {
  const step = (title: string) => ({
    kind: "custom",
    title,
    instructions: "Open the shop and look around.",
    priceUsd: 0.1,
    maxPerTester: 1,
    custom: { doneRule: "The answer names one thing on the first screen.", proofs: [{ id: "p1", type: "text", label: "What did you see first?", format: "free" }], review: "builder", claimWindowS: 7200, reviewWindowS: 86_400, device: "any", daily: false },
  });
  const titles = ["First shelf", "Second shelf", "Third shelf", "Fourth shelf"];
  const c = await labCampaign({ template: "custom", title: "Journey: places and limits", durationDays: 3, demoClock: false, testers: 3, steps: titles.map(step) });
  const { ctx: bctx, page: bp } = await labPage(c.builder, "limits-builder");
  await bp.goto(`${BASE}/build/${c.id}/testers`);
  await expect(bp.getByText("Nobody has joined yet")).toBeVisible();

  const idle = await labPage(await LabUser.login("tester", "Idle Ines"), "limits-idle");
  await idle.page.goto(`${BASE}/c/${c.slug}`);
  await idle.page.getByRole("button", { name: "Join and start step 1" }).click();
  await expect(idle.page.getByRole("heading", { name: /You joined/ })).toBeVisible({ timeout: 60_000 });
  await expect(idle.page.getByText(/Your place is kept until/)).toBeVisible();
  await snap(idle.page, "li-idle-joined");
  await expect(bp.getByText("Idle Ines")).toBeVisible({ timeout: 15_000 });

  const { ctx, page } = await joinCampaign(c.slug, "limits-busy", "Busy Bo");
  const open = async (title: string) => {
    await nav(page, "Tasks");
    await page.getByRole("link", { name: new RegExp(`: ${title}$`) }).click();
  };
  const start = page.getByRole("button", { name: "Start this step" });
  const stopIt = async () => {
    await page.getByRole("button", { name: "Stop this step" }).click();
    await page.getByRole("button", { name: "Stop the step" }).click();
    await expect(page.getByRole("button", { name: "Stop this step" })).toHaveCount(0);
  };
  for (const t of titles.slice(0, 3)) {
    await open(t);
    await start.click();
    await expect(page.getByText("Your one-time code")).toBeVisible();
  }
  await nav(page, "Tasks");
  await expect(page.getByText("3 steps running")).toBeVisible();
  await expect(page.getByRole("link", { name: "Start: Fourth shelf" })).toHaveCount(0);
  await page.goto(`${BASE}/tasks/${c.id}/${c.steps[3]!.id}`);
  await expect(page.getByText("You have 3 steps running")).toBeVisible();
  await waitWalletReady(page);
  await snap(page, "li-three-running");
  // Started again and again without handing anything in: a day's wait, and the place in the three is free.
  await open("Third shelf");
  await page.getByRole("button", { name: "Stop this step" }).click();
  await expect(page.getByText(/You can start it again 2 more times/)).toBeVisible();
  await page.getByRole("button", { name: "Stop the step" }).click();
  for (let i = 0; i < 2; i++) {
    await start.click();
    await stopIt();
  }
  await expect(page.getByText(/You can start this again from/)).toBeVisible();
  await snap(page, "li-try-later");
  await nav(page, "Tasks");
  await expect(page.getByRole("link", { name: "Start: Fourth shelf" })).toBeVisible();
  console.log("  three at a time, stopped, and a day's wait after three starts");

  // A second account in the same browser, which this network allows.
  const browser = (await ctx.cookies()).find((k) => k.name === "proba_device");
  if (!browser) throw new Error("no browser cookie");
  expect(browser.httpOnly).toBe(true);
  const twin = (await LabUser.login("tester", "Twin Bo")).inBrowser(`proba_device=${browser.value}`);
  await twin.call("POST", `/api/campaigns/${c.id}/enroll`, {});
  await expect(bp.getByText("Same browser as 1 other tester here")).toHaveCount(2, { timeout: 15_000 });

  // Three of three taken, one of them unused for a day: the card offers that place, and the next tester gets it.
  const late = await labPage(await LabUser.login("tester", "Late Lena"), "limits-late");
  await late.page.goto(`${BASE}/c/${c.slug}`);
  await expect(late.page.getByText("Campaign full").first()).toBeVisible();
  moveTime(`UPDATE enrollment SET active_since = now() - interval '25 hours', created_at = now() - interval '25 hours' WHERE campaign_id = '${c.id}' AND tester_id IN (SELECT id FROM account WHERE display_name = 'Idle Ines')`);
  await bp.reload();
  await expect(bp.getByText("Nothing for a day: their place is free for the next tester")).toBeVisible();
  await snap(bp, "li-testers-idle");
  await late.page.reload();
  await expect(late.page.getByText("1 of 3 places left")).toBeVisible();
  // The one who waited too long has the step open and starts it a moment after the place is gone.
  await idle.page.goto(`${BASE}/tasks/${c.id}/${c.steps[0]!.id}`);
  await expect(idle.page.getByRole("button", { name: "Start this step" })).toBeVisible();
  await late.page.getByRole("button", { name: "Join and start step 1" }).click();
  await expect(late.page.getByRole("heading", { name: /You joined/ })).toBeVisible({ timeout: 60_000 });
  const tooLate = idle.page.getByRole("button", { name: "Start this step" });
  if (await tooLate.isVisible()) await tooLate.click().catch(() => undefined);
  await expect(idle.page.getByText("Your place went to somebody else")).toBeVisible({ timeout: 15_000 });
  await snap(idle.page, "li-place-lost");
  await idle.page.goto(`${BASE}/tasks`);
  await expect(idle.page.getByText(/Your place in Journey: places and limits went to somebody else/)).toBeVisible();
  await idle.page.getByRole("link", { name: "Look at the campaign" }).click();
  await expect(idle.page.getByText("Campaign full").first()).toBeVisible();
  console.log("  the unused place went to the next tester");

  // Work handed in keeps its pay whatever the builder thinks of the account.
  await open("First shelf");
  await page.getByRole("textbox", { name: "Your answer" }).fill("A shelf with three candles.");
  await page.getByRole("button", { name: "Submit step" }).click();
  await expect(page.getByText(/Submitted for review|In review/).first()).toBeVisible({ timeout: 60_000 });
  const menu = async (who: string, item: string) => {
    await bp.goto(`${BASE}/build/${c.id}/testers`);
    await bp.getByRole("button", { name: `Actions for ${who}` }).click();
    await bp.getByRole("menuitem", { name: item }).click();
  };
  await menu("Busy Bo", "Block tester");
  await bp.getByLabel(/Note for yourself/).fill("Two accounts in one browser.");
  await snap(bp, "li-block");
  await bp.getByRole("button", { name: "Block tester" }).click();
  await expect(bp.getByText('"Two accounts in one browser."')).toBeVisible();
  await snap(bp, "li-testers-blocked");
  await nav(page, "Tasks");
  await expect(page.getByText(/Lab builder .* takes no new steps from you/)).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText("Two accounts in one browser.")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Start: Fourth shelf" })).toHaveCount(0);
  await snap(page, "li-blocked");
  // A step in progress can still be handed in, and both are paid.
  await open("Second shelf");
  await page.getByRole("textbox", { name: "Your answer" }).fill("The second shelf holds plates.");
  await page.getByRole("button", { name: "Submit step" }).click();
  await expect(page.getByText(/Submitted for review|In review/).first()).toBeVisible({ timeout: 60_000 });
  const refused = await (await LabUser.login("tester", "Third Bo")).inBrowser(`proba_device=${browser.value}`).raw("POST", `/api/campaigns/${c.id}/enroll`, {});
  expect(refused.status).toBe(409);
  expect(JSON.stringify(refused.body)).toContain('"blocked"');
  await bp.goto(`${BASE}/build/${c.id}/review`);
  for (const t of ["First shelf", "Second shelf"]) {
    await bp.locator("button.review-item").filter({ hasText: t }).click();
    await expect(bp.getByText("Same browser as 1 other tester here")).toBeVisible();
    if (t === "First shelf") await snap(bp, "li-review-record");
    await bp.getByRole("button", { name: "Approve and pay" }).click();
    await expect(bp.getByText(/Approved\. Paying/).first()).toBeVisible({ timeout: 30_000 });
    await bp.waitForTimeout(1500);
  }
  await nav(page, "My payouts");
  for (const t of ["First shelf", "Second shelf"]) await expect(page.locator("article.receipt-card").filter({ hasText: t })).toBeVisible({ timeout: 60_000 });
  console.log("  blocked, and both steps handed in were paid");

  await menu("Busy Bo", "Unblock");
  await expect(bp.getByText('"Two accounts in one browser."')).toHaveCount(0);
  await expect(bp.getByText("2 approved, 0 rejected")).toBeVisible();
  await nav(page, "Tasks");
  await expect(page.getByRole("link", { name: "Start: Fourth shelf" })).toBeVisible({ timeout: 15_000 });
  await page.goto(`${BASE}/settings`);
  await expect(page.getByText("2 steps approved, 0 rejected")).toBeVisible();
  await snap(page, "li-settings-record");

  // The twin did nothing either, so a day later the first one is back in with a click.
  moveTime(`UPDATE enrollment SET active_since = now() - interval '25 hours' WHERE campaign_id = '${c.id}' AND tester_id IN (SELECT id FROM account WHERE display_name = 'Twin Bo')`);
  await idle.page.reload();
  await idle.page.getByRole("button", { name: "Take a place again" }).click();
  await expect(idle.page.getByRole("heading", { name: /You joined/ })).toBeVisible({ timeout: 60_000 });
  console.log("  let back in, and the lost place was taken again");
  await c.builder.call("POST", `/api/campaigns/${c.id}/close`, {});
  for (const x of [ctx, bctx, idle.ctx, late.ctx]) await x.close();
}

/**
 * The public list: a builder lists and tags a campaign whose budget is locked already and no hold is touched; somebody who
 * never heard of Proba finds it there, joins and is paid; the builder takes it off the list; a visitor reports it, an
 * operator stops it, everybody reads why, and what was not used returns to the builder.
 */
async function market() {
  const run = Date.now().toString(36);
  const title = `Journey: found on the list ${run}`;
  const ownTag = `Shelf ${run.slice(-5)}`;
  const holds = async (b: LabUser, id: string) => (await b.call<{ tranches: Array<{ id: string; status: string }> }>("GET", `/api/campaigns/${id}`)).tranches.map((t) => `${t.id} ${t.status}`).sort();
  let builderPage!: { ctx: BrowserContext; page: Page };
  const c = await labCampaign(
    {
      template: "custom",
      title,
      durationDays: 3,
      demoClock: false,
      testers: 3,
      steps: [
        {
          kind: "custom",
          title: "Name the first shelf",
          instructions: "Open the shop and look at the first shelf.",
          priceUsd: 0.2,
          maxPerTester: 1,
          custom: { doneRule: "The answer names what is on the first shelf.", proofs: [{ id: "p1", type: "text", label: "What is on it?", format: "free" }], review: "builder", claimWindowS: 7200, reviewWindowS: 86_400, device: "any", daily: false },
        },
      ],
    },
    async ({ builder, id }) => {
      // The budget is locked. Who can find the campaign changes without letting go of it.
      const before = await holds(builder, id);
      expect(before.every((h) => h.endsWith("received"))).toBe(true);
      builderPage = await labPage(builder, "market-builder");
      const bp = builderPage.page;
      await bp.goto(`${BASE}/build/${id}/edit`);
      await expect(bp.getByRole("radio", { name: /Link only/ })).toBeChecked();
      await bp.getByRole("radio", { name: /^Listed/ }).check();
      const tags = bp.getByRole("textbox", { name: "Tags" });
      for (const t of ["nervos", "e-commerce", ownTag]) {
        await tags.fill(t);
        await tags.press("Enter");
      }
      await expect(bp.getByRole("button", { name: "Remove the tag CKB" })).toBeVisible();
      await expect(bp.getByRole("button", { name: "Remove the tag Shop" })).toBeVisible();
      await tags.fill("free 5-star rating");
      await tags.press("Enter");
      await expect(bp.getByText(/is not a tag Proba allows/)).toBeVisible();
      await snap(bp, "ma-editor");
      await tags.fill("");
      await bp.getByRole("button", { name: "Save", exact: true }).click();
      await expect(bp.getByRole("heading", { name: "Lock the budget" })).toBeVisible();
      expect(await holds(builder, id)).toEqual(before);
    },
  );
  const bp = builderPage.page;
  await bp.goto(`${BASE}/build/${c.id}`);
  const listing = bp.getByRole("region", { name: "Testers can find it" });
  await expect(listing.getByText("On the list")).toBeVisible();
  await snap(bp, "ma-dashboard");
  console.log("  listed and tagged with its budget locked");

  // Somebody with no account finds it, joins and is paid.
  const { ctx, page } = await profile("market-tester");
  await page.goto(BASE);
  await page.goto(`${BASE}/campaigns?tag=ckb`);
  const card = (p: Page) => p.getByRole("listitem").filter({ has: p.getByRole("heading", { name: title }) });
  await expect(card(page).getByText("3 of 3 places free")).toBeVisible({ timeout: 15_000 });
  await expect(card(page).getByText(ownTag)).toBeVisible();
  await snap(page, "ma-list");
  await page.getByLabel("Search campaigns").fill("first shelf");
  await expect(page).toHaveURL(/q=first\+shelf/);
  await card(page).getByRole("link", { name: title }).click();
  await page.getByRole("link", { name: "Join with a passkey" }).click();
  await page.getByLabel("Display name").fill("Finder Fay");
  await page.getByRole("button", { name: "Create passkey and continue" }).click();
  await expect(page.getByRole("heading", { name: /You joined/ })).toBeVisible({ timeout: 60_000 });
  await waitWalletReady(page);
  await nav(page, "Find campaigns");
  await expect(card(page).getByText("You are in")).toBeVisible({ timeout: 15_000 });
  await snap(page, "ma-joined");
  await nav(page, "Tasks");
  await page.getByRole("link", { name: "Start: Name the first shelf" }).click();
  await page.getByRole("button", { name: "Start this step" }).click();
  await page.getByRole("textbox", { name: "Your answer" }).fill("Three candles and a small lamp.");
  await page.getByRole("button", { name: "Submit step" }).click();
  await expect(page.getByText(/Submitted for review|In review/).first()).toBeVisible({ timeout: 60_000 });
  await bp.goto(`${BASE}/build/${c.id}/review`);
  await bp.getByRole("button", { name: "Approve and pay" }).click();
  await nav(page, "My payouts");
  await expect(page.locator("article.receipt-card").filter({ hasText: "Name the first shelf" })).toBeVisible({ timeout: 60_000 });
  console.log("  found on the list, joined, and paid");

  // Off the list at once for everybody; the link goes on working.
  const visitor = await profile("market-visitor");
  const vp = visitor.page;
  await vp.goto(`${BASE}/campaigns`);
  await expect(card(vp).getByText("2 of 3 places free")).toBeVisible({ timeout: 15_000 });
  await bp.goto(`${BASE}/build/${c.id}`);
  await listing.getByRole("button", { name: "Change" }).click();
  await bp.getByRole("radio", { name: /Link only/ }).check();
  await bp.getByRole("dialog").getByRole("button", { name: "Save" }).click();
  await expect(bp.getByRole("heading", { name: "Only people with the link can find it" })).toBeVisible();
  await vp.reload();
  await expect(vp.getByText(/open campaigns?$/)).toBeVisible({ timeout: 15_000 });
  await expect(card(vp)).toHaveCount(0);
  await vp.goto(`${BASE}/c/${c.slug}`);
  await expect(vp.getByText("2 of 3 places left")).toBeVisible();

  // A visitor reports it; an operator stops it with a reason everybody reads.
  await vp.getByRole("button", { name: "Report this campaign" }).click();
  await vp.getByRole("radio", { name: /Its steps cannot be done/ }).check();
  await vp.getByLabel(/In your words/).fill("The first shelf is empty for me.");
  await snap(vp, "ma-report");
  await vp.getByRole("button", { name: "Send to Proba" }).click();
  await expect(vp.getByRole("button", { name: /You reported this campaign/ })).toBeVisible();
  const op = await labPage(await LabUser.login("operator"), "market-operator");
  await op.page.goto(`${BASE}/ops/campaigns`);
  await expect(card(op.page).getByText('"The first shelf is empty for me."')).toBeVisible({ timeout: 15_000 });
  await snap(op.page, "ma-ops");
  await card(op.page).getByRole("button", { name: "Stop the campaign" }).click();
  await op.page.getByLabel("What is wrong").fill("The shop has no first shelf any more.");
  await op.page.getByRole("dialog").getByRole("button", { name: "Stop the campaign" }).click();
  await expect(card(op.page)).toHaveCount(0, { timeout: 30_000 });
  for (const [p, path] of [
    [vp, `/c/${c.slug}`],
    [bp, `/build/${c.id}`],
    [page, `/tasks`],
  ] as const) {
    await p.goto(`${BASE}${path}`);
    await expect(p.getByText(/The shop has no first shelf any more\./)).toBeVisible({ timeout: 15_000 });
  }
  await snap(vp, "ma-stopped-card");
  await snap(bp, "ma-stopped-builder");
  await snap(page, "ma-stopped-tasks");
  // The part-used hold settles and its rest is refunded; the others are cancelled.
  await expect
    .poll(async () => (await holds(c.builder, c.id)).map((h) => h.split(" ")[1]).sort().join(), { timeout: 180_000, intervals: [3000] })
    .toMatch(/^cancelled(,cancelled)*,settled$/);
  // A tag taken out of use leaves the campaign too.
  await op.page.goto(`${BASE}/ops/tags`);
  const tag = op.page.getByRole("listitem").filter({ has: op.page.getByText(ownTag, { exact: true }) });
  await tag.getByRole("button", { name: "Remove" }).click();
  await expect(tag.getByText("Out of use")).toBeVisible();
  await vp.reload();
  await expect(vp.getByRole("link", { name: "Shop", exact: true })).toBeVisible();
  await expect(vp.getByRole("link", { name: ownTag })).toHaveCount(0);
  await snap(op.page, "ma-ops-tags");
  console.log("  off the list, reported, stopped with a reason, and the unused budget is back");
  for (const x of [ctx, builderPage.ctx, visitor.ctx, op.ctx]) await x.close();
}

/**
 * Proba's practice campaigns (start the API with PROBA_STANDING=1): somebody new finds one on the list, pays the shop,
 * is paid for it, and is paid for an answer nobody looked at. Then they ask to hear about new campaigns with a tag, and
 * hear about the one that has it, with Proba closed.
 */
async function practice() {
  const run = Date.now().toString(36);
  const { ctx, page } = await profile("practice-tester", { push: true });
  await page.goto(`${BASE}/campaigns?group=blockchain`);
  const title = "Make your first Fiber payment";
  const card = page.getByRole("listitem").filter({ has: page.getByRole("heading", { name: title }) });
  await expect(card.getByText("Practice", { exact: true })).toBeVisible({ timeout: 30_000 });
  await snap(page, "pr-list");
  await card.getByRole("link", { name: title }).click();
  await page.getByRole("link", { name: "Join with a passkey" }).click();
  await page.getByLabel("Display name").fill("First Timer");
  await page.getByRole("button", { name: "Create passkey and continue" }).click();
  await expect(page.getByRole("heading", { name: /You joined/ })).toBeVisible({ timeout: 60_000 });
  await waitWalletReady(page);
  await nav(page, "Tasks");
  await page.getByRole("link", { name: "Start: Pay the sample shop" }).click();
  await page.getByRole("button", { name: "Start this step" }).click();
  await page.getByRole("button", { name: "Get the app's invoice" }).click();
  await page.getByRole("button", { name: "Pay with my wallet" }).click({ timeout: 30_000 });
  await expect(page.getByText(/Paid\. The preimage proves the payment/)).toBeVisible({ timeout: 60_000 });
  await page.getByRole("button", { name: "Submit step" }).click();
  await expect(page.getByRole("heading", { name: "Paid" })).toBeVisible({ timeout: 60_000 });
  await snap(page, "pr-paid");
  await nav(page, "Tasks");
  await page.getByRole("link", { name: "Start: Say how it went" }).click();
  await page.getByRole("button", { name: "Start this step" }).click();
  await page.getByRole("textbox", { name: "Your answer" }).fill(`I did not expect it to be this fast (${run}).`);
  await page.getByRole("button", { name: "Submit step" }).click();
  await expect(page.getByText(/Submitted for review|In review/).first()).toBeVisible({ timeout: 60_000 });
  await snap(page, "pr-in-review");
  // The hour nobody uses to look at it.
  const due = moveTime(`update submission set review_due_at = now() where id = (select id from submission where proofs::text like '%${run}%') and review_due_at < now() + interval '61 minutes' returning id`);
  expect(due).toMatch(/^[0-9a-f-]{36}/);
  await nav(page, "My payouts");
  await expect(page.locator("article.receipt-card").filter({ hasText: "Say how it went" })).toBeVisible({ timeout: 60_000 });
  await snap(page, "pr-paid-unseen");
  console.log("  found, paid at once for the payment, and paid for the answer nobody looked at");

  await nav(page, "Overview");
  await expect(page.locator("dl").filter({ hasText: "Approved" }).first()).toContainText(/Approved\s*2/, { timeout: 15_000 });
  await snap(page, "pr-record");
  await nav(page, "Find campaigns");
  const tag = `Heard ${run.slice(-5)}`;
  // Filters are saved by what they say: a tag nobody has used yet comes from the address.
  await page.goto(`${BASE}/campaigns?tag=${tag.toLowerCase().replace(" ", "-")}`);
  await page.getByRole("button", { name: "Tell me about new ones" }).last().click();
  await expect(page.getByText(/^You hear about/).first()).toBeVisible({ timeout: 60_000 });
  await snap(page, "pr-watch");
  await page.goto("about:blank");
  const lab = (name: string, tags: string[]) =>
    labCampaign({
      template: "custom",
      title: name,
      durationDays: 3,
      demoClock: false,
      testers: 2,
      listed: true,
      tags,
      steps: [{ kind: "custom", title: "Say hello", instructions: "Open the shop.", priceUsd: 0.1, maxPerTester: 1, custom: { doneRule: "One word.", proofs: [{ id: "p1", type: "text", label: "A word", format: "free" }], review: "builder", claimWindowS: 7200, reviewWindowS: 86_400, device: "any", daily: false } }],
    });
  const other = await lab(`Journey: not asked for ${run}`, ["shop"]);
  const mine = await lab(`Journey: asked for ${run}`, [tag]);
  const n = await arrivesClosed(page, "market");
  expect(n.title).toBe("A new campaign is open");
  expect(n.body).toContain(`Journey: asked for ${run}`);
  expect(n.url).toContain(`/c/${mine.slug}`);
  console.log(`  heard about the campaign with the tag, and not about the other: "${n.body}"`);
  await page.goto(`${BASE}/campaigns`);
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(page.getByRole("button", { name: "Tell me about new ones" }).first()).toBeVisible();
  for (const c of [other, mine]) await c.builder.call("POST", `/api/campaigns/${c.id}/close`, {});
  await ctx.close();
}

/**
 * A Google Play run for real, with the days moved back one by one. Two testers with phone wallets give their Google
 * accounts, the builder adds them, both join the test. One comes every day for 14 days and gets every day and the bonus
 * over Fiber; the other stays away, so the builder locks what a replacement's whole run needs and somebody new takes the
 * place. The budget holds run out on the way: what the testers can still earn is collected, and comes back at the close
 * as far as nobody earned it.
 */
async function playRun() {
  const c = await labCampaign({
    template: "play_pass",
    title: "Journey: 14 days in the closed test",
    appUrl: "https://play.google.com/apps/testing/app.fernpath.trails",
    demoClock: false,
    testers: 2,
    steps: templateStepsFor("play_pass", "testnet", false).map((s) => ({ ...s, priceUsd: s.custom?.daily ? 0.03 : 0.1 })),
  });
  const run = Date.now().toString(36);
  const sql = (q: string) => moveTime(q);
  const bp = (await labPage(c.builder, "play-builder")).page;
  const bUrl = `${BASE}/build/${c.id}/play`;

  const people = await Promise.all(
    ["Stays Fourteen", "Leaves Early"].map(async (name, i) => {
      const t = await joinCampaign(c.slug, `play-tester-${i}`, name, false, "Pixel 7");
      const email = `${name.toLowerCase().replace(" ", ".")}.${run}@example.com`;
      await t.page.getByLabel(/Which Google account/).fill(email);
      await t.page.getByRole("button", { name: "Ask to be added" }).click();
      await expect(t.page.getByText(/has to add you to the test/)).toBeVisible({ timeout: 15_000 });
      if (i === 0) await snap(t.page, "pl-t-waiting");
      return { ...t, name, email };
    }),
  );
  const [stays, leaves] = people as [(typeof people)[0], (typeof people)[0]];
  expect(sql(`SELECT count(*) FROM tester_email WHERE campaign_id = '${c.id}' AND (encode(sealed, 'escape') LIKE '%example%' OR lookup LIKE '%example%')`)).toBe("0");

  await bp.goto(bUrl);
  for (const t of people) await expect(bp.getByRole("list", { name: "New Google accounts" }).getByText(t.email)).toBeVisible({ timeout: 15_000 });
  await snap(bp, "pl-b-add");
  const [file] = await Promise.all([bp.waitForEvent("download"), bp.getByRole("button", { name: "Whole list as a file" }).click()]);
  const csv = readFileSync((await file.path())!, "utf8");
  expect(csv.split("\n").filter(Boolean).sort()).toEqual(people.map((t) => t.email).sort());
  await bp.getByRole("button", { name: "I added these 2 testers" }).click();
  await expect(bp.getByText(/Everybody who gave a Google account/)).toBeVisible({ timeout: 15_000 });
  console.log("  both Google accounts given, read by the builder alone, in the file and added");

  await Promise.all(people.map((t) => waitWalletReady(t.page)));
  /** A picture nobody has handed in before. */
  const picture = async (page: Page, words: string) => {
    const b64 = await page.evaluate((text) => {
      const canvas = document.createElement("canvas");
      canvas.width = 390;
      canvas.height = 720;
      const g = canvas.getContext("2d")!;
      g.fillStyle = "#eef3ec";
      g.fillRect(0, 0, 390, 720);
      g.fillStyle = "#1f3327";
      g.font = "600 26px sans-serif";
      text.split("|").forEach((line, i) => g.fillText(line, 24, 80 + i * 44));
      return canvas.toDataURL("image/png").split(",")[1]!;
    }, words);
    return { name: "screen.png", mimeType: "image/png", buffer: Buffer.from(b64, "base64") };
  };
  const handIn = async (t: (typeof people)[0], title: string, pictures: string[], note: string) => {
    await t.page.goto(`${BASE}/tasks`);
    await waitWalletReady(t.page);
    await t.page.getByRole("link", { name: `Start: ${title}` }).click();
    await t.page.getByRole("button", { name: "Start this step" }).click();
    const files = [];
    for (const [i, words] of pictures.entries()) files.push(await picture(t.page, `${words}|${t.name}|${run}-${i}`));
    await t.page.locator('input[type=file][accept*="image"]').first().setInputFiles(files);
    await expect(t.page.getByText(new RegExp(`^${pictures.length} added`))).toBeVisible({ timeout: 60_000 });
    await t.page.getByRole("textbox", { name: "Your answer" }).fill(note);
    await t.page.getByRole("button", { name: "Submit step" }).click();
    await expect(t.page.getByText(/Submitted for review|In review/).first()).toBeVisible({ timeout: 60_000 });
  };
  const allPaid = async (n: number) => {
    await expect.poll(() => sql(`SELECT count(*) FROM payout WHERE campaign_id = '${c.id}' AND kind <> 'refund' AND status = 'paid'`), { timeout: 120_000 }).toBe(String(n));
  };

  await stays.page.goto(`${BASE}/tasks`);
  await expect(stays.page.getByText("You are on the test's list")).toBeVisible({ timeout: 15_000 });
  await snap(stays.page, "pl-t-invited");
  for (const t of people) await handIn(t, "Join the test and open the app", ["You are a tester", "Fernpath, first screen"], `I expected a map, ${run}.`);
  await handIn(stays, "Open the app today", ["Fernpath, day 1"], "Logged a first walk.");
  await bp.goto(`${BASE}/build/${c.id}/review`);
  for (let i = 0; i < 2; i++) {
    await bp.locator("button.review-item").filter({ hasText: "Join the test" }).first().click();
    await bp.getByRole("button", { name: "Approve and pay" }).click();
    await expect.poll(() => sql(`SELECT count(*) FROM submission WHERE campaign_id = '${c.id}' AND status = 'approved'`), { timeout: 30_000 }).toBe(String(i + 1));
  }
  await bp.goto(bUrl);
  await bp.getByRole("checkbox", { name: /Stays Fourteen/ }).check();
  await snap(bp, "pl-b-day-1");
  await bp.getByRole("button", { name: "Approve and pay 1" }).click();
  await allPaid(3);
  console.log("  both in the test; day 1 approved from its picture and paid");

  let paid = 3;
  for (let day = 2; day <= 14; day++) {
    passHours(c.id, 24);
    await handIn(stays, "Open the app today", [`Fernpath, day ${day}`], `Day ${day}: walked and logged it.`);
    if (day === 5) {
      // Three days without the other one: their place is open, but the money for a whole new run is not there yet.
      await bp.goto(bUrl);
      await expect(bp.getByText("One tester stopped coming")).toBeVisible({ timeout: 15_000 });
      await snap(bp, "pl-b-stopped");
      const next = await LabUser.login("tester", "Comes Later");
      const full = await next.raw("POST", `/api/campaigns/${c.id}/enroll`, {});
      expect(full.status).toBe(409);
      await bp.getByRole("link", { name: "Go to the budget" }).click();
      await bp.getByRole("button", { name: "Lock what is missing" }).click();
      await expect.poll(() => sql(`SELECT count(*) FROM tranche WHERE campaign_id = '${c.id}' AND status = 'requested'`), { timeout: 15_000 }).toBe("1");
      await fundHolds(c.builder, c.id);
      await next.call("POST", `/api/campaigns/${c.id}/enroll`, {});
      await next.call("POST", `/api/campaigns/${c.id}/play/email`, { email: `comes.later.${run}@example.com` });
      await leaves.page.goto(`${BASE}/tasks`);
      await expect(leaves.page.getByText(/Google counts days in a row, so the next tester starts afresh/)).toBeVisible({ timeout: 15_000 });
      await snap(leaves.page, "pl-t-lost");
      const again = await leaves.page.evaluate(async (id) => (await fetch(`/api/campaigns/${id}/enroll`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).json(), c.id);
      expect((again as { error: { code: string } }).error.code).toBe("run_over");
      await bp.goto(bUrl);
      await expect(bp.getByRole("list", { name: "New Google accounts" }).getByText(`comes.later.${run}@example.com`)).toBeVisible({ timeout: 15_000 });
      await snap(bp, "pl-b-replaced");
      console.log("  the place of the one who stayed away went on, once the new run was paid for");
    }
    const open = sql(`SELECT id FROM submission WHERE campaign_id = '${c.id}' AND status = 'pending_review'`).split("\n").filter(Boolean);
    const done = await c.builder.call<{ approved: number; skipped: number }>("POST", `/api/campaigns/${c.id}/approve`, { submissionIds: open });
    expect(done).toEqual({ approved: 1, skipped: 0 });
    // The last day brings the bonus with it.
    await allPaid((paid += day === 14 ? 2 : 1));
    // A hold is good for 8 days and two hours.
    if (day === 10) {
      const holds = () => sql(`SELECT string_agg(status, ',' ORDER BY idx) FROM tranche WHERE campaign_id = '${c.id}'`);
      await expect.poll(holds, { timeout: 180_000 }).not.toContain("received,received,received");
      console.log(`  day 10, the first holds are over: ${holds()}`);
    }
  }
  console.log("  14 days handed in, approved and paid over Fiber, and the bonus");

  passHours(c.id, 24);
  await stays.page.goto(`${BASE}/tasks`);
  await expect(stays.page.getByText(/You did your 14 days/)).toBeVisible({ timeout: 15_000 });
  await snap(stays.page, "pl-t-done");
  await nav(stays.page, "My payouts");
  await expect(stays.page.getByText("Completion bonus").first()).toBeVisible({ timeout: 15_000 });
  await snap(stays.page, "pl-t-payouts");
  await bp.goto(bUrl);
  await expect(bp.getByText("14 days done").first()).toBeVisible({ timeout: 15_000 });
  await snap(bp, "pl-b-done");

  await bp.goto(`${BASE}/build/${c.id}`);
  await bp.getByRole("button", { name: "More actions" }).click();
  await bp.getByRole("menuitem", { name: "Close campaign" }).click();
  await expect(bp.getByText(/Apply for production in Play Console before you close/)).toBeVisible();
  await snap(bp, "pl-b-close");
  await bp.getByRole("button", { name: "Close and return unused budget" }).click();
  await expect.poll(() => sql(`SELECT status FROM campaign WHERE id = '${c.id}'`), { timeout: 180_000 }).toBe("closed");
  await expect.poll(() => sql(`SELECT count(*) FROM tranche WHERE campaign_id = '${c.id}' AND status IN ('received', 'settling', 'requested')`), { timeout: 120_000 }).toBe("0");
  // Every shannon collected went to a tester or goes back to the builder.
  await expect
    .poll(() => sql(`SELECT (SELECT coalesce(sum(amount_shannons), 0) FROM tranche WHERE campaign_id = '${c.id}' AND status = 'settled') - (SELECT coalesce(sum(amount_shannons), 0) FROM payout WHERE campaign_id = '${c.id}')`), { timeout: 60_000 })
    .toBe("0");
  const sums = sql(`SELECT string_agg(kind || ' ' || n || ' x ' || ckb || ' CKB', ', ') FROM (SELECT kind, count(*) n, round(sum(amount_shannons) / 100000000, 2) ckb FROM payout WHERE campaign_id = '${c.id}' GROUP BY kind) x`);
  console.log(`  closed; collected equals paid plus returned: ${sums}`);
  for (const t of people) await t.ctx.close();
  await bp.context().close();
}

/**
 * Four people join at the same second, and one of them reloads the page while the hub and the wallet are still agreeing
 * on the channel. Every wallet has to get ready by itself: no error, no button to press, and nothing left behind on
 * the hub. Hardest with one coin in the hub's wallet and PROBA_HUB_CELLS=0 on the API (nobody splits it).
 */
async function crowd() {
  const step = {
    kind: "custom",
    title: "First look",
    instructions: "Open the shop and look around.",
    priceUsd: 0.1,
    maxPerTester: 1,
    custom: { doneRule: "The answer names one thing on the first screen.", proofs: [{ id: "p1", type: "text", label: "What did you see first?", format: "free" }], review: "builder", claimWindowS: 7200, reviewWindowS: 86_400, device: "any", daily: false },
  };
  const names = ["Crowd Ada", "Crowd Ben", "Crowd Cleo", "Crowd Dan"];
  const c = await labCampaign({ template: "custom", title: "Journey: everybody at once", durationDays: 3, demoClock: false, testers: names.length, steps: [step] });
  const people = await Promise.all(names.map((n) => profile(n.toLowerCase().replace(" ", "-"))));
  const t0 = Date.now();
  const at = () => `${Math.round((Date.now() - t0) / 1000)} s`;
  const results = await Promise.allSettled(
    people.map(async ({ page }, i) => {
      const name = names[i]!;
      await page.goto(`${BASE}/c/${c.slug}`);
      await page.getByRole("link", { name: "Join with a passkey" }).click();
      await page.getByLabel("Display name").fill(name);
      await page.getByRole("button", { name: "Create passkey and continue" }).click();
      await expect(page.getByRole("heading", { name: /You joined/ })).toBeVisible({ timeout: 60_000 });
      let last = "";
      let reloaded = i !== names.length - 1;
      while (!(await page.locator("a.wallet-chip.ready").isVisible().catch(() => false))) {
        const detail = (await page.locator(".sp-detail").first().innerText({ timeout: 500 }).catch(() => "")).replace(/\s+/g, " ");
        if (detail && detail !== last) console.log(`  ${at()} ${name}: ${(last = detail)}`);
        if (await page.getByText("Setup stopped").isVisible().catch(() => false)) {
          const why = await page.locator("main").getByRole("alert").first().innerText().catch(() => "");
          await snap(page, `cr-stopped-${i}`);
          throw new Error(`${name}: ${why.replace(/\s+/g, " ")} after ${at()}`);
        }
        if (!reloaded && /agreeing terms|building the funding/.test(detail)) {
          reloaded = true;
          console.log(`  ${at()} ${name} reloads the page`);
          await page.reload();
        }
        const locked = page.locator("button.wallet-chip.locked");
        if (reloaded && i === names.length - 1 && (await locked.isVisible().catch(() => false))) await locked.click({ timeout: 5000 }).catch(() => undefined);
        if (Date.now() - t0 > 900_000) throw new Error(`${name}: not ready after ${at()}: ${last}`);
        await page.waitForTimeout(250);
      }
      if (!reloaded) throw new Error(`${name}: the channel opened before the page could be reloaded; run it again`);
      console.log(`  ${at()} ${name}: wallet ready`);
      await snap(page, `cr-ready-${i}`);
    }),
  );
  const failed = results.flatMap((r) => (r.status === "rejected" ? [String((r.reason as Error).message)] : []));
  if (failed.length) throw new Error(failed.join("\n"));
  // The half-made channel of the reloaded page holds one of the hub's coins until the hub lets go of it.
  const halfMade = async () => (await rpc<{ channels: Array<{ state: { state_name: string } }> }>("hub", "list_channels", {})).channels.filter((x) => /Negotiating|Collaborating|SigningCommitment/i.test(x.state.state_name)).length;
  await expect.poll(halfMade, { timeout: 8 * 60_000, intervals: [5000] }).toBe(0);
  console.log(`  ${at()} nothing half made is left on the hub`);
  for (const p of people) await p.ctx.close();
}

if (mode === "tester") await tester(arg!);
else if (mode === "custom") await custom();
else if (mode === "media") await media();
else if (mode === "running") await running();
else if (mode === "limits") await limits();
else if (mode === "market") await market();
else if (mode === "practice") await practice();
else if (mode === "play-run") await playRun();
else if (mode === "crowd") await crowd();
else if (mode === "closed-mainnet") await closedMainnet();
else if (mode === "cash-out") await cashOutOnChain();
else if (mode === "closed-channel") await closedChannel(arg === "frozen");
else if (mode === "app-confirm") await appConfirms();
else if (mode === "failures") await failures(arg!);
else if (mode === "bugbash") await bugBash(arg!);
else if (mode === "playpass") await playPass(arg!);
else if (mode === "custodial") await custodial(arg!);
else if (mode === "partner-pay") await partnerPay();
else if (mode === "signin") await signInAgain();
else if (mode === "operator-invite") await operatorInvite(arg!);
else if (mode === "mainnet-rules") await mainnetRules(arg!);
else if (mode === "mainnet-tester") await mainnetTester(arg!);
else if (mode === "reload-payout") await reloadDuringPayout(arg!);
else if (mode === "record") {
  // A step recorded in the page (Chrome's screen capture), uploaded, submitted, approved and paid.
  const b = await builderSetup(arg!);
  const t = await testerFirstRun(b.slug, { record: true });
  await nav(b.page, "Campaigns");
  await b.page.getByRole("link", { name: "Journey: sample shop first run" }).first().click();
  await b.page.getByRole("main").getByRole("link", { name: /Review queue/ }).click();
  await b.page.locator("button.review-item").first().click();
  await snap(b.page, "b-review-recorded");
  await b.page.getByRole("button", { name: "Approve and pay" }).click();
  await nav(t.page, "My payouts");
  await expect(t.page.locator("article.receipt-card").filter({ hasText: "First run" })).toBeVisible({ timeout: 60_000 });
  await snap(t.page, "t-paid-recorded");
  await t.ctx.close();
  await b.ctx.close();
}
else if (mode === "budget-change") {
  await budgetChange(arg!);
} else if (mode === "builder") {
  const b = await builderSetup(arg!);
  const t = await testerFirstRun(b.slug);
  await builderReviewAndClose(b, t.page);
  // Keep the builder's wallet open long enough to issue its refund invoice and receive the refund.
  await nav(b.page, "Wallet");
  // Only a paid refund renders as a receipt card (with payment hash and preimage).
  await expect(b.page.locator("article.receipt-card").filter({ hasText: "Refund of unused budget" })).toBeVisible({ timeout: 300_000 });
  await snap(b.page, "b-wallet-refund");
  await t.ctx.close();
  await b.ctx.close();
} else throw new Error("usage: journey-real.ts tester <slug> | builder <app-node-pubkey> | budget-change <app-node-pubkey> | failures <app-node-pubkey>");
console.log("journey passed");
process.exit(0);
