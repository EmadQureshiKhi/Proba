/**
 * Screenshots of every screen in mock mode at desktop (1440x900) and mobile (390x844) widths.
 * Run the mock dev server first:  cd apps/web && VITE_PROBA_MOCK=1 PROBA_WEB_PORT=42050 PROBA_API_PORT=42059 npx vite
 * Then:  npx tsx apps/web/e2e/screens.ts [filter,filter...]
 * Output: apps/web/e2e/screenshots/<width>/<name>.png (git-ignored).
 * PROBA_BROWSER=webkit|firefox takes them in another engine, into screenshots/<engine>/<width>.
 * PROBA_LAYOUT=1 takes no pictures: it opens every screen from 1440 down to 390 and 360 wide, says what sticks out
 * sideways and where each page's content begins, and fails when something sticks out.
 */
import { chromium, devices, firefox, webkit, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const BASE = process.env.PROBA_WEB_URL ?? "http://127.0.0.1:42050";
const ENGINE = (process.env.PROBA_BROWSER ?? "chromium") as "chromium" | "webkit" | "firefox";
const OUT = join(process.env.PROBA_SHOTS ?? join(dirname(fileURLToPath(import.meta.url)), "screenshots"), ENGINE === "chromium" ? "" : ENGINE);
const PHONE = ENGINE === "webkit" ? devices["iPhone 14"]!.userAgent : "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
const LAYOUT = process.env.PROBA_LAYOUT === "1";
/** Optional comma-separated name filters, e.g. "builder,card-full". */
const filters = (process.argv[2] ?? "").split(",").filter(Boolean);

type Persona = "guest" | "builder" | "tester" | "fresh" | "operator";
interface Ids {
  c: Record<string, string>;
  steps: Record<string, string[]>;
}
interface Shot {
  name: string;
  persona: Persona;
  path: string | ((ids: Ids) => string);
  params?: string;
  before?: (page: Page, ctx: BrowserContext) => Promise<void>;
  after?: (page: Page, ctx: BrowserContext, ids: Ids) => Promise<void>;
  wait?: number;
  full?: boolean;
  /** Phones cannot share their screen, so recorder shots exist only at desktop width. */
  desktopOnly?: boolean;
}

const SHOTS: Shot[] = [
  { name: "landing", persona: "guest", path: "/" },
  { name: "signup", persona: "guest", path: "/signup?role=tester" },
  { name: "signin", persona: "guest", path: "/signin" },
  { name: "how-it-runs", persona: "guest", path: "/how-it-runs" },
  // Phase 8: the public list, tags, who can find a campaign, reports and operators.
  { name: "market", persona: "guest", path: "/campaigns" },
  { name: "market-tester", persona: "tester", path: "/campaigns" },
  { name: "builder-findings", persona: "builder", path: (ids) => `/build/${ids.c["kettle-beta-m4t6"]}/findings` },
  { name: "builder-findings-answers", persona: "builder", path: (ids) => `/build/${ids.c["lantern-levels-t5n7"]}/findings` },
  { name: "builder-findings-none", persona: "builder", path: (ids) => `/build/${ids.c["harbor-pay-k3m9"]}/findings` },
  {
    name: "builder-findings-repo",
    persona: "builder",
    path: (ids) => `/build/${ids.c["kettle-beta-m4t6"]}/findings`,
    full: false,
    after: async (p) => {
      await p.getByRole("button", { name: "GitHub issue" }).first().click();
      await p.getByLabel("GitHub repository").fill("not a repository");
      await p.getByRole("button", { name: "Open the issue" }).click();
    },
  },
  {
    name: "builder-review-marks",
    persona: "builder",
    path: (ids) => `/build/${ids.c["lantern-levels-t5n7"]}/review`,
    after: async (p) => {
      if ((p.viewportSize()?.width ?? 0) < 900) await p.locator(".review-item").first().click();
      await p.getByLabel("What happens at this moment").first().fill("The counter jumps back");
      await p.getByRole("button", { name: /^Mark / }).first().click();
    },
  },
  { name: "tester-overview", persona: "tester", path: "/overview" },
  { name: "tester-overview-fresh", persona: "fresh", path: "/overview" },
  { name: "card-needs-record", persona: "tester", path: "/c/coinflow-cashback-b2m9" },
  { name: "market-filtered", persona: "guest", path: "/campaigns?group=blockchain&tag=ckb&proof=link&device=phone&min=1&sort=pay" },
  { name: "market-nothing", persona: "guest", path: "/campaigns?q=submarine" },
  { name: "market-nothing-tester", persona: "tester", path: "/campaigns?q=submarine", params: "mock-push=off" },
  { name: "market-watch-off", persona: "tester", path: "/campaigns", params: "mock-push=off" },
  {
    name: "market-watch-on",
    persona: "tester",
    path: "/campaigns?group=games&device=phone",
    params: "mock-push=on",
    after: async (p) => {
      await p.getByRole("button", { name: "Tell me about new ones" }).or(p.getByRole("button", { name: "Turn on in this browser" })).first().click();
      await p.getByText(/^You hear about/).waitFor();
    },
  },
  {
    name: "market-watch-iphone",
    persona: "tester",
    path: "/campaigns",
    params: "mock-push=apple",
    after: async (p) => {
      await p.getByRole("button", { name: "Tell me about new ones" }).click();
      await p.getByText(/browsers do not take notifications/).waitFor();
    },
  },
  { name: "card-practice", persona: "tester", path: "/c/make-your-first-fiber-c2v8" },
  {
    name: "market-empty",
    persona: "guest",
    path: "/campaigns",
    before: async (p) => {
      await mockDb(p, (db) => {
        for (const c of db.campaigns) c.listed = false;
      });
    },
  },
  {
    name: "card-report-dialog",
    persona: "guest",
    path: "/c/coinflow-cashback-b2m9",
    full: false,
    after: async (p) => {
      await p.getByRole("button", { name: "Report this campaign" }).click();
      await p.getByRole("radio", { name: "Something else" }).check();
      await p.getByRole("button", { name: "Send to Proba" }).click();
    },
  },
  {
    name: "card-stopped",
    persona: "guest",
    path: "/c/coinflow-cashback-b2m9",
    before: async (p) => {
      await mockDb(p, (db) => {
        const c = db.campaigns.find((x) => x.slug === "coinflow-cashback-b2m9")!;
        Object.assign(c, { status: "closed", closedAt: new Date().toISOString(), stopped: { at: new Date().toISOString(), note: "Its second step asks for the recovery phrase of a wallet." } });
      });
    },
  },
  { name: "ops-campaigns", persona: "operator", path: "/ops/campaigns" },
  {
    name: "ops-campaigns-stop",
    persona: "operator",
    path: "/ops/campaigns",
    full: false,
    after: async (p) => {
      await p.getByRole("button", { name: "Stop the campaign" }).first().click();
      await p.getByRole("dialog").getByRole("button", { name: "Stop the campaign" }).click();
    },
  },
  { name: "ops-tags", persona: "operator", path: "/ops/tags" },
  {
    name: "ops-tags-merge",
    persona: "operator",
    path: "/ops/tags",
    full: false,
    after: async (p) => {
      await p.getByRole("button", { name: "Merge" }).first().click();
      await p.getByRole("dialog").getByRole("button", { name: "Merge" }).click();
    },
  },
  {
    name: "builder-listing-dialog",
    persona: "builder",
    path: (ids) => `/build/${ids.c["lantern-levels-t5n7"]}`,
    full: false,
    after: async (p) => {
      await p.getByRole("region", { name: "Testers can find it" }).getByRole("button", { name: "Change" }).click();
      await p.getByRole("textbox", { name: "Tags" }).fill("5-star review");
      await p.getByRole("textbox", { name: "Tags" }).press("Enter");
    },
  },
  {
    name: "builder-dashboard-hidden",
    persona: "builder",
    path: (ids) => `/build/${ids.c["lantern-levels-t5n7"]}`,
    before: async (p) => {
      await mockDb(p, (db) => {
        db.campaigns.find((x) => x.slug === "lantern-levels-t5n7")!.hidden = { at: new Date().toISOString(), note: "The link goes to an install page of a public release." };
      });
    },
  },
  { name: "card-open", persona: "guest", path: "/c/harbor-pay-k3m9" },
  { name: "card-full", persona: "guest", path: "/c/quill-reader-f8w3" },
  { name: "report-live", persona: "guest", path: "/r/harbor-pay-k3m9" },
  { name: "report-closed", persona: "guest", path: "/r/kettle-beta-m4t6" },
  { name: "not-found", persona: "guest", path: "/nope" },

  { name: "builder-home", persona: "builder", path: "/build" },
  { name: "builder-templates", persona: "builder", path: "/build/new" },
  { name: "builder-editor", persona: "builder", path: "/build/new/validation_pack" },
  {
    name: "builder-editor-policy",
    persona: "builder",
    path: "/build/new/validation_pack",
    after: async (p) => {
      await p.locator("textarea").first().fill("Start the recording, then leave a 5-star review on Google Play.");
      await p.getByRole("button", { name: "Save and fund" }).click();
      await p.waitForTimeout(300);
    },
  },
  { name: "builder-funding", persona: "builder", path: (ids) => `/build/${ids.c["ledgerline-bugs-p2x8"]}/fund` },
  {
    name: "builder-funding-paying",
    persona: "builder",
    path: (ids) => `/build/${ids.c["ledgerline-bugs-p2x8"]}/fund`,
    after: async (p) => {
      await p.getByRole("button", { name: "Fund with my wallet" }).click();
      await p.waitForTimeout(5000);
      await p.getByRole("checkbox").check();
    },
  },
  { name: "builder-dashboard", persona: "builder", path: (ids) => `/build/${ids.c["harbor-pay-k3m9"]}?published=1` },
  {
    name: "builder-close-dialog",
    persona: "builder",
    path: (ids) => `/build/${ids.c["harbor-pay-k3m9"]}`,
    after: async (p) => {
      await p.getByRole("button", { name: "More actions" }).click();
      await p.getByRole("menuitem", { name: "Close campaign" }).click();
      await p.waitForTimeout(300);
    },
    full: false,
  },
  {
    name: "builder-dashboard-waits-appeal",
    persona: "builder",
    path: (ids) => `/build/${ids.c["lantern-levels-t5n7"]}`,
    before: async (p) => {
      await mockDb(p, (db) => {
        const c = db.campaigns.find((x) => x.slug === "lantern-levels-t5n7")!;
        c.status = "closing";
        for (const x of db.submissions) if (x.campaignId === c.id && (x.status === "pending_review" || x.status === "appealed")) x.status = "approved";
      });
    },
  },
  { name: "builder-dashboard-closed", persona: "builder", path: (ids) => `/build/${ids.c["kettle-beta-m4t6"]}` },
  { name: "builder-dashboard-wallet-locked", persona: "builder", path: (ids) => `/build/${ids.c["tally-play-test-a71c"]}`, params: "mock-wallet=locked" },
  { name: "play-builder", persona: "builder", path: (ids) => `/build/${ids.c["fernpath-play-run-h5r2"]}/play` },
  {
    name: "play-builder-picked",
    persona: "builder",
    path: (ids) => `/build/${ids.c["fernpath-play-run-h5r2"]}/play`,
    after: async (p) => {
      await p.getByRole("button", { name: /I added these/ }).click();
      await p.getByText(/Everybody who gave a Google account/).waitFor();
      await p.getByRole("button", { name: /Select all/ }).click();
    },
  },
  { name: "play-dashboard", persona: "builder", path: (ids) => `/build/${ids.c["fernpath-play-run-h5r2"]}` },
  { name: "play-fund", persona: "builder", path: (ids) => `/build/${ids.c["fernpath-play-run-h5r2"]}/fund` },
  { name: "play-card", persona: "fresh", path: "/c/fernpath-play-run-h5r2" },
  { name: "play-tester-day", persona: "tester", path: "/tasks" },
  {
    name: "play-tester-account",
    persona: "fresh",
    path: "/c/fernpath-play-run-h5r2",
    after: async (p) => {
      await p.getByRole("button", { name: "Join the test" }).click();
      await p.waitForURL(/welcome/);
      await p.goto(p.url().replace(/\/c\/.*$/, "/tasks"));
      await p.getByLabel(/Which Google account/).waitFor();
    },
  },
  {
    name: "play-tester-waiting",
    persona: "fresh",
    path: "/c/fernpath-play-run-h5r2",
    after: async (p) => {
      await p.getByRole("button", { name: "Join the test" }).click();
      await p.waitForURL(/welcome/);
      await p.getByLabel(/Which Google account/).fill("ama.phone@example.com");
      await p.getByRole("button", { name: "Ask to be added" }).click();
      await p.getByText(/has to add you to the test/).waitFor();
    },
  },
  { name: "builder-review", persona: "builder", path: (ids) => `/build/${ids.c["harbor-pay-k3m9"]}/review` },
  {
    name: "builder-review-detail",
    persona: "builder",
    path: (ids) => `/build/${ids.c["harbor-pay-k3m9"]}/review`,
    after: async (p) => {
      // The last one to be approved by the demo clock.
      await p.getByRole("button", { name: /Grace W\./ }).click();
      await p.getByLabel("Reject with a reason").selectOption("url_or_code_not_visible");
      await p.waitForTimeout(300);
    },
  },
  { name: "builder-review-decided", persona: "builder", path: (ids) => `/build/${ids.c["harbor-pay-k3m9"]}/review?tab=decided` },
  {
    name: "builder-review-deleted",
    persona: "builder",
    path: (ids) => `/build/${ids.c["harbor-pay-k3m9"]}/review?tab=decided`,
    after: async (p) => {
      const id = await mockSubmission(p, (s) => s.evidenceDeleted !== null && s.testerName === "Chidi O.", "id");
      const url = new URL(p.url());
      url.searchParams.set("s", id);
      await p.goto(url.toString());
      await p.waitForLoadState("networkidle");
      await p.waitForTimeout(600);
    },
  },
  { name: "builder-wallet", persona: "builder", path: "/wallet", wait: 3500 },

  { name: "tester-tasks", persona: "tester", path: "/tasks" },
  { name: "tester-tasks-setting-up", persona: "tester", path: "/tasks", params: "mock-wallet=opening_channel" },
  { name: "tester-welcome", persona: "tester", path: "/c/harbor-pay-k3m9/welcome", params: "mock-wallet=funding", wait: 2500 },
  { name: "tester-card-enrolled", persona: "tester", path: "/c/harbor-pay-k3m9" },
  {
    name: "tester-runner-payment",
    persona: "tester",
    path: (ids) => `/tasks/${ids.c["harbor-pay-k3m9"]}/${ids.steps["harbor-pay-k3m9"]![1]}`,
    after: async (p) => {
      await p.getByRole("button", { name: "Start this step" }).click();
      await p.getByRole("button", { name: "Get the app's invoice" }).click();
      await p.waitForTimeout(500);
    },
  },
  {
    name: "tester-runner-paid",
    persona: "tester",
    path: (ids) => `/tasks/${ids.c["harbor-pay-k3m9"]}/${ids.steps["harbor-pay-k3m9"]![1]}`,
    after: async (p) => {
      await p.getByRole("button", { name: "Start this step" }).click();
      await p.getByRole("button", { name: "Get the app's invoice" }).click();
      await p.getByRole("button", { name: "Pay with my wallet" }).click();
      await p.getByRole("button", { name: "Submit step" }).click();
      await p.waitForTimeout(3500);
    },
  },
  {
    name: "tester-runner-partner-payment",
    persona: "tester",
    path: (ids) => `/tasks/${ids.c["harbor-pay-k3m9"]}/${ids.steps["harbor-pay-k3m9"]![1]}`,
    before: async (p) => {
      // Same campaign, but the app under test has its own node instead of Proba's sample shop.
      await p.evaluate(() => {
        for (const k of Object.keys(localStorage)) {
          const v = localStorage.getItem(k)!;
          if (v.includes('"harbor-pay-k3m9"')) localStorage.setItem(k, v.replaceAll("5a3d".repeat(16), "cd".repeat(32)));
        }
      });
    },
    after: async (p) => {
      await p.getByRole("button", { name: "Start this step" }).click();
      await p.getByLabel("The app's invoice").fill(`fibt1000${"q8".repeat(80)}`);
      await p.getByLabel("Preimage").fill("1234");
      await p.getByRole("button", { name: "Check the payment" }).click();
      await p.waitForTimeout(500);
    },
  },
  {
    name: "builder-editor-node",
    persona: "builder",
    path: "/build/new/validation_pack",
    after: async (p) => {
      await p.getByLabel("App's Fiber node public key").fill(`02${"9e".repeat(32)}`);
      await p.locator(".step-card").first().getByLabel("Title").fill("Open Lantern and play one round");
      await p.waitForTimeout(700);
    },
  },
  {
    name: "builder-custom-empty",
    persona: "builder",
    path: "/build/new/custom",
    after: async (p) => {
      await p.getByRole("button", { name: "Save and fund" }).click();
      await p.waitForTimeout(300);
    },
  },
  {
    name: "builder-custom-daily-demo-clock",
    persona: "builder",
    path: "/build/new/custom",
    after: async (p) => {
      await p.getByRole("switch", { name: /Demo clock/ }).check();
      await p.getByText("How this step is checked").click();
      await p.getByRole("switch", { name: /Once a day/ }).check();
      await p.waitForTimeout(300);
    },
  },
  {
    name: "builder-custom-full",
    persona: "builder",
    path: "/build/new/custom",
    after: async (p) => {
      await p.getByLabel("Campaign title").fill("Lantern: first level");
      await p.getByLabel("App address").fill("https://lantern.example/play");
      await p.getByLabel("Step title").fill("Buy an extra life");
      await p.getByLabel("Instructions for testers").fill("Buy one extra life and finish the level with it.");
      await p.getByLabel("What counts as done").fill("The payment reached the app and the score page is public.");
      await p.getByLabel("Proof 1", { exact: true }).selectOption("payment");
      await p.getByRole("button", { name: "Add another proof" }).click();
      await p.getByLabel("Proof 2", { exact: true }).selectOption("text");
      await p.getByLabel("Kind of answer").selectOption("codes");
      await p.getByLabel("Your codes, one per line").fill("LNTRN-1000\nLNTRN-1001\nLNTRN-1002");
      await p.getByRole("button", { name: "Add another proof" }).click();
      await p.getByLabel("App's Fiber node public key").fill(`02${"ab".repeat(32)}`);
      await p.getByText("How this step is checked").click();
      await p.getByRole("button", { name: "Save and fund" }).click();
      await p.waitForTimeout(700);
    },
  },
  { name: "builder-custom-live-edit", persona: "builder", path: (ids) => `/build/${ids.c["lantern-levels-t5n7"]}/edit` },
  { name: "builder-custom-dashboard", persona: "builder", path: (ids) => `/build/${ids.c["lantern-levels-t5n7"]}` },
  {
    name: "builder-custom-review",
    persona: "builder",
    path: (ids) => `/build/${ids.c["lantern-levels-t5n7"]}/review`,
    after: async (p) => {
      await p.getByRole("button", { name: /Chidi O\./ }).click();
      await p.waitForTimeout(900);
    },
  },
  {
    name: "builder-custom-review-payment",
    persona: "builder",
    path: (ids) => `/build/${ids.c["lantern-levels-t5n7"]}/review`,
    after: async (p) => {
      await p.getByRole("button", { name: /Mai N\./ }).click();
      await p.waitForTimeout(600);
    },
  },
  {
    name: "builder-app-editor",
    persona: "builder",
    path: "/build/new/custom",
    after: async (p) => {
      await p.getByLabel("Step title").fill("Reach level three");
      await p.getByLabel("Proof 1", { exact: true }).selectOption("confirm");
      await p.getByLabel("Event name").fill("Left a Review!");
      await p.getByLabel("Event name").blur();
      await p.getByRole("radio", { name: /Proba alone/ }).check();
      await p.waitForTimeout(300);
    },
  },
  { name: "builder-app-connect", persona: "builder", path: (ids) => `/build/${ids.c["comet-races-w4j8"]}/connect` },
  {
    name: "builder-app-connect-key",
    persona: "builder",
    params: "mock-app=silent",
    path: (ids) => `/build/${ids.c["comet-races-w4j8"]}/connect`,
    after: async (p) => {
      await p.getByRole("button", { name: "Make the key" }).click();
      await p.getByRole("button", { name: "Python" }).click();
      await p.waitForTimeout(500);
    },
  },
  {
    name: "builder-app-replace-key",
    persona: "builder",
    path: (ids) => `/build/${ids.c["lantern-levels-t5n7"]}/connect`,
    full: false,
    after: async (p) => {
      await p.getByRole("button", { name: "Replace it" }).click();
      await p.waitForTimeout(300);
    },
  },
  { name: "builder-app-connect-live", persona: "builder", path: (ids) => `/build/${ids.c["lantern-levels-t5n7"]}/connect` },
  { name: "builder-app-funding", persona: "builder", path: (ids) => `/build/${ids.c["comet-races-w4j8"]}/fund` },
  { name: "builder-app-connect-none", persona: "builder", path: (ids) => `/build/${ids.c["harbor-pay-k3m9"]}/connect` },
  {
    name: "tester-app-waiting",
    persona: "tester",
    params: "mock-app=silent&mock-speed=fast",
    path: (ids) => `/tasks/${ids.c["lantern-levels-t5n7"]}/${ids.steps["lantern-levels-t5n7"]![4]}`,
    after: async (p) => {
      await p.getByRole("button", { name: "Start this step" }).click();
      await p.getByText("Waiting for the app").waitFor();
    },
  },
  {
    name: "tester-app-confirmed",
    persona: "tester",
    params: "mock-speed=fast",
    path: (ids) => `/tasks/${ids.c["lantern-levels-t5n7"]}/${ids.steps["lantern-levels-t5n7"]![4]}`,
    after: async (p) => {
      await p.getByRole("button", { name: "Start this step" }).click();
      await p.getByText("Paid to your wallet").waitFor({ timeout: 30_000 });
    },
  },
  { name: "card-custom", persona: "guest", path: "/c/lantern-levels-t5n7" },
  { name: "tester-custom-start", persona: "tester", path: (ids) => `/tasks/${ids.c["lantern-levels-t5n7"]}/${ids.steps["lantern-levels-t5n7"]![0]}` },
  {
    name: "tester-custom-recording",
    persona: "tester",
    path: (ids) => `/tasks/${ids.c["lantern-levels-t5n7"]}/${ids.steps["lantern-levels-t5n7"]![0]}`,
    after: async (p) => {
      await p.getByRole("button", { name: "Start this step" }).click();
      await p.getByLabel("Your answer").fill("lots");
      await p.getByLabel("Your answer").blur();
      await p.waitForTimeout(300);
    },
  },
  {
    name: "tester-custom-pictures",
    persona: "tester",
    params: "mock-speed=fast",
    path: (ids) => `/tasks/${ids.c["lantern-levels-t5n7"]}/${ids.steps["lantern-levels-t5n7"]![3]}`,
    after: async (p) => {
      await p.getByRole("button", { name: "Start this step" }).click();
      const shot = { name: "score.png", mimeType: "image/png", buffer: await p.screenshot() };
      await p.locator('input[type="file"]').setInputFiles([shot, { ...shot, name: "again.png" }]);
      await p.getByText("You already added this picture.").waitFor();
      await p.getByText("1 added, at least 2 needed.").waitFor();
    },
  },
  {
    name: "builder-custom-review-pictures",
    persona: "builder",
    path: (ids) => `/build/${ids.c["lantern-levels-t5n7"]}/review`,
    after: async (p) => {
      await p.getByText("Show your best score").first().click();
      await p.waitForTimeout(600);
    },
  },
  {
    name: "builder-custom-pictures",
    persona: "builder",
    path: "/build/new/custom",
    after: async (p) => {
      await p.getByLabel("Proof 1", { exact: true }).selectOption("screenshot");
      await p.getByLabel("At most").fill("9");
      await p.getByLabel("At most").blur();
      await p.waitForTimeout(300);
    },
  },
  {
    name: "tester-custom-wrong-code",
    persona: "tester",
    params: "mock-speed=fast",
    path: (ids) => `/tasks/${ids.c["lantern-levels-t5n7"]}/${ids.steps["lantern-levels-t5n7"]![1]}`,
    after: async (p) => {
      await p.getByRole("button", { name: "Start this step" }).click();
      await p.getByLabel("Your answer").fill("LNTRN-9999");
      await p.getByRole("button", { name: "Submit step" }).click();
      await p.getByText("4 tries left").first().waitFor();
    },
  },
  {
    name: "tester-custom-no-tries",
    persona: "tester",
    params: "mock-speed=fast",
    path: (ids) => `/tasks/${ids.c["lantern-levels-t5n7"]}/${ids.steps["lantern-levels-t5n7"]![1]}`,
    after: async (p) => {
      await p.getByRole("button", { name: "Start this step" }).click();
      for (const left of ["4 tries", "3 tries", "2 tries", "1 try"]) {
        await p.getByLabel("Your answer").fill(`LNTRN-99${left[0]}`);
        await p.getByRole("button", { name: "Submit step" }).click();
        await p.getByText(`${left} left`).first().waitFor();
      }
      await p.getByLabel("Your answer").fill("LNTRN-0000");
      await p.getByRole("button", { name: "Submit step" }).click();
      await p.getByText("No tries left for this step").waitFor();
    },
  },
  {
    name: "tester-custom-payment",
    persona: "tester",
    path: (ids) => `/tasks/${ids.c["lantern-levels-t5n7"]}/${ids.steps["lantern-levels-t5n7"]![2]}`,
    after: async (p) => {
      await p.getByRole("button", { name: "Start this step" }).click();
      await p.getByLabel("Link").fill("https://other.example/me");
      await p.getByLabel("Link").blur();
      await p.waitForTimeout(300);
    },
  },
  {
    name: "tester-runner-wrong-network",
    persona: "tester",
    params: "mock-wrong-network=1",
    path: (ids) => `/tasks/${ids.c["harbor-pay-k3m9"]}/${ids.steps["harbor-pay-k3m9"]![1]}`,
    after: async (p) => {
      await p.getByRole("button", { name: "Start this step" }).click();
      await p.getByRole("button", { name: "Get the app's invoice" }).click();
      await p.waitForTimeout(500);
    },
  },
  {
    name: "tester-runner-record",
    persona: "fresh",
    params: "mock-speed=fast",
    path: (ids) => `/tasks/${ids.c["harbor-pay-k3m9"]}/${ids.steps["harbor-pay-k3m9"]![0]}`,
    after: async (p) => {
      await p.getByRole("button", { name: "Start this step" }).click();
      await p.waitForTimeout(400);
    },
  },
  {
    name: "tester-runner-overlay",
    persona: "fresh",
    desktopOnly: true,
    params: "mock-speed=fast",
    full: false,
    path: (ids) => `/tasks/${ids.c["harbor-pay-k3m9"]}/${ids.steps["harbor-pay-k3m9"]![0]}`,
    after: async (p) => {
      await stubScreenShare(p);
      await p.getByRole("button", { name: "Start this step" }).click();
      await p.getByRole("button", { name: "Start recording" }).click();
      await p.waitForTimeout(3600);
    },
  },
  {
    name: "tester-runner-recording",
    persona: "fresh",
    desktopOnly: true,
    params: "mock-speed=fast",
    path: (ids) => `/tasks/${ids.c["harbor-pay-k3m9"]}/${ids.steps["harbor-pay-k3m9"]![0]}`,
    after: async (p) => {
      await stubScreenShare(p);
      await p.getByRole("button", { name: "Start this step" }).click();
      await p.getByRole("button", { name: "Start recording" }).click();
      await p.getByRole("button", { name: "Back to Proba" }).click({ timeout: 6000 });
      await p.waitForTimeout(2500);
    },
  },
  {
    name: "tester-runner-upload",
    persona: "fresh",
    params: "mock-speed=fast",
    path: (ids) => `/tasks/${ids.c["harbor-pay-k3m9"]}/${ids.steps["harbor-pay-k3m9"]![0]}`,
    after: async (p) => {
      await p.getByRole("button", { name: "Start this step" }).click();
      const alt = p.getByRole("button", { name: "Upload a recording instead" });
      if (await alt.count()) await alt.click();
      await p.waitForTimeout(300);
    },
  },
  // ---------- Running a campaign ----------
  {
    name: "builder-pause-dialog",
    persona: "builder",
    path: (ids) => `/build/${ids.c["lantern-levels-t5n7"]}`,
    full: false,
    after: async (p) => {
      await p.getByRole("button", { name: "More actions" }).click();
      await p.getByRole("menuitem", { name: "Pause campaign" }).click();
      await p.getByLabel(/A note for testers/).fill(PAUSE_NOTE);
    },
  },
  {
    name: "builder-dashboard-paused",
    persona: "builder",
    path: (ids) => `/build/${ids.c["lantern-levels-t5n7"]}`,
    after: async (p, _c, ids) => {
      await asBuilder(p, `/api/campaigns/${ids.c["lantern-levels-t5n7"]}/pause`, { note: PAUSE_NOTE });
      await p.getByRole("button", { name: "Continue campaign" }).waitFor();
    },
  },
  {
    name: "builder-home-paused",
    persona: "builder",
    path: "/build",
    after: async (p, _c, ids) => {
      await asBuilder(p, `/api/campaigns/${ids.c["lantern-levels-t5n7"]}/pause`, {});
      await p.getByText("Paused").first().waitFor();
      await p.getByRole("button", { name: /Actions for Lantern/ }).click();
    },
  },
  {
    name: "builder-problems-answer",
    persona: "builder",
    path: (ids) => `/build/${ids.c["lantern-levels-t5n7"]}`,
    full: false,
    after: async (p) => {
      await p.getByRole("button", { name: "It works again" }).click();
      await p.getByLabel(/Your answer/).fill("Fixed in version 1.4.2. Update the app and start level two again.");
    },
  },
  { name: "builder-reminder-offer", persona: "builder", path: (ids) => `/build/${ids.c["harbor-pay-k3m9"]}`, params: "mock-push=off" },
  { name: "settings", persona: "builder", path: "/settings" },
  { name: "settings-reminders-off", persona: "builder", path: "/settings", params: "mock-push=off" },
  { name: "settings-reminders-on", persona: "tester", path: "/settings", params: "mock-push=on" },
  { name: "settings-reminders-blocked", persona: "tester", path: "/settings", params: "mock-push=denied" },
  { name: "settings-reminders-iphone", persona: "tester", path: "/settings", params: "mock-push=apple" },
  { name: "ops-alerts-off", persona: "operator", path: "/ops", params: "mock-push=off" },
  { name: "ops-alerts-iphone", persona: "operator", path: "/ops", params: "mock-push=apple" },
  { name: "settings-reminders-none", persona: "operator", path: "/settings", params: "mock-push=none" },
  {
    name: "card-paused",
    persona: "guest",
    path: "/",
    after: async (p, _c, ids) => {
      await asBuilder(p, `/api/campaigns/${ids.c["lantern-levels-t5n7"]}/pause`, { note: PAUSE_NOTE });
      await p.goto(`${BASE}/c/lantern-levels-t5n7`);
      await p.getByText("Paused, nobody can join right now").waitFor();
    },
  },
  {
    name: "tester-tasks-paused",
    persona: "tester",
    path: "/tasks",
    after: async (p, _c, ids) => {
      await asBuilder(p, `/api/campaigns/${ids.c["lantern-levels-t5n7"]}/pause`, { note: PAUSE_NOTE });
      await p.getByText("Harbor Labs paused this campaign").waitFor();
    },
  },
  {
    name: "tester-runner-paused",
    persona: "tester",
    path: (ids) => `/tasks/${ids.c["lantern-levels-t5n7"]}/${ids.steps["lantern-levels-t5n7"]![3]}`,
    after: async (p, _c, ids) => {
      await p.getByRole("button", { name: "Start this step" }).click();
      await p.getByText("Your one-time code").waitFor();
      await asBuilder(p, `/api/campaigns/${ids.c["lantern-levels-t5n7"]}/pause`, { note: PAUSE_NOTE });
      await p.getByText("Harbor Labs paused this campaign").waitFor();
    },
  },
  {
    name: "tester-runner-paused-not-started",
    persona: "tester",
    path: (ids) => `/tasks/${ids.c["lantern-levels-t5n7"]}/${ids.steps["lantern-levels-t5n7"]![3]}`,
    after: async (p, _c, ids) => {
      await asBuilder(p, `/api/campaigns/${ids.c["lantern-levels-t5n7"]}/pause`, { note: PAUSE_NOTE });
      await p.getByText("Harbor Labs paused this campaign").waitFor();
    },
  },
  {
    name: "tester-problem-dialog",
    persona: "tester",
    path: (ids) => `/tasks/${ids.c["lantern-levels-t5n7"]}/${ids.steps["lantern-levels-t5n7"]![3]}`,
    full: false,
    after: async (p) => {
      await p.getByRole("button", { name: "Start this step" }).click();
      await p.getByRole("button", { name: "The app isn't working?" }).click();
      await p.getByRole("radio", { name: "It shows an error or crashes" }).check();
      await p.getByRole("button", { name: "Tell the builder" }).click();
    },
  },
  {
    name: "tester-problem-answered",
    persona: "tester",
    path: (ids) => `/tasks/${ids.c["lantern-levels-t5n7"]}/${ids.steps["lantern-levels-t5n7"]![3]}`,
    after: async (p, _c, ids) => {
      await p.getByRole("button", { name: "Start this step" }).click();
      await p.getByRole("button", { name: "The app isn't working?" }).click();
      await p.getByLabel("In your words").fill("The profile page stays empty after a game.");
      await p.getByRole("button", { name: "Tell the builder" }).click();
      await p.getByText(/You told Harbor Labs/).waitFor();
      await asBuilder(p, `/api/campaigns/${ids.c["lantern-levels-t5n7"]}/problems/resolve`, { note: "Fixed in version 1.4.2. Update the app first." });
      await p.getByText("says the app works again").waitFor();
    },
  },
  {
    name: "tester-late",
    persona: "tester",
    path: (ids) => `/tasks/${ids.c["lantern-levels-t5n7"]}/${ids.steps["lantern-levels-t5n7"]![3]}`,
    after: async (p) => timeRunsOut(p),
  },
  {
    name: "tester-late-open",
    persona: "tester",
    path: (ids) => `/tasks/${ids.c["lantern-levels-t5n7"]}/${ids.steps["lantern-levels-t5n7"]![3]}`,
    after: async (p) => {
      await timeRunsOut(p);
      await p.getByRole("button", { name: "Hand it in late" }).click();
      await p.getByText(/Accepted until/).first().waitFor();
    },
  },
  {
    name: "tester-late-ending",
    persona: "tester",
    path: (ids) => `/tasks/${ids.c["lantern-levels-t5n7"]}/${ids.steps["lantern-levels-t5n7"]![3]}`,
    after: async (p) => {
      await timeRunsOut(p);
      await mockDb(p, (db) => {
        db.campaigns.find((x) => x.slug === "lantern-levels-t5n7")!.status = "closing";
      });
      await p.reload();
      await p.getByText("This campaign is ending, but").waitFor();
    },
  },
  {
    name: "tester-tasks-late",
    persona: "tester",
    path: (ids) => `/tasks/${ids.c["lantern-levels-t5n7"]}/${ids.steps["lantern-levels-t5n7"]![3]}`,
    after: async (p) => {
      await timeRunsOut(p);
      await p.goto(`${BASE}/tasks`);
      await p.getByText(/Time ran out/).waitFor();
    },
  },
  {
    name: "builder-review-late",
    persona: "builder",
    path: (ids) => `/build/${ids.c["lantern-levels-t5n7"]}/review`,
    after: async (p) => {
      await p.evaluate(() => {
        const m = (window as unknown as { probaMock: { save: () => void; db: () => { submissions: Array<{ status: string; lateByS?: number }> } } }).probaMock;
        for (const x of m.db().submissions) if (x.status === "pending_review") x.lateByS = 5400;
        m.save();
      });
      await p.reload();
      await p.locator("button.review-item").first().click();
      await p.getByText(/after the time ran out/).waitFor();
    },
  },
  { name: "tester-tasks-fresh", persona: "fresh", path: "/tasks", wait: 2500 },
  { name: "testers-list", persona: "builder", path: (ids) => `/build/${ids.c["lantern-levels-t5n7"]}/testers` },
  { name: "testers-list-blocked", persona: "builder", path: (ids) => `/build/${ids.c["harbor-pay-k3m9"]}/testers` },
  {
    name: "testers-block-dialog",
    persona: "builder",
    path: (ids) => `/build/${ids.c["lantern-levels-t5n7"]}/testers`,
    full: false,
    after: async (p) => {
      await p.getByRole("button", { name: "Actions for Otieno J." }).click();
      await p.getByRole("menuitem", { name: "Block tester" }).click();
      await p.getByLabel(/Note for yourself/).waitFor();
    },
  },
  {
    name: "builder-review-record",
    persona: "builder",
    path: (ids) => `/build/${ids.c["lantern-levels-t5n7"]}/review`,
    after: async (p) => {
      await p.getByRole("button", { name: /Mai N\./ }).first().click();
      await p.getByRole("button", { name: "Block this tester" }).waitFor();
    },
  },
  { name: "settings-tester", persona: "tester", path: "/settings" },
  {
    name: "tester-tasks-lost",
    persona: "tester",
    path: "/tasks",
    after: async (p) => {
      await mockDb(p, (d) => {
        const me = d.accounts.find((a) => a.displayName === "Wanjiru K.")!.id;
        d.campaigns.find((c) => c.slug === "quill-reader-f8w3")!.gone = { [me]: new Date(Date.now() - 7_200_000).toISOString() };
      });
      await p.reload();
      await p.getByText(/went to somebody else/).waitFor();
    },
  },
  {
    name: "card-place-released",
    persona: "tester",
    path: "/tasks",
    after: async (p) => {
      await mockDb(p, (d) => {
        const me = d.accounts.find((a) => a.displayName === "Wanjiru K.")!.id;
        const c = d.campaigns.find((c) => c.slug === "quill-reader-f8w3")!;
        c.gone = { [me]: new Date(Date.now() - 7_200_000).toISOString() };
        c.testerCap = 11;
      });
      await p.goto(`${BASE}/c/quill-reader-f8w3`);
      await p.getByRole("button", { name: "Take a place again" }).waitFor();
    },
  },
  {
    name: "card-blocked",
    persona: "tester",
    path: "/tasks",
    after: async (p) => {
      await blockMe(p);
      await p.goto(`${BASE}/c/quill-reader-f8w3`);
      await p.getByText("Quill Studio takes no new steps from you").waitFor();
    },
  },
  {
    name: "tester-tasks-blocked",
    persona: "tester",
    path: "/tasks",
    after: async (p) => {
      await blockMe(p);
      await p.reload();
      await p.getByText(/takes no new steps from you/).first().waitFor();
    },
  },
  {
    name: "tester-stop-dialog",
    persona: "tester",
    path: (ids) => `/tasks/${ids.c["lantern-levels-t5n7"]}/${ids.steps["lantern-levels-t5n7"]![3]}`,
    after: async (p) => {
      await p.getByRole("button", { name: "Start this step" }).click();
      await p.getByRole("button", { name: "Stop this step" }).click();
      await p.getByRole("button", { name: "Stop the step" }).waitFor();
    },
  },
  {
    name: "tester-try-later",
    persona: "tester",
    path: (ids) => `/tasks/${ids.c["lantern-levels-t5n7"]}/${ids.steps["lantern-levels-t5n7"]![3]}`,
    after: async (p) => {
      for (let i = 0; i < 3; i++) {
        await p.getByRole("button", { name: "Start this step" }).click();
        await p.getByRole("button", { name: "Stop this step" }).click();
        await p.getByRole("button", { name: "Stop the step" }).click();
        await p.getByText("Your one-time code").waitFor({ state: "detached" });
      }
      await p.getByText(/You can start this again/).waitFor();
    },
  },
  { name: "tester-welcome-fresh", persona: "fresh", path: "/c/harbor-pay-k3m9/welcome", wait: 4000 },
  {
    name: "tester-runner-daily",
    persona: "tester",
    path: (ids) => `/tasks/${ids.c["tally-play-test-a71c"]}/${ids.steps["tally-play-test-a71c"]![0]}`,
    after: async (p) => {
      await p.getByRole("button", { name: "Start this step" }).click();
      await p.waitForTimeout(400);
    },
  },
  { name: "tester-submissions", persona: "tester", path: "/submissions", params: "mock-hold-queue=1" },
  {
    name: "tester-submissions-delete-dialog",
    persona: "tester",
    path: "/submissions",
    full: false,
    after: async (p) => {
      await p.getByRole("button", { name: "Delete recording" }).first().click();
      await p.waitForTimeout(300);
    },
  },
  {
    name: "tester-submissions-delete-rejected-dialog",
    persona: "tester",
    path: "/submissions",
    full: false,
    after: async (p) => {
      await p.locator("article", { hasText: "Low effort" }).getByRole("button", { name: "Delete recording" }).click();
      await p.waitForTimeout(300);
    },
  },
  {
    name: "tester-submissions-rejected-deleted",
    persona: "tester",
    path: "/submissions",
    after: async (p) => {
      const card = p.locator("article", { hasText: "Low effort" });
      await card.getByRole("button", { name: "Delete recording" }).click();
      await p.getByRole("dialog").getByRole("button", { name: "Delete recording" }).click();
      await p.getByRole("dialog").waitFor({ state: "hidden" });
      await card.scrollIntoViewIfNeeded();
      await p.waitForTimeout(300);
    },
  },
  {
    name: "tester-submissions-can-appeal",
    persona: "tester",
    path: "/submissions",
    before: justRejected,
    after: async (p) => {
      const card = p.locator("article", { hasText: "Low effort" });
      await card.getByText(/kept for you until/).waitFor();
      await card.scrollIntoViewIfNeeded();
    },
  },
  {
    name: "tester-submissions-under-appeal",
    persona: "tester",
    path: "/submissions",
    before: justRejected,
    after: async (p) => {
      const card = p.locator("article", { hasText: "Low effort" });
      await card.getByRole("button", { name: "Appeal this decision" }).click();
      await card.locator("textarea").fill("The session code shows at 0:02 and I talk through every screen.");
      await card.getByRole("button", { name: "Send appeal" }).click();
      await card.getByText("You can delete it once your appeal is decided.").waitFor();
      await p.waitForTimeout(300);
    },
  },
  {
    name: "tester-submissions-deleted",
    persona: "tester",
    path: "/submissions",
    after: async (p) => {
      await p.getByRole("button", { name: "Delete recording" }).first().click();
      await p.getByRole("dialog").getByRole("button", { name: "Delete recording" }).click();
      await p.getByRole("dialog").waitFor({ state: "hidden" });
      await p.waitForTimeout(300);
    },
  },
  { name: "tester-earnings", persona: "tester", path: "/earnings", params: "mock-hold-queue=1" },
  {
    name: "tester-earnings-receipt",
    persona: "tester",
    path: "/earnings",
    params: "mock-hold-queue=1",
    after: async (p) => {
      await p.getByRole("button", { name: "Show proof" }).first().click();
      await p.getByRole("button", { name: "Check the preimage" }).first().click();
      await p.waitForTimeout(300);
    },
  },
  { name: "tester-wallet", persona: "tester", path: "/wallet", wait: 3500 },
  // A channel that closed while Proba was open, the new one, and the old balance on its way back.
  { name: "channel-closed-wallet", persona: "tester", path: "/wallet", params: "mock-wallet=reopening&mock-speed=slow", wait: 21_000 },
  { name: "channel-closed-tasks", persona: "tester", path: "/tasks", params: "mock-wallet=reopening&mock-speed=slow", wait: 21_000 },
  { name: "channel-closed-reopened", persona: "tester", path: "/wallet", params: "mock-wallet=reopening&mock-speed=fast", after: async (p) => p.getByText("Your new payment channel is open.").waitFor({ timeout: 20_000 }) },
  { name: "channel-coming-back", persona: "tester", path: "/wallet", params: "mock-wallet=coming_back&mock-speed=fast", wait: 3500 },
  { name: "channel-back-with-tranches", persona: "builder", path: "/wallet", params: "mock-wallet=back_with_tranches&mock-speed=fast", wait: 3500 },
  {
    name: "channel-closed-tranches",
    persona: "builder",
    path: (ids) => `/build/${ids.c["lantern-levels-t5n7"]}`,
    params: "mock-wallet=back_with_tranches&mock-speed=fast",
    before: async (p) => {
      await mockDb(p, (db) => {
        for (const c of db.campaigns) for (const t of c.tranches) if (t.status !== "settled" && t.status !== "requested") t.channelClosed = true;
      });
    },
    wait: 3500,
  },
  { name: "channel-came-back", persona: "tester", path: "/wallet", params: "mock-wallet=came_back&mock-speed=fast", wait: 3500 },
  { name: "channel-back-elsewhere", persona: "tester", path: "/wallet", params: "mock-wallet=back_elsewhere&mock-speed=fast", wait: 3500 },
  { name: "channel-restoring", persona: "tester", path: "/wallet", params: "mock-wallet=restoring" },
  { name: "channel-restoring-tasks", persona: "tester", path: "/tasks", params: "mock-wallet=restoring" },
  { name: "channel-restoring-funding", persona: "builder", path: (ids) => `/build/${ids.c["harbor-pay-draft"] ?? Object.values(ids.c)[0]}/fund`, params: "mock-wallet=restoring" },
  {
    name: "channel-closed-payouts",
    persona: "tester",
    path: "/earnings",
    params: "mock-wallet=coming_back&mock-speed=fast&mock-hold-queue=1",
    before: async (p) => {
      await mockDb(p, (db) => {
        const mine = db.payouts.filter((x) => x.status !== "paid");
        if (mine[0]) Object.assign(mine[0], { status: "sending", onClosedChannel: true });
        if (mine[1]) Object.assign(mine[1], { status: "needs_capacity", amountShannons: "700000000000" });
      });
    },
    wait: 3500,
  },
  { name: "tester-wallet-other-tab", persona: "tester", path: "/tasks", params: "mock-wallet=other_tab" },
  // Mainnet rules: only with PROBA_SHOTS=mainnet, against a mock server started with VITE_PROBA_NETWORK=mainnet
  // VITE_PROBA_RULES=mainnet.
  { name: "mainnet-landing", persona: "guest", path: "/" },
  { name: "mainnet-tester-earn-first", persona: "tester", path: "/wallet", params: "mock-wallet=awaiting_approval" },
  { name: "mainnet-tester-deposit", persona: "tester", path: "/wallet", params: "mock-wallet=awaiting_deposit" },
  { name: "mainnet-tester-cashout", persona: "tester", path: "/wallet", params: "mock-speed=fast", wait: 5000 },
  { name: "mainnet-builder-deposit", persona: "builder", path: "/wallet", params: "mock-wallet=awaiting_deposit" },
  { name: "mainnet-other-device", persona: "tester", path: "/tasks", params: "mock-wallet=other_device" },
  { name: "mainnet-lost-channel", persona: "tester", path: "/wallet", params: "mock-wallet=lost_channel" },
  {
    name: "mainnet-recover-confirm",
    persona: "tester",
    path: "/wallet",
    params: "mock-wallet=lost_channel",
    after: async (page) => {
      await page.getByRole("button", { name: "Recover my channel" }).first().click();
      await page.getByRole("dialog", { name: "Recover your channel's balance?" }).waitFor({ timeout: 10_000 });
    },
  },
  { name: "mainnet-restoring", persona: "tester", path: "/wallet", params: "mock-wallet=restoring" },
  { name: "mainnet-lost-channel-old", persona: "tester", path: "/wallet", params: "mock-wallet=lost_channel_old" },
  {
    name: "mainnet-after-cashout",
    persona: "tester",
    path: "/wallet",
    params: "mock-speed=fast",
    wait: 5000,
    after: async (page) => {
      await page.getByLabel("Your CKB address").fill("ckb1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsqtp4v9ll345yg0lztplapzwvt24gpq8g4sgwlken");
      await page.getByRole("button", { name: "Cash out", exact: true }).click();
      await page.getByRole("button", { name: "Close channel and send" }).click();
      await page.getByText(/^Cashed out/).waitFor({ timeout: 15_000 });
    },
  },
  { name: "mainnet-earnings", persona: "tester", path: "/earnings", params: "mock-speed=fast", wait: 3000 },
  {
    name: "mainnet-new-channel-confirm",
    persona: "tester",
    path: "/wallet",
    params: "mock-wallet=lost_channel_old",
    after: async (page) => {
      await page.getByRole("button", { name: "Start a new channel" }).first().click();
      await page.getByRole("dialog", { name: "Start a new channel?" }).waitFor({ timeout: 10_000 });
    },
  },
  {
    name: "mainnet-new-channel",
    persona: "tester",
    path: "/wallet",
    params: "mock-wallet=lost_channel_old",
    after: async (page) => {
      await page.getByRole("button", { name: "Start a new channel" }).first().click();
      await page.getByRole("button", { name: "Close the old channel" }).click();
      await page.getByText(/stayed locked in it/).waitFor({ timeout: 10_000 });
    },
  },
  {
    name: "mainnet-no-prf",
    persona: "tester",
    path: "/wallet",
    params: "mock-prf=0",
    after: async (page) => {
      await page.getByRole("button", { name: "Unlock wallet" }).first().click();
      await page.getByText("This passkey cannot hold a mainnet wallet").waitFor({ timeout: 10_000 });
    },
  },
  { name: "tester-wallet-new", persona: "tester", path: "/tasks", params: "mock-wallet=new&mock-speed=fast", wait: 3500 },
  { name: "tester-wallet-unsupported", persona: "tester", path: "/wallet", params: "mock-wallet=unsupported" },
  { name: "tester-wallet-retired", persona: "tester", path: "/wallet", params: "mock-wallet=retired" },
  { name: "tester-reconnecting", persona: "tester", path: "/tasks", params: "mock-sse=down", wait: 4000 },
  {
    name: "tester-offline",
    persona: "tester",
    path: "/earnings",
    after: async (_p, ctx) => {
      await ctx.setOffline(true);
      await _p.waitForTimeout(300);
    },
  },

  { name: "ops", persona: "operator", path: "/ops" },
  { name: "ops-appeals", persona: "operator", path: "/ops/appeals" },
  { name: "ops-appeals-decided", persona: "operator", path: "/ops/appeals?tab=decided" },
  { name: "ops-recordings", persona: "operator", path: "/ops/recordings" },
  {
    name: "ops-recordings-found",
    persona: "operator",
    path: "/ops/recordings",
    after: async (p) => findRecording(p, await mockSubmission(p, (s) => s.status === "pending_review" && s.testerName === "Grace W." && s.evidenceUrl !== null, "evidenceSha256")),
  },
  {
    name: "ops-recordings-confirm",
    persona: "operator",
    path: "/ops/recordings",
    full: false,
    after: async (p) => {
      await findRecording(p, await mockSubmission(p, (s) => s.status === "approved" && s.testerName === "Linh T." && s.evidenceUrl !== null, "evidenceSha256"));
      await p.getByRole("button", { name: "Delete recording" }).click();
      await p.waitForTimeout(300);
    },
  },
  {
    name: "ops-recordings-deleted",
    persona: "operator",
    path: "/ops/recordings",
    after: async (p) => findRecording(p, await mockSubmission(p, (s) => s.evidenceDeleted !== null && s.testerName === "Chidi O.", "evidenceSha256")),
  },
  {
    name: "ops-recordings-none",
    persona: "operator",
    path: "/ops/recordings",
    after: async (p) => findRecording(p, "0".repeat(64)),
  },
  {
    name: "ops-recordings-invalid",
    persona: "operator",
    path: "/ops/recordings",
    after: async (p) => findRecording(p, "not-a-hash"),
  },
];

interface MockSub {
  id: string;
  testerName: string;
  status: string;
  evidenceSha256: string;
  evidenceUrl: string | null;
  evidenceDeleted: unknown;
}

/** A field of the first seeded mock submission matching `pick`. */
async function mockSubmission(page: Page, pick: (s: MockSub) => boolean, field: "id" | "evidenceSha256"): Promise<string> {
  const subs = await page.evaluate(() => (window as unknown as { probaMock: { db: () => { submissions: MockSub[] } } }).probaMock.db().submissions);
  const s = subs.find(pick);
  if (!s) throw new Error("no matching mock submission");
  return s[field];
}

interface MockState {
  accounts: Array<{ id: string; displayName: string }>;
  submissions: Array<{ campaignId: string; status: string; appealUntil?: string | null }>;
  campaigns: Array<{ id: string; slug: string; testerCap: number; gone?: Record<string, string>; listed?: boolean; status?: string; closedAt?: string | null; hidden?: { at: string; note: string }; stopped?: { at: string; note: string } }>;
  blocks?: Array<{ builderId: string; testerId: string; note: string | null; at: string }>;
}
/** Puts the mock's data in a state that takes a day to reach. */
async function mockDb(page: Page, change: (d: MockState) => void) {
  await page.evaluate(`(() => { const m = window.probaMock; (${change.toString()})(m.db()); m.save(); })()`);
}
/** The tester's rejected think-aloud was decided a moment ago, in a campaign that still runs. */
async function justRejected(page: Page) {
  await mockDb(page, (d) => {
    const c = d.campaigns.find((x) => x.slug === "kettle-beta-m4t6")!;
    c.status = "live";
    c.closedAt = null;
    for (const s of d.submissions) if (s.campaignId === c.id && s.status === "rejected") s.appealUntil = new Date(Date.now() + 86_000_000).toISOString();
  });
}
/** Both builders take no new steps from the signed-in tester. */
const blockMe = (page: Page) =>
  mockDb(page, (d) => {
    const me = d.accounts.find((a) => a.displayName === "Wanjiru K.")!.id;
    d.blocks = d.accounts.filter((a) => ["Harbor Labs", "Quill Studio"].includes(a.displayName)).map((b) => ({ builderId: b.id, testerId: me, note: null, at: new Date().toISOString() }));
  });

const PAUSE_NOTE = "Our server is being repaired. We expect to go on this evening.";

/** Something the campaign's builder does while this page is open. */
async function asBuilder(page: Page, path: string, body: object) {
  await page.evaluate(
    async ([path, body]) => {
      const m = (window as unknown as { probaMock: { save: () => void; db: () => { sessionId: string | null; accounts: Array<{ id: string; displayName: string }> } } }).probaMock;
      const d = m.db();
      const was = d.sessionId;
      d.sessionId = d.accounts.find((a) => a.displayName === "Harbor Labs")!.id;
      const res = await fetch(path as string, { method: "POST", body: JSON.stringify(body) });
      d.sessionId = was;
      m.save();
      if (!res.ok) throw new Error(await res.text());
    },
    [path, body] as const,
  );
}

/** Starts the step, and lets its time run out an hour ago. */
async function timeRunsOut(page: Page) {
  await page.getByRole("button", { name: "Start this step" }).click();
  await page.getByText("Your one-time code").waitFor();
  await page.evaluate(() => {
    const m = (window as unknown as { probaMock: { save: () => void; db: () => { claims: Array<{ status: string; expiresAt: string }> } } }).probaMock;
    for (const c of m.db().claims) if (c.status === "active") c.expiresAt = new Date(Date.now() - 3_600_000).toISOString();
    m.save();
  });
  await page.reload();
  await page.getByRole("button", { name: "Hand it in late" }).waitFor();
}

/** Operator recordings tool: paste a hash and search. */
async function findRecording(page: Page, hash: string) {
  await page.getByLabel("Evidence hash").fill(hash);
  await page.getByRole("button", { name: "Find files" }).click();
  await page.waitForTimeout(600);
}

/** Test-only: make getDisplayMedia return a canvas stream so the recorder UI can be screenshotted headless. */
async function stubScreenShare(page: Page) {
  await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 640;
    canvas.height = 400;
    const ctx = canvas.getContext("2d")!;
    setInterval(() => {
      ctx.fillStyle = `hsl(${Date.now() % 360} 30% 60%)`;
      ctx.fillRect(0, 0, 640, 400);
    }, 100);
    navigator.mediaDevices.getDisplayMedia = async () => canvas.captureStream(10);
  });
}

