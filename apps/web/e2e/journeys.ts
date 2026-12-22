/**
 * Mock-mode journeys, end to end through the real screens:
 *   builder: sign up -> template -> editor -> tranches -> fund -> publish -> live dashboard -> approve -> close
 *   tester:  campaign link -> sign up -> join -> pay the app step -> paid receipt -> earnings
 * Run the mock dev server first, then:  npx tsx apps/web/e2e/journeys.ts
 */
import { chromium, expect, type Page } from "@playwright/test";

const BASE = process.env.PROBA_WEB_URL ?? "http://127.0.0.1:42050";

async function builder(page: Page): Promise<string> {
  await page.goto(`${BASE}/?mock-reset=1&mock-clear=1&mock-as=guest&mock-latency=60&mock-speed=fast`);
  await page.getByRole("link", { name: /I build apps/ }).click();
  await page.getByLabel("Display name").fill("Lantern Games");
  await page.getByRole("button", { name: "Create passkey and continue" }).click();
  await expect(page.getByRole("heading", { name: "Pick a template" })).toBeVisible();
  await page.getByRole("link", { name: "Use template" }).first().click();
  await page.getByLabel("Campaign title").fill("Lantern: first run");
  await page.getByLabel("App address").fill("https://lantern.example");
  await page.getByLabel("App's Fiber node public key").fill(`02${"ab".repeat(32)}`);
  await page.getByRole("button", { name: "Save and fund" }).click();
  await expect(page.getByRole("heading", { name: "Lock the budget" })).toBeVisible();
  await page.getByRole("button", { name: /Create 3 hold invoices/ }).click();
  await expect(page.getByText("Waiting for payment").first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Fund with my wallet" })).toBeEnabled({ timeout: 20_000 });
  await page.getByRole("button", { name: "Fund with my wallet" }).click();
  await expect(page.getByText("Locked, not sent").nth(3)).toBeVisible({ timeout: 15_000 });
  await page.getByRole("button", { name: "Publish campaign" }).click();
  await expect(page.getByText("Confirm the policy line to publish.")).toBeVisible();
  await page.getByRole("checkbox").check();
  await page.getByRole("button", { name: "Publish campaign" }).click();
  await expect(page.getByRole("heading", { name: "Your campaign is live" })).toBeVisible();
  const link = await page.locator(".share-url").innerText();
  console.log("builder: live at", link);
  return link.replace(/^.*\/c\//, "");
}

async function tester(page: Page, slug: string) {
  await page.goto(`${BASE}/c/${slug}?mock-as=guest&mock-speed=fast`);
  await page.getByRole("link", { name: "Join with a passkey" }).click();
  await page.getByLabel("Display name").fill("Nia T.");
  await page.getByRole("button", { name: "Create passkey and continue" }).click();
  await expect(page.getByRole("heading", { name: /You joined/ })).toBeVisible({ timeout: 10_000 });
  await page.goto(`${BASE}/tasks`);
  await page.getByRole("link", { name: "Start: Make a payment" }).click();
  await page.getByRole("button", { name: "Start this step" }).click();
  // The builder's app has its own node: a wrong invoice is refused in words, then the app's own is accepted.
  await page.getByLabel("The app's invoice").fill("fibb1000somemainnetinvoice");
  await expect(page.getByText(/This is a mainnet invoice/)).toBeVisible();
  const invoice = `fibt1000${"q8".repeat(40)}`;
  await page.getByLabel("The app's invoice").fill(invoice);
  await page.getByLabel("Preimage").fill("1234");
  await page.getByRole("button", { name: "Check the payment" }).click();
  await expect(page.getByText(/The preimage does not match this invoice/)).toBeVisible();
  await page.getByRole("button", { name: "Pay with my wallet" }).click({ timeout: 30_000 });
  await expect(page.getByText("Paid. The preimage proves it")).toBeVisible();
  await page.getByRole("button", { name: "Submit step" }).click();
  await expect(page.getByRole("heading", { name: "Paid" })).toBeVisible({ timeout: 10_000 });
  await page.getByRole("link", { name: "See the receipt" }).click();
  await expect(page.getByText("Receipts")).toBeVisible();
  console.log("tester: paid and receipt shown");
}

async function review(page: Page) {
  // Fresh seed (demo-clock reviews auto-approve within a minute): approve one submission, then close.
  await page.goto(`${BASE}/build?mock-reset=1&mock-as=builder`);
  await page.getByRole("link", { name: /Harbor Pay/ }).click();
  await page.getByRole("main").getByRole("link", { name: /Review queue/ }).click();
  await page.getByRole("button", { name: /Linh T\./ }).click();
  await page.getByRole("button", { name: "Approve and pay" }).click();
  await expect(page.getByText(/Approved\. Paying/)).toBeVisible();
  await page.getByRole("link", { name: "Harbor Pay: first run and checkout" }).click();
  await page.getByRole("button", { name: "Close campaign" }).click();
  await page.getByRole("button", { name: "Close and return unused budget" }).click();
  await expect(page.getByText(/Closed, \d+ submissions? in review/)).toBeVisible();
  console.log("builder: approved, closed with submissions in review");
}

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.on("pageerror", (e) => console.log("PAGE ERROR", e.message));
  const slug = await builder(page);
  await tester(page, slug);
  await review(page);
  console.log("journeys passed");
} finally {
  await browser.close();
}
