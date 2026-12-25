/**
 * Mock-mode journeys, end to end through the real screens:
 *   builder: sign up -> template -> editor -> tranches -> fund -> publish -> live dashboard -> approve -> close
 *   tester:  campaign link -> sign up -> join -> pay the app step -> paid receipt -> earnings
 *   custom:  a built-in step made the builder's own, a campaign from scratch refused by the policy, then live;
 *            a tester runs out of tries on one step and is paid on another
 *   app:     a campaign whose steps the app confirms opens for publishing only once each event was tested; a tester is
 *            paid without submitting anything, also with Proba closed in between
 *   running: the app breaks: a tester says so, the builder pauses and answers, the tester goes on and is paid; a step
 *            handed in late waits for the builder
 *   limits: three steps at a time, stopping a step, a day's wait after three tries, a lost place taken again, and a
 *           builder who takes no new steps from a tester and changes their mind
 *   market:  the public list filtered and shared by its address; a builder tags a funded campaign without touching the
 *            holds and takes one off the list; a report, an operator's decision and what everybody reads of it
 *   wallet:  a channel closes with the page open: a new one opens by itself and its owner is told; the old balance is on
 *            its way back, then back; a cash-out takes what lies at the wallet's address along
 *   play:    a Google Play run: the test's link, a tester's Google account, the builder's list, the first step and day
 *            one on a phone, and several days approved together
 * Run the mock dev server first, then:  npx tsx apps/web/e2e/journeys.ts [review|custom|app|running|limits|market|wallet|play]
 * PROBA_BROWSER=webkit|firefox walks them in another engine.
 */
import { chromium, devices, expect, firefox, webkit, type Page } from "@playwright/test";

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
  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Close campaign" }).click();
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

/** What the other side does meanwhile, in the same mock: one browser cannot be two people at once. */
async function as(page: Page, name: string, path: string, body: object) {
  await page.evaluate(
    async ([name, path, body]) => {
      const m = (window as unknown as { probaMock: { save: () => void; db: () => { sessionId: string | null; accounts: Array<{ id: string; displayName: string }> } } }).probaMock;
      const d = m.db();
      const was = d.sessionId;
      d.sessionId = d.accounts.find((a) => a.displayName === name)!.id;
      const res = await fetch(path, { method: "POST", body: JSON.stringify(body) });
      d.sessionId = was;
      m.save();
      if (!res.ok) throw new Error(await res.text());
    },
    [name, path, body] as const,
  );
}