const VIEWPORTS = [
  { label: "desktop", width: 1440, height: 900, mobile: false },
  { label: "mobile", width: 390, height: 844, mobile: true },
];

/** What reaches past the right edge of the window, except inside something that scrolls sideways itself. */
function sticksOut(page: Page): Promise<{ out: string[]; left: number; width: number }> {
  return page.evaluate(() => {
    const vw = document.documentElement.clientWidth;
    const out = [...document.querySelectorAll("body *")]
      .filter((el) => {
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height || r.right <= vw + 1 || getComputedStyle(el).position === "fixed") return false;
        for (let e = el.parentElement; e && e !== document.body; e = e.parentElement) if (["auto", "scroll", "hidden", "clip"].includes(getComputedStyle(e).overflowX)) return false;
        return true;
      })
      .slice(0, 3)
      .map((el) => `${el.tagName.toLowerCase()}.${String(el.className).split(" ").slice(0, 2).join(".")} +${Math.round(el.getBoundingClientRect().right - vw)}`);
    if (document.documentElement.scrollWidth > vw) out.unshift(`page scrolls ${document.documentElement.scrollWidth - vw}`);
    const content = document.querySelector("main .page-head, main h1")?.getBoundingClientRect();
    const box = document.querySelector("main .page")?.getBoundingClientRect();
    return { out, left: Math.round(content?.left ?? 0), width: Math.round(box?.width ?? 0) };
  });
}
let stickingOut = 0;
async function layout(page: Page, name: string, mobile: boolean, errors: string[]) {
  const seen: string[] = [];
  for (const width of mobile ? [390, 360] : [1440, 1280, 1024, 768]) {
    await page.setViewportSize({ width, height: mobile ? 844 : 800 });
    await page.waitForTimeout(120);
    const r = await sticksOut(page);
    seen.push(`${width}: ${r.left}/${r.width}`);
    if (r.out.length) {
      stickingOut++;
      console.log(`OUT ${name} at ${width}: ${r.out.join(", ")}`);
    }
  }
  console.log(`${name.padEnd(44)} ${seen.join("  ")}${errors.length ? `  ERRORS: ${errors.join(" | ").slice(0, 200)}` : ""}`);
}

