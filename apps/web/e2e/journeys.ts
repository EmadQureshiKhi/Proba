/**
 * Mock-mode journeys, end to end through the real screens:
 *   builder: sign up -> template -> editor -> tranches -> fund -> publish -> live dashboard -> approve -> close
 *   tester:  campaign link -> sign up -> join -> pay the app step -> paid receipt -> earnings
 *   custom:  a built-in step made the builder's own, a campaign from scratch refused by the policy, then live;
 *            a tester runs out of tries on one step and is paid on another
 *   app:     a campaign whose steps the app confirms opens for publishing only once each event was tested; a tester is
 *            paid without submitting anything, also with Proba closed in between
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
  await expect(page.getByText("Paid. The preimage proves the payment")).toBeVisible();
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

async function custom(page: Page) {
  await page.goto(`${BASE}/build/new/validation_pack?mock-reset=1&mock-as=builder&mock-speed=fast`);
  // A built-in step becomes the builder's own, with everything it had.
  const step = (n: number) => page.locator("article.step-card").nth(n);
  await step(0).getByRole("button", { name: "Change the proof or who checks it" }).click();
  await expect(step(0).getByLabel("What counts as done")).not.toHaveValue("");
  await expect(step(0).getByLabel("Proof 1", { exact: true })).toHaveValue("recording");

  await page.goto(`${BASE}/build/new/custom`);
  // The error that appears on leaving a field must not move the button being pressed from under the pointer.
  await step(0).getByLabel("What counts as done").focus();
  await step(0).getByRole("button", { name: "Add another proof" }).click({ delay: 120 });
  await expect(step(0).getByLabel("Proof 2", { exact: true })).toBeVisible();
  await expect(step(0).locator(".field-error").first()).toBeVisible();
  await step(0).getByRole("button", { name: "Remove proof 2" }).click();
  await page.getByLabel("Campaign title").fill("Lantern: one number");
  await page.getByLabel("App address").fill("https://lantern.example");
  await page.getByLabel("How many testers").fill("1");
  await step(0).getByLabel("Step title").fill("Leave a five star rating");
  await step(0).getByLabel("Instructions for testers").fill("Tell us your score.");
  await step(0).getByLabel("What counts as done").fill("The score is above one hundred.");
  await step(0).getByLabel("Proof 1", { exact: true }).selectOption("text");
  await step(0).getByLabel("Kind of answer").selectOption("number");
  await page.getByRole("button", { name: "Save and fund" }).click();
  await expect(page.getByText(/This step is not allowed on Proba/).first()).toBeVisible();
  await step(0).getByLabel("Step title").fill("Write your score");
  // Days and review time share one budget hold: the longest review leaves fewer days.
  await page.getByLabel("How many days it runs").fill("7");
  await page.getByRole("button", { name: "Save and fund" }).click();
  await expect(page.getByText(/between 1 and \d+ days/)).toBeVisible();
  await page.getByLabel("How many days it runs").fill("2");
  await page.getByRole("button", { name: "Save and fund" }).click();
  await expect(page.getByRole("heading", { name: "Lock the budget" })).toBeVisible();
  console.log("custom: policy and days refused, then saved");

  await page.goto(`${BASE}/c/lantern-levels-t5n7?mock-as=tester&mock-speed=fast`);
  await page.goto(`${BASE}/tasks`);
  await page.getByRole("link", { name: "Start: Win the daily code" }).click();
  await page.getByRole("button", { name: "Start this step" }).click();
  const answer = page.getByRole("textbox", { name: "Your answer" });
  await answer.fill("LNTRN-9999");
  await page.getByRole("button", { name: "Submit step" }).click();
  await expect(page.getByText(/You have 4 tries left/).first()).toBeVisible();
  // Leaving and coming back keeps the tries used and what was typed.
  await page.reload();
  await expect(answer).toHaveValue("LNTRN-9999");
  for (const left of ["3 tries", "2 tries", "1 try"]) {
    await answer.fill(`LNTRN-88${left[0]}`);
    await page.getByRole("button", { name: "Submit step" }).click();
    await expect(page.getByText(new RegExp(`You have ${left} left`)).first()).toBeVisible();
  }
  await answer.fill("LNTRN-0000");
  await page.getByRole("button", { name: "Submit step" }).click();
  await expect(page.getByText("No tries left for this step")).toBeVisible();
  console.log("custom: five wrong codes end the step");

  await page.goto(`${BASE}/tasks`);
  await page.getByRole("link", { name: "Start: Share your result page" }).click();
  await page.getByRole("button", { name: "Start this step" }).click();
  await page.getByLabel("The app's invoice").fill(`fibt1000${"q8".repeat(40)}`);
  await page.getByRole("button", { name: "Pay with my wallet" }).click({ timeout: 30_000 });
  await expect(page.getByText("Paid. The preimage proves the payment")).toBeVisible();
  await page.getByRole("textbox", { name: "Link" }).fill("https://lantern.example/r/nia");
  await answer.fill("A cheaper pack of three.");
  await page.getByRole("button", { name: "Submit step" }).click();
  await expect(page.getByText(/Submitted for review|In review/).first()).toBeVisible({ timeout: 10_000 });
  console.log("custom: payment, link and answer handed in");
}

async function app(page: Page) {
  await page.goto(`${BASE}/build?mock-reset=1&mock-as=builder&mock-speed=fast`);
  await page.getByRole("link", { name: /Comet: first flight/ }).first().click();
  const publish = page.getByRole("button", { name: "Publish campaign" });
  await expect(publish).toBeDisabled();
  await page.getByRole("main").getByRole("link", { name: "Connect your app" }).click();
  await expect(page.getByText("2 events still to test")).toBeVisible();
  const key = page.getByLabel("Signing key", { exact: true });
  await page.getByRole("button", { name: "Make the key" }).click();
  await expect(key).toHaveText(/^proba_testnet_[0-9a-f]{64}$/);
  await page.getByRole("button", { name: "Hide" }).click();
  await expect(key).toHaveText(/^proba_testnet_•+$/);
  await expect(page.getByText("1 event still to test")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText("Your app reaches Proba")).toBeVisible({ timeout: 10_000 });
  await page.getByRole("link", { name: "Back to the budget" }).click();
  await page.getByRole("checkbox").check();
  await publish.click();
  await expect(page.getByRole("heading", { name: "Your campaign is live" })).toBeVisible();
  const slug = (await page.locator(".share-url").innerText()).replace(/^.*\/c\//, "");
  console.log("app: both events tested, then published");

  await page.goto(`${BASE}/c/${slug}?mock-as=guest&mock-speed=fast`);
  await page.getByRole("link", { name: "Join with a passkey" }).click();
  await page.getByLabel("Display name").fill("Nia T.");
  await page.getByRole("button", { name: "Create passkey and continue" }).click();
  await expect(page.getByRole("heading", { name: /You joined/ })).toBeVisible({ timeout: 10_000 });
  const start = async (title: string) => {
    await page.goto(`${BASE}/tasks`);
    await page.getByRole("link", { name: `Start: ${title}` }).click();
    await page.getByRole("button", { name: "Start this step" }).click();
    await expect(page.getByText("Waiting for the app")).toBeVisible();
  };
  await start("Finish the tutorial");
  await expect(page.getByRole("button", { name: "Submit step" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Paid" })).toBeVisible({ timeout: 40_000 });
  console.log("app: confirmed and paid with nothing to submit");

  await start("Fly with a friend");
  const submit = page.getByRole("button", { name: "Submit step" });
  await page.getByRole("textbox", { name: "Your answer" }).fill("The invite link was hard to find.");
  await expect(submit).toBeDisabled();
  await expect(page.getByText(/The app confirmed it/)).toBeVisible({ timeout: 15_000 });
  await submit.click();
  await expect(page.getByText(/Submitted for review|In review/).first()).toBeVisible({ timeout: 10_000 });
  console.log("app: confirmed, answered and handed in for review");
}

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.on("pageerror", (e) => console.log("PAGE ERROR", e.message));
  const slug = await builder(page);
  await tester(page, slug);
  await review(page);
  await custom(page);
  await app(page);
  console.log("journeys passed");
} finally {
  await browser.close();
}
