/**
 * Passkey routes in real browser engines, against the running local stack: what each browser is offered before the
 * click, and what happens when a passkey cannot do its job.
 *
 *   npx tsx tests/e2e/passkeys.ts            Chromium (virtual authenticators), Firefox and WebKit
 *
 * PROBA_WEB_URL: the site (testnet rules). PROBA_MAINNET_RULES_URL: the same app built with VITE_PROBA_RULES=mainnet;
 * its checks are skipped when unset. The API must list that origin in PUBLIC_ORIGINS_EXTRA.
 */
import { chromium, expect, firefox, webkit, type Browser, type BrowserContextOptions, type CDPSession, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import path from "node:path";

const OUT = process.env.PROBA_JOURNEY_OUT ?? path.join(path.resolve(import.meta.dirname, "../.."), ".data", "journey", "passkeys");
const BASE = process.env.PROBA_WEB_URL ?? "http://localhost:42000";
const MAINNET_RULES = process.env.PROBA_MAINNET_RULES_URL;
mkdirSync(OUT, { recursive: true });

type Authenticator = { platform?: boolean; prf?: boolean };

const browser: Browser = await chromium.launch();

async function open(auth: Authenticator | null, opts: BrowserContextOptions = {}): Promise<{ page: Page; cdp: CDPSession; id: string | null }> {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, ...opts });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log(`  PAGE ERROR ${e.message}`));
  const cdp = await ctx.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const id = auth ? await authenticator(cdp, auth) : null;
  return { page, cdp, id };
}
async function authenticator(cdp: CDPSession, a: Authenticator): Promise<string> {
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: a.platform === false ? "hybrid" : "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: a.prf !== false, automaticPresenceSimulation: true },
  });
  return authenticatorId;
}
const snap = (page: Page, name: string) => page.screenshot({ path: path.join(OUT, `${name}.png`), fullPage: true });
async function fill(page: Page, name = "Passkey Check") {
  await page.getByLabel("Display name").fill(name);
}
async function check(name: string, run: () => Promise<void>) {
  try {
    await run();
    console.log(`ok   ${name}`);
  } catch (err) {
    process.exitCode = 1;
    console.log(`FAIL ${name}\n     ${(err as Error).message.split("\n").slice(0, 6).join("\n     ")}`);
  }
}

const TELEGRAM_ANDROID = "Mozilla/5.0 (Linux; Android 15; Pixel 7 Build/AP4A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/140.0.0.0 Mobile Safari/537.36 Telegram-Android/12.1.0 (Google Pixel 7; Android 15; SDK 35; HIGH)";
const INSTAGRAM_IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 380.0.0.28.84 (iPhone15,3; iOS 18_4; en_US)";
const phone = (userAgent: string): BrowserContextOptions => ({ userAgent, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });



await check("computer with its own unlock: this device first, the phone second", async () => {
  const { page } = await open({});
  await page.goto(`${BASE}/signup?role=tester`);
  await expect(page.getByRole("button", { name: "Create passkey and continue" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Use my phone instead" })).toBeVisible();
  await snap(page, "signup-device");
  await page.goto(`${BASE}/signin`);
  await expect(page.getByText(/this is localhost/)).toBeVisible();
  await snap(page, "signin");
  await page.context().close();
});

await check("computer without one: the phone first, and signing up with it works", async () => {
  const { page, cdp } = await open(null);
  await page.goto(`${BASE}/signup?role=tester`);
  await expect(page.getByRole("button", { name: "Continue with my phone" })).toBeVisible();
  await snap(page, "signup-phone-first");
  await authenticator(cdp, { platform: false });
  await fill(page);
  await page.getByRole("button", { name: "Continue with my phone" }).click();
  await expect(page).toHaveURL(/\/tasks/, { timeout: 30_000 });
  await page.context().close();
});

for (const [name, ua, label] of [["Telegram on Android", TELEGRAM_ANDROID, "Open in Chrome"], ["Instagram on iPhone", INSTAGRAM_IPHONE, "Open in Safari"]] as const) {
  await check(`${name}: sent to a full browser before the form, with the page's own link`, async () => {
    const { page } = await open(null, phone(ua));
    await page.goto(`${BASE}/signup?role=tester&next=%2Fc%2Fshop%3Fjoin%3D1`);
    const link = page.getByRole("link", { name: label });
    await expect(link).toBeVisible();
    expect(await link.getAttribute("href")).toContain("/signup?role=tester&next=%2Fc%2Fshop%3Fjoin%3D1");
    await expect(page.getByLabel("Display name")).toBeHidden();
    await snap(page, `inapp-${label.split(" ").pop()!.toLowerCase()}`);
    await page.goto(`${BASE}/signin`);
    await expect(page.getByRole("link", { name: label })).toBeVisible();
    await page.context().close();
  });
}

await check("wallet unlock after a reload: a passkey that is not there offers the phone, then unlocks", async () => {
  const { page, cdp, id } = await open({});
  await page.goto(`${BASE}/signup?role=tester`);
  await fill(page);
  await page.getByRole("button", { name: "Create passkey and continue" }).click();
  await expect(page).toHaveURL(/\/tasks/, { timeout: 30_000 });
  const { credentials } = await cdp.send("WebAuthn.getCredentials", { authenticatorId: id! });
  expect(credentials).toHaveLength(1);
  await page.reload();
  // Once, the browser refuses at once, as some Windows setups do; the passkey itself is fine.
  await page.evaluate(() => {
    const get = navigator.credentials.get.bind(navigator.credentials);
    navigator.credentials.get = () => {
      navigator.credentials.get = get;
      return Promise.reject(new DOMException("The operation either timed out or was not allowed.", "NotAllowedError"));
    };
  });
  await page.locator("button.wallet-chip.locked").click();
  await expect(page.getByRole("dialog").getByText("Your wallet is still locked")).toBeVisible({ timeout: 90_000 });
  await snap(page, "unlock-problem");
  await page.getByRole("dialog").getByRole("button", { name: "Use my phone" }).click();
  await expect(page.locator("button.wallet-chip.locked")).toBeHidden({ timeout: 30_000 });
  await expect(page.getByRole("dialog")).toBeHidden();
  await page.context().close();
});

await check("testnet: a passkey without key support still gets a wallet, kept in this browser, and says so", async () => {
  const { page } = await open({ prf: false });
  await page.goto(`${BASE}/signup?role=tester`);
  await fill(page);
  await page.getByRole("button", { name: "Create passkey and continue" }).click();
  await expect(page.getByText("Your wallet key is kept in this browser")).toBeVisible({ timeout: 30_000 });
  await snap(page, "testnet-no-prf");
  await page.context().close();
});

await check("a passkey Proba does not know: says so, and names the other site", async () => {
  const { page } = await open({});
  await page.goto(`${BASE}/signin`);
  await page.route("**/api/auth/login/verify", (r) => r.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: { code: "unknown_passkey", message: "No Proba account on this site uses that passkey. Pick another passkey, or create an account." } }) }));
  await page.evaluate(async () => {
    await navigator.credentials.create({ publicKey: { challenge: new Uint8Array(32), rp: { id: "localhost", name: "x" }, user: { id: new Uint8Array(8), name: "x", displayName: "x" }, pubKeyCredParams: [{ type: "public-key", alg: -7 }], authenticatorSelection: { residentKey: "required" } } });
  });
  await page.getByRole("button", { name: "Sign in with passkey" }).click();
  await expect(page.getByText("No Proba account on this site uses that passkey")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText("No passkey offered, or not the right one?")).toBeVisible();
  await snap(page, "signin-unknown");
  await page.context().close();
});