async function running(page: Page) {
  await page.goto(`${BASE}/tasks?mock-reset=1&mock-as=tester&mock-speed=fast`);
  await page.getByRole("link", { name: "Start: Show your best score" }).click();
  await page.getByRole("button", { name: "Start this step" }).click();
  await expect(page.getByText("Your one-time code")).toBeVisible();
  const campaign = new URL(page.url()).pathname.split("/")[2]!;

  await page.getByRole("button", { name: "The app isn't working?" }).click();
  await page.getByRole("radio", { name: "It shows an error or crashes" }).check();
  await page.getByRole("button", { name: "Tell the builder" }).click();
  await expect(page.getByText("Say in a few words what happens.")).toBeVisible();
  await page.getByLabel("In your words").fill("The profile page stays empty.");
  await page.getByRole("button", { name: "Tell the builder" }).click();
  await expect(page.getByText(/You told Harbor Labs/)).toBeVisible();

  // The page follows the pause and the answer without a reload.
  await as(page, "Harbor Labs", `/api/campaigns/${campaign}/pause`, { note: "Our server is being repaired." });
  await expect(page.getByText(/Your time stands still/).first()).toBeVisible();
  await expect(page.getByText('"Our server is being repaired."')).toBeVisible();
  await page.goto(`${BASE}/tasks`);
  await expect(page.getByRole("link", { name: "Start: Finish level one" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: /Show your best score/ })).toBeVisible();

  await page.goto(`${BASE}/build/${campaign}?mock-as=builder`);
  await expect(page.getByText("2 reports that your app isn't working")).toBeVisible();
  await expect(page.getByText('"The profile page stays empty."')).toBeVisible();
  await page.getByRole("button", { name: "It works again" }).click();
  await page.getByLabel(/Your answer/).fill("Update the app first.");
  await page.getByRole("button", { name: "Tell them" }).click();
  await expect(page.getByText(/reports that your app isn't working/)).toHaveCount(0);
  await page.getByRole("button", { name: "Continue campaign" }).click();
  await page.getByRole("button", { name: "More actions" }).click();
  await expect(page.getByRole("menuitem", { name: "Pause campaign" })).toBeVisible();
  await page.keyboard.press("Escape");
  console.log("running: problem told, paused, answered and going on");

  await page.goto(`${BASE}/tasks?mock-as=tester`);
  await page.getByRole("link", { name: /Show your best score/ }).click();
  await expect(page.getByText("Harbor Labs says the app works again")).toBeVisible();
  await expect(page.getByText(/Reserved for you until/).first()).toBeVisible();

  // The time runs out while the page is open; what was done is still taken.
  await page.evaluate(() => {
    const m = (window as unknown as { probaMock: { save: () => void; db: () => { claims: Array<{ status: string; expiresAt: string }> } } }).probaMock;
    for (const c of m.db().claims) if (c.status === "active") c.expiresAt = new Date(Date.now() - 1000).toISOString();
    m.save();
  });
  await page.reload();
  await page.getByRole("button", { name: "Hand it in late" }).click();
  await expect(page.getByText(/Accepted until/).first()).toBeVisible();
  const picture = async (n: number) => ({ name: `score-${n}.png`, mimeType: "image/png", buffer: await page.screenshot({ clip: { x: 0, y: 0, width: 900 + n, height: 600 } }) });
  await page.locator('input[type=file][accept*="image"]').setInputFiles([await picture(1), await picture(2)]);
  await expect(page.getByText(/^2 added/)).toBeVisible({ timeout: 15_000 });
  await page.getByRole("button", { name: "Submit step" }).click();
  await expect(page.getByText(/Submitted for review|In review/).first()).toBeVisible({ timeout: 10_000 });

  await page.goto(`${BASE}/build/${campaign}/review?mock-as=builder`);
  await page.getByRole("button", { name: /Wanjiru K\..*Show your best score/ }).click();
  await expect(page.getByText(/after the time ran out/)).toBeVisible();
  await page.getByRole("button", { name: "Approve and pay" }).click();
  await expect(page.getByText(/Approved\. Paying/)).toBeVisible();
  console.log("running: handed in late, looked at and paid");
}

async function limits(page: Page) {
  await page.goto(`${BASE}/tasks?mock-reset=1&mock-as=tester&mock-speed=fast`);
  await expect(page.getByRole("link", { name: "Start: Finish level one" })).toBeVisible();
  const start = async (title: string) => {
    await page.goto(`${BASE}/tasks`);
    await page.getByRole("link", { name: `Start: ${title}` }).click();
    await page.getByRole("button", { name: "Start this step" }).click();
    await expect(page.getByRole("button", { name: "Stop this step" })).toBeVisible();
  };
  const stop = async () => {
    await page.getByRole("button", { name: "Stop this step" }).click();
    await page.getByRole("button", { name: "Stop the step" }).click();
    await expect(page.getByRole("button", { name: "Stop this step" })).toHaveCount(0);
  };
  await start("Finish level one");
  await start("Share your result page");
  await start("Show your best score");
  const campaign = new URL(page.url()).pathname.split("/")[2]!;
  await page.goto(`${BASE}/tasks`);
  await expect(page.getByText("3 steps running").first()).toBeVisible();
  const fifth = await page.evaluate(() => {
    const m = (window as unknown as { probaMock: { db: () => { campaigns: Array<{ steps: Array<{ id: string; title: string }> }> } } }).probaMock;
    return m.db().campaigns.flatMap((c) => c.steps).find((s) => s.title === "Reach level three")!.id;
  });
  await page.goto(`${BASE}/tasks/${campaign}/${fifth}`);
  await expect(page.getByText("You have 3 steps running")).toBeVisible();
  await expect(page.getByRole("button", { name: "Start this step" })).toHaveCount(0);

  // Stopping one makes room, and says how often it can be started again.
  await page.goto(`${BASE}/tasks`);
  await page.getByRole("link", { name: /Show your best score/ }).click();
  await page.getByRole("button", { name: "Stop this step" }).click();
  await expect(page.getByText(/You can start it again 2 more times/)).toBeVisible();
  await page.getByRole("button", { name: "Keep going" }).click();
  await expect(page.getByText("Your one-time code")).toBeVisible();
  await stop();
  for (let i = 0; i < 2; i++) {
    await page.getByRole("button", { name: "Start this step" }).click();
    await stop();
  }
  await expect(page.getByText(/You can start this again/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Start this step" })).toHaveCount(0);
  await page.goto(`${BASE}/tasks`);
  await expect(page.getByText(/^From \d/)).toBeVisible();
  await expect(page.getByRole("link", { name: "Start: Reach level three" })).toBeVisible();
  console.log("limits: three steps at a time, stopped, and a day's wait after three tries");

  // The builder blocks this tester from the list; their pages follow, and unblocking opens them again.
  await page.goto(`${BASE}/build/${campaign}/testers?mock-as=builder`);
  await expect(page.getByText("Nothing for a day: their place is free for the next tester")).toBeVisible();
  await page.getByRole("button", { name: "Actions for Wanjiru K." }).click();
  await page.getByRole("menuitem", { name: "Block tester" }).click();
  await page.getByLabel(/Note for yourself/).fill("Starts steps and stops them.");
  await page.getByRole("button", { name: "Block tester" }).click();
  await expect(page.getByText('"Starts steps and stops them."')).toBeVisible();
  await page.goto(`${BASE}/tasks?mock-as=tester`);
  await expect(page.getByText(/Harbor Labs takes no new steps from you/).first()).toBeVisible();
  await expect(page.getByText("Starts steps and stops them.")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Start: Reach level three" })).toHaveCount(0);
  await page.getByRole("link", { name: /Finish level one/ }).click();
  await expect(page.getByText("Your one-time code")).toBeVisible();
  await page.goto(`${BASE}/build/${campaign}/testers?mock-as=builder`);
  await page.getByRole("button", { name: "Actions for Wanjiru K." }).click();
  await page.getByRole("menuitem", { name: "Unblock" }).click();
  await expect(page.getByText('"Starts steps and stops them."')).toHaveCount(0);
  await page.goto(`${BASE}/tasks?mock-as=tester`);
  await expect(page.getByRole("link", { name: "Start: Reach level three" })).toBeVisible();
  console.log("limits: blocked by the builder and let back in");

  // A place nobody used for a day goes to the next tester of a full campaign, and can be taken again when one is free.
  await page.evaluate(() => {
    type D = { accounts: Array<{ id: string; displayName: string }>; campaigns: Array<{ slug: string; testerCap: number; enrolled: string[]; since?: Record<string, string> }> };
    const m = (window as unknown as { probaMock: { save: () => void; db: () => D } }).probaMock;
    const d = m.db();
    const fresh = d.accounts.find((a) => a.displayName === "Ama D.")!.id;
    const c = d.campaigns.find((x) => x.slug === "lantern-levels-t5n7")!;
    c.enrolled.push(fresh);
    c.since = { ...c.since, [fresh]: new Date(Date.now() - 40 * 3_600_000).toISOString() };
    c.testerCap = c.enrolled.length;
    m.save();
  });
  await page.goto(`${BASE}/tasks?mock-as=fresh`);
  await expect(page.getByText(/Somebody else can take your place now/)).toBeVisible();
  await page.goto(`${BASE}/c/lantern-levels-t5n7?mock-as=guest&mock-speed=fast`);
  await page.getByRole("link", { name: "Join with a passkey" }).click();
  await page.getByLabel("Display name").fill("Nia T.");
  await page.getByRole("button", { name: "Create passkey and continue" }).click();
  await expect(page.getByRole("heading", { name: /You joined/ })).toBeVisible({ timeout: 10_000 });
  await page.goto(`${BASE}/tasks?mock-as=fresh`);
  await page.getByRole("link", { name: /A place is free: join again/ }).click();
  await page.getByRole("button", { name: "Take a place again" }).click();
  await expect(page.getByRole("heading", { name: /You joined/ })).toBeVisible({ timeout: 10_000 });
  console.log("limits: an unused place went to the next tester and was taken again");
}

async function market(page: Page) {
  const card = (title: string) => page.getByRole("listitem").filter({ has: page.getByRole("heading", { name: title }) });
  const LANTERN = "Lantern: first level and extra life";
  await page.goto(`${BASE}/?mock-reset=1&mock-clear=1&mock-as=guest&mock-latency=60`);
  await page.getByRole("navigation", { name: "Sections" }).getByRole("link", { name: "Find campaigns" }).click();
  await expect(page.getByRole("heading", { name: "Find campaigns" })).toBeVisible();
  await expect(card(LANTERN)).toBeVisible();
  // Filters add up, live in the address, and are still there after a look at a campaign.
  await page.getByRole("button", { name: /^Blockchain/ }).click();
  await page.getByLabel("Sort").selectOption("pay");
  await page.getByLabel("Search campaigns").fill("transaction");
  await expect(page.getByText("1 of 10 open campaigns")).toBeVisible();
  await expect(page).toHaveURL(/q=transaction/);
  await page.getByRole("link", { name: "CellScope: find a transaction" }).click();
  await expect(page.getByRole("heading", { name: "CellScope: find a transaction" })).toBeVisible();
  await page.getByRole("link", { name: "CKB", exact: true }).click();
  await expect(page.getByRole("button", { name: "Remove the tag CKB" })).toBeVisible();
  await expect(page.getByText("2 of 10 open campaigns")).toBeVisible();
  await page.goBack();
  await page.goBack();
  await expect(page.getByLabel("Search campaigns")).toHaveValue("transaction");
  await page.getByRole("button", { name: "Clear filters" }).click();
  await expect(page.getByLabel("Search campaigns")).toHaveValue("");
  await expect(card(LANTERN)).toBeVisible();
  // Two words typed with a pause between them stay two words.
  await page.getByLabel("Search campaigns").pressSequentially("lantern ");
  await expect(page).toHaveURL(/q=lantern$/);
  await page.waitForTimeout(400);
  await page.getByLabel("Search campaigns").pressSequentially("life");
  await expect(page).toHaveURL(/q=lantern\+life/);
  await expect(card(LANTERN)).toBeVisible();
  await page.getByLabel("Search campaigns").fill("no such thing");
  await expect(page.getByText("Nothing matches these filters")).toBeVisible();
  console.log("market: found, filtered, opened and back with the filters kept");

  // Hearing about new ones: with the filters in use, changed to others, stopped, and still known after a reload.
  await page.goto(`${BASE}/campaigns?mock-as=tester&mock-push=on&group=games`);
  await page.getByRole("button", { name: "Tell me about new ones" }).click();
  await expect(page.getByText("You hear about new campaigns: Games.")).toBeVisible();
  await page.getByLabel("Device").selectOption("phone");
  await page.getByRole("button", { name: "Use these filters" }).click();
  await expect(page.getByText("You hear about new campaigns: Games, on a phone.")).toBeVisible();
  await page.reload();
  await expect(page.getByText("You hear about new campaigns: Games, on a phone.")).toBeVisible();
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(page.getByRole("button", { name: "Tell me about new ones" })).toBeVisible();
  console.log("market: asked to hear about new campaigns, changed the filters, stopped");

  // A funded campaign takes a tag without letting go of its holds; any other change still asks first.
  await page.goto(`${BASE}/build?mock-as=builder`);
  await expect(page.getByRole("link", { name: /Harbor Pay/ }).first()).toBeVisible();
  const ids = await page.evaluate(() => {
    const m = (window as unknown as { probaMock: { db: () => { campaigns: Array<{ id: string; slug: string }> } } }).probaMock;
    return Object.fromEntries(m.db().campaigns.map((c) => [c.slug, c.id]));
  });
  const funded = ids["comet-races-w4j8"]!;
  const lantern = ids["lantern-levels-t5n7"]!;
  await page.goto(`${BASE}/build/${funded}/edit`);
  const tags = page.getByRole("textbox", { name: "Tags" });
  await tags.fill("5-star review");
  await tags.press("Enter");
  await expect(page.getByText(/is not a tag Proba allows/)).toBeVisible();
  await tags.fill("games");
  await tags.press("Enter");
  await expect(page.getByText("Game is there already.")).toBeVisible();
  await tags.fill("Racing");
  await tags.press("Enter");
  await expect(page.getByRole("button", { name: "Remove the tag Racing" })).toBeVisible();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Lock the budget" })).toBeVisible();
  await expect(page.getByText("Locked, not sent").nth(1)).toBeVisible();
  await page.goto(`${BASE}/build/${funded}/edit`);
  await expect(page.getByRole("button", { name: "Remove the tag Racing" })).toBeVisible();
  await page.getByLabel("Campaign title").fill("Comet: first flight and two races");
  await page.getByRole("button", { name: "Save and fund" }).click();
  await expect(page.getByRole("button", { name: "Cancel the holds and save" })).toBeVisible();
  console.log("market: a funded campaign is tagged and keeps its holds");

  // Off the list and back on it, while live.
  await page.goto(`${BASE}/build/${lantern}`);
  await page.getByRole("region", { name: "Testers can find it" }).getByRole("button", { name: "Change" }).click();
  await page.getByRole("radio", { name: /Link only/ }).check();
  await page.getByRole("dialog").getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("heading", { name: "Only people with the link can find it" })).toBeVisible();
  await page.goto(`${BASE}/campaigns`);
  await expect(card("Mole Wallet: send and receive CKB")).toBeVisible();
  await expect(card(LANTERN)).toHaveCount(0);
  await page.goto(`${BASE}/build/${lantern}`);
  await page.getByRole("region", { name: "Only people with the link can find it" }).getByRole("button", { name: "Change" }).click();
  await page.getByRole("radio", { name: /^Listed/ }).check();
  // Pressed straight after typing a tag: one that is refused keeps the dialog open, a good one is saved.
  const inDialog = page.getByRole("dialog");
  await inDialog.getByRole("textbox", { name: "Tags" }).fill("rate us 5 stars");
  await inDialog.getByRole("button", { name: "Save" }).click();
  // Said once, also after the field was left.
  await page.waitForTimeout(300);
  await expect(inDialog.getByRole("alert")).toContainText("is not a tag Proba allows");
  await inDialog.getByRole("textbox", { name: "Tags" }).fill("puzzle");
  await inDialog.getByRole("button", { name: "Save" }).click();
  await expect(inDialog).toBeHidden();
  await expect(page.getByRole("region", { name: "Testers can find it" }).getByRole("link", { name: "puzzle" })).toBeVisible();
  console.log("market: off the list and on it again");

  // A visitor reports it. An operator takes it off the list, the builder changes it, and it goes back on.
  await page.goto(`${BASE}/c/lantern-levels-t5n7?mock-as=guest`);
  await page.getByRole("button", { name: "Report this campaign" }).click();
  await page.getByRole("button", { name: "Send to Proba" }).click();
  await expect(page.getByText("Pick what comes closest.")).toBeVisible();
  await page.getByRole("radio", { name: "Something else" }).check();
  await page.getByRole("button", { name: "Send to Proba" }).click();
  await expect(page.getByText("Say what is wrong.")).toBeVisible();
  await page.getByLabel(/In your words/).fill("Level three needs a paid pass.");
  await page.getByRole("button", { name: "Send to Proba" }).click();
  await expect(page.getByRole("button", { name: /You reported this campaign/ })).toBeVisible();
  await page.goto(`${BASE}/ops?mock-as=operator`);
  await page.getByRole("link", { name: "Look at 3" }).click();
  await expect(card(LANTERN).getByText('"Level three needs a paid pass."')).toBeVisible();
  await card(LANTERN).getByRole("button", { name: "Take off the list" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Take it off" }).click();
  await expect(page.getByText("Say why, in a few words.")).toBeVisible();
  await page.getByLabel("What is wrong").fill("Say in step five that level three needs a paid pass.");
  await page.getByRole("dialog").getByRole("button", { name: "Take it off" }).click();
  await expect(card(LANTERN).getByText("Off the list", { exact: true })).toBeVisible();
  await page.goto(`${BASE}/build/${lantern}?mock-as=builder`);
  await expect(page.getByText(/Say in step five that level three needs a paid pass/)).toBeVisible();
  await page.goto(`${BASE}/build/${lantern}/edit`);
  await page.getByLabel("Instructions for testers").last().fill("Open Lantern from here and play on until level three opens. It needs the free trial pass.");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByRole("heading", { name: LANTERN })).toBeVisible();
  await page.goto(`${BASE}/ops/campaigns?mock-as=operator`);
  await expect(card(LANTERN).getByText(/^Changed/)).toBeVisible();
  await card(LANTERN).getByRole("button", { name: "Put back on the list" }).click();
  await expect(card(LANTERN).getByText("Listed", { exact: true })).toBeVisible();
  // The worst one is closed for good, and says so to everybody.
  await card("Coinflow cashback check").getByRole("button", { name: "Stop the campaign" }).click();
  await page.getByLabel("What is wrong").fill("Its second step asks for a recovery phrase.");
  await page.getByRole("dialog").getByRole("button", { name: "Stop the campaign" }).click();
  await expect(card("Coinflow cashback check")).toHaveCount(0);
  await page.goto(`${BASE}/c/coinflow-cashback-b2m9?mock-as=guest`);
  await expect(page.getByText("Proba stopped this campaign")).toBeVisible();
  await expect(page.getByRole("button", { name: "Report this campaign" })).toHaveCount(0);
  console.log("market: reported, taken off the list, changed, back on it; and one stopped");

  // Tags: two spellings become one, and a removed one is gone from every campaign.
  await page.goto(`${BASE}/ops/tags?mock-as=operator`);
  const tag = (label: string) => page.getByRole("listitem").filter({ has: page.getByText(label, { exact: true }) });
  await tag("Habits").getByRole("button", { name: "Merge" }).click();
  await page.getByLabel("Counts as").fill("habits");
  await page.getByRole("dialog").getByRole("button", { name: "Merge" }).click();
  await expect(page.getByText("These are the same tag already.")).toBeVisible();
  await page.getByLabel("Counts as").fill("Productivity");
  await page.getByRole("dialog").getByRole("button", { name: "Merge" }).click();
  await expect(tag("Habits").getByText("Counts as Productivity")).toBeVisible();
  await tag("Explorer").getByRole("button", { name: "Remove" }).click();
  await expect(tag("Explorer").getByText("Out of use")).toBeVisible();
  await page.goto(`${BASE}/campaigns?tag=productivity&mock-as=guest`);
  await expect(card("Tally habit tracker: Play closed test")).toBeVisible();
  await expect(card("TabStack: save and restore a session")).toBeVisible();
  await expect(page.getByRole("button", { name: "Explorer" })).toHaveCount(0);
  console.log("market: tags merged and removed");
}

async function wallet(page: Page) {
  await page.goto(`${BASE}/tasks?mock-as=tester&mock-wallet=reopening&mock-speed=fast`);
  const chip = page.locator("a.wallet-chip");
  await expect(page.getByText("Your payment channel closed.")).toBeVisible({ timeout: 20_000 });
  await expect(chip).not.toHaveClass(/\bready\b/);
  await expect(page.getByText("Your new payment channel is open.")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText("Your payment channel closed.")).toHaveCount(0);
  await expect(chip).toHaveClass(/\bready\b/);
  await chip.click();
  await expect(page.getByText("Your old channel's balance is on its way back")).toBeVisible();
  await expect(page.getByRole("link", { name: "view the close" })).toBeVisible();
  console.log("wallet: a closed channel is replaced and said so, with nothing pressed");

  await page.goto(`${BASE}/wallet?mock-as=tester&mock-wallet=came_back&mock-speed=fast`);
  await expect(page.getByText("Your old channel's balance is back")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole("link", { name: "view the claim" })).toBeVisible();
  await expect(page.getByText(/at your wallet's address, to an exchange/)).toBeVisible();
  await page.getByLabel("Your CKB address").fill("ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsqtvant0fv0wm288n5hepa40d46ynmv6xtsynusny");
  await page.getByRole("button", { name: "Cash out", exact: true }).click();
  await page.getByRole("button", { name: "Close channel and send" }).click();
  await expect(page.getByText(/^Cashed out/)).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole("heading", { name: "Cash out" })).toHaveCount(0);
  console.log("wallet: the old balance leaves with the next cash-out");

  await page.goto(`${BASE}/wallet?mock-as=tester&mock-wallet=back_elsewhere&mock-speed=fast`);
  await expect(page.getByText("Your old channel's balance waits in another browser")).toBeVisible({ timeout: 20_000 });
  await page.goto(`${BASE}/?mock-clear=1`);
}

async function play(page: Page) {
  // The form knows the difference between a store page, an internal test and a closed test.
  await page.goto(`${BASE}/build/new/play_pass?mock-reset=1&mock-as=builder&mock-speed=fast`);
  const link = page.getByLabel("Your closed test's web link");
  await page.getByLabel("Campaign title").fill("Fernpath: second run");
  await link.fill("https://play.google.com/apps/internaltest/4701234567890");
  await link.blur();
  await expect(page.getByText(/That is an internal test/)).toBeVisible();
  await link.fill("https://play.google.com/store/apps/details?id=app.fernpath.trails&hl=en");
  await page.getByRole("button", { name: "Use this app's test link" }).click();
  await expect(link).toHaveValue("https://play.google.com/apps/testing/app.fernpath.trails");
  await expect(page.locator("article.step-card")).toHaveCount(2);
  await page.getByRole("switch", { name: /Demo clock/ }).check();
  await expect(page.locator("article.step-card")).toHaveCount(1);
  await page.getByRole("switch", { name: /Demo clock/ }).uncheck();
  await expect(page.locator("article.step-card")).toHaveCount(2);
  await page.getByRole("button", { name: "Save and fund" }).click();
  await expect(page.getByRole("heading", { name: "Lock the budget" })).toBeVisible();
  await expect(page.getByText(/A Play run is longer than a hold/)).toBeVisible();
  console.log("play: the closed test's own link, then the budget");

  // A tester joins and gives their Google account; nothing opens before the builder has added it.
  await page.goto(`${BASE}/c/fernpath-play-run-h5r2?mock-as=fresh&mock-speed=fast`);
  await expect(page.getByRole("button", { name: "Join the test" })).toBeVisible();
  const id = (await page.evaluate(() => (window as unknown as { probaMock: { db: () => { campaigns: Array<{ id: string; slug: string }> } } }).probaMock.db().campaigns.find((c) => c.slug === "fernpath-play-run-h5r2")!.id)) as string;
  await page.getByRole("button", { name: "Join the test" }).click();
  await page.waitForURL(/welcome/);
  const account = page.getByLabel(/Which Google account/);
  await account.fill("ama.phone");
  await page.getByRole("button", { name: "Ask to be added" }).click();
  await expect(page.getByText(/Write the whole address/)).toBeVisible();
  await account.fill("kofia.phone@example.com");
  await page.getByRole("button", { name: "Ask to be added" }).click();
  await expect(page.getByText(/Another tester of this campaign gave this Google account/)).toBeVisible();
  await account.fill("ama.phone@example.com");
  await page.getByRole("button", { name: "Ask to be added" }).click();
  await expect(page.getByText("Harbor Labs has to add you to the test")).toBeVisible();

  // The builder copies the new addresses, says so, and approves a day's pictures together.
  await page.goto(`${BASE}/build/${id}/play?mock-as=builder&mock-speed=fast`);
  await expect(page.getByRole("list", { name: "New Google accounts" }).getByText("ama.phone@example.com")).toBeVisible();
  const [file] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Whole list as a file" }).click()]);
  expect(file.suggestedFilename()).toBe("fernpath-play-run-h5r2-testers.csv");
  await page.getByRole("button", { name: "I added these 3 testers" }).click();
  await expect(page.getByText("Everybody who gave a Google account is on your test's list.")).toBeVisible();
  await page.getByRole("checkbox", { name: /Ayu P\./ }).check();
  await page.getByRole("checkbox", { name: /Kofi A\./ }).check();
  await page.getByRole("button", { name: "Approve and pay 2" }).click();
  await expect(page.getByText(/2 days approved and being paid/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Select all 4" })).toBeVisible();
  console.log("play: accounts added, two days approved together");

  // On an Android phone the first step opens, and the daily one after it.
  const phone = await page.context().browser()!.newContext({ ...devices["Pixel 7"], storageState: await page.context().storageState() });
  const p = await phone.newPage();
  p.on("pageerror", (e) => console.log("PAGE ERROR", e.message));
  await p.goto(`${BASE}/tasks?mock-as=fresh&mock-speed=fast`);
  await expect(p.getByText("You are on the test's list")).toBeVisible();
  await expect(p.getByRole("link", { name: "Open the test" })).toHaveAttribute("href", "https://play.google.com/apps/testing/app.fernpath.trails");
  await expect(p.getByText("After step 1")).toBeVisible();
  const picture = async (n: number) => ({ name: `test-${n}.png`, mimeType: "image/png", buffer: await p.screenshot({ clip: { x: 0, y: 0, width: 300 + n, height: 500 } }) });
  const handIn = async (title: string, pictures: number, note: string) => {
    await p.getByRole("link", { name: `Start: ${title}` }).click();
    await p.getByRole("button", { name: "Start this step" }).click();
    const files = [];
    for (let i = 0; i < pictures; i++) files.push(await picture(title.length * 3 + i));
    await p.locator('input[type=file][accept*="image"]').first().setInputFiles(files);
    await expect(p.getByText(new RegExp(`^${pictures} added`))).toBeVisible({ timeout: 15_000 });
    await p.getByRole("textbox", { name: "Your answer" }).fill(note);
    await p.getByRole("button", { name: "Submit step" }).click();
    await expect(p.getByText(/Submitted for review|In review/).first()).toBeVisible({ timeout: 10_000 });
    await p.goto(`${BASE}/tasks`);
  };
  await handIn("Join the test and open the app", 2, "I expected a map. Starting a trail was not clear at first.");
  await expect(p.getByText(/Google counts days in a row/)).toBeVisible();
  await handIn("Open the app today", 1, "Logged my first walk, nothing looked wrong.");
  await expect(p.getByText("1 of 14 done")).toBeVisible();
  await phone.close();
  console.log("play: joined the test and handed in day one");
}

const browser = await { chromium, webkit, firefox }[(process.env.PROBA_BROWSER ?? "chromium") as "chromium" | "webkit" | "firefox"].launch();
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.on("pageerror", (e) => console.log("PAGE ERROR", e.message));
  const only = process.argv[2];
  const parts = { review, custom, app, running, limits, market, wallet, play };
  if (!only) await tester(page, await builder(page));
  for (const [name, run] of Object.entries(parts)) if (!only || only === name) await run(page);
  console.log("journeys passed");
} finally {
  await browser.close();
}