async function idsFor(page: Page): Promise<Ids> {
  return page.evaluate(() => {
    const db = (window as unknown as { probaMock: { db: () => { campaigns: Array<{ slug: string; id: string; steps: Array<{ id: string }> }> } } }).probaMock.db();
    const c: Record<string, string> = {};
    const steps: Record<string, string[]> = {};
    for (const x of db.campaigns) {
      c[x.slug] = x.id;
      steps[x.slug] = x.steps.map((s) => s.id);
    }
    return { c, steps };
  });
}

async function run(browser: Browser) {
  for (const vp of VIEWPORTS) {
    mkdirSync(join(OUT, vp.label), { recursive: true });
    for (const shot of SHOTS) {
      if (filters.length && !filters.some((f) => shot.name.includes(f))) continue;
      if (shot.desktopOnly && vp.mobile) continue;
      if (shot.name.startsWith("mainnet-") !== (process.env.PROBA_SHOTS === "mainnet")) continue;
      const ctx = await browser.newContext({
        viewport: { width: vp.width, height: vp.height },
        deviceScaleFactor: vp.mobile ? 2 : 1,
        // Firefox has no phone mode; the width is what counts there.
        ...(ENGINE === "firefox" ? {} : { isMobile: vp.mobile }),
        hasTouch: vp.mobile,
        userAgent: vp.mobile && ENGINE !== "firefox" ? PHONE : undefined,
        reducedMotion: "reduce",
      });
      const page = await ctx.newPage();
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
      // Seed and sign in as the persona on a neutral page, then read the generated ids.
      await page.goto(`${BASE}/how-it-runs?mock-reset=1&mock-clear=1&mock-latency=0&mock-as=${shot.persona}${shot.params ? `&${shot.params}` : ""}`);
      await page.waitForFunction(() => "probaMock" in window);
      // The sample review clip is recorded once (about 2.5 s) and cached; let it finish before navigating.
      await page.waitForFunction(() => localStorage.getItem("proba-mock-clip-v2"), undefined, { timeout: 10_000 }).catch(() => errors.push("sample clip not cached"));
      const ids = await idsFor(page);
      await shot.before?.(page, ctx);
      const path = typeof shot.path === "function" ? shot.path(ids) : shot.path;
      await page.goto(`${BASE}${path}`);
      await page.waitForLoadState("networkidle");
      await page.waitForTimeout(shot.wait ?? 1200);
      try {
        await shot.after?.(page, ctx, ids);
      } catch (e) {
        errors.push(`after(): ${(e as Error).message.split("\n")[0]}`);
      }
      if (LAYOUT) {
        await layout(page, shot.name, vp.mobile, errors);
        await ctx.close();
        continue;
      }
      if (shot.full !== false) await page.evaluate(() => window.scrollTo(0, 0));
      const file = join(OUT, vp.label, `${shot.name}.png`);
      await page.screenshot({ path: file, fullPage: shot.full !== false });
      console.log(`${vp.label.padEnd(8)} ${shot.name}${errors.length ? `  ERRORS: ${errors.join(" | ").slice(0, 300)}` : ""}`);
      await ctx.close();
    }
  }
}

const browser = await { chromium, webkit, firefox }[ENGINE].launch();
try {
  await run(browser);
  if (stickingOut) process.exitCode = 1;
} finally {
  await browser.close();
}