if (MAINNET_RULES) {
  await check("mainnet rules: a passkey that cannot hold a wallet makes no account, and the next one works", async () => {
    const { page, cdp, id } = await open({ prf: false });
    await page.goto(`${MAINNET_RULES}/signup?role=tester`);
    await fill(page);
    const verify: string[] = [];
    page.on("request", (r) => void (r.url().endsWith("/register/verify") && verify.push(r.url())));
    await page.getByRole("button", { name: "Create passkey and continue" }).click();
    await expect(page.getByText("That passkey can't hold a mainnet wallet")).toBeVisible({ timeout: 30_000 });
    expect(verify).toEqual([]);
    expect(await page.evaluate(async () => (await fetch("/api/me")).status)).toBe(401);
    await snap(page, "mainnet-no-prf");
    await cdp.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId: id! });
    await authenticator(cdp, {});
    await page.getByRole("button", { name: "Create passkey and continue" }).click();
    await expect(page).toHaveURL(/\/tasks/, { timeout: 30_000 });
    await page.context().close();
  });

  await check("mainnet rules: a passkey that opens another wallet stops it and offers both ways to unlock", async () => {
    const { page } = await open({});
    await page.route("**/api/me/node", (r) => r.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: { code: "other_wallet", message: "Your passkey opened a different wallet from the one on your account." } }) }));
    await page.goto(`${MAINNET_RULES}/signup?role=tester`);
    await fill(page);
    await page.getByRole("button", { name: "Create passkey and continue" }).click();
    await expect(page).toHaveURL(/\/tasks/, { timeout: 30_000 });
    await expect(page.getByText("Wallet locked").first()).toBeVisible({ timeout: 60_000 });
    await page.goto(`${MAINNET_RULES}/wallet`);
    await page.getByRole("button", { name: "Unlock wallet" }).last().click();
    await expect(page.getByText("Your passkey opened a different wallet")).toBeVisible({ timeout: 60_000 });
    await snap(page, "mainnet-other-wallet");
    await page.unroute("**/api/me/node");
    await page.getByRole("button", { name: "Unlock on this device" }).click();
    await expect(page.getByText("Your passkey opened a different wallet")).toBeHidden({ timeout: 60_000 });
    await expect(page.getByText(/Your wallet is ready|Setting up your wallet|ready to earn/).first()).toBeVisible({ timeout: 90_000 });
    await page.context().close();
  });
}
await browser.close();

for (const [name, engine] of [["Firefox", firefox], ["WebKit (Safari)", webkit]] as const) {
  await check(`${name}: sign-up and sign-in open with a route, no errors`, async () => {
    const b = await engine.launch();
    // Playwright's newest WebKit starts on macOS 14 but never opens a page: say so instead of hanging.
    const page = await Promise.race([b.newPage({ viewport: { width: 1280, height: 900 } }), new Promise<null>((r) => setTimeout(() => r(null), 20_000))]);
    if (!page) throw new Error("this browser build never opened a page here: run an older Playwright's WebKit against the same pages");
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    for (const p of ["/signup?role=tester", "/signin"]) {
      await page.goto(`${BASE}${p}`);
      await expect(page.getByRole("button", { name: /Create passkey and continue|Sign in with passkey|Continue with my phone|Copy this page's link/ }).first()).toBeVisible({ timeout: 15_000 });
      await snap(page, `${engine.name()}-${p.slice(1, 7)}`);
    }
    expect(errors).toEqual([]);
    await b.close();
  });
}
process.exit();
