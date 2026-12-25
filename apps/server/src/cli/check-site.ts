/**
 * Check the public site once, keep the result for the operators and tell them when something is wrong.
 *
 *   tsx src/cli/check-site.ts [--dry]     (--dry: print only, touch neither the database nor anybody's phone)
 *
 * Runs from a systemd timer (deploy/proba-check.timer), apart from the API. PROBA_CHECK_PAGES: other pages of ours to look
 * at, comma-separated. PROBA_CHECK_CAMPAIGNS: slugs that must stay open.
 */
import { createDb } from "../db/index.js";
import { loadEnv } from "../config/env.js";
import { WebPushSender, loadVapidKeys } from "../services/push.js";
import { remindOperators } from "../services/reminders.js";
import { checkSite, recordSiteCheck } from "../services/site-check.js";

const env = loadEnv();
const list = (v: string | undefined) => (v ?? "").split(",").map((s) => s.trim().replace(/\/$/, "")).filter(Boolean);
const checks = await checkSite({
  network: env.PROBA_NETWORK,
  origins: [...new Set([env.PUBLIC_ORIGIN, ...list(env.PUBLIC_ORIGINS_EXTRA)])],
  pages: list(process.env.PROBA_CHECK_PAGES),
  hubWs: env.HUB_PUBLIC_WS,
  campaigns: list(process.env.PROBA_CHECK_CAMPAIGNS),
});
for (const c of checks) console.log(`${c.ok ? "ok  " : "FAIL"} ${c.name}: ${c.detail}`);
if (!process.argv.includes("--dry")) {
  const db = createDb(env.DATABASE_URL, 1);
  const now = new Date();
  await recordSiteCheck(db, checks, now);
  // The API sends reminders every minute, but it may be what is down.
  await remindOperators({ db, push: new WebPushSender(loadVapidKeys(), env.PUBLIC_ORIGIN.startsWith("https://") ? env.PUBLIC_ORIGIN : "https://proba.fyi") }, now);
  await db.destroy();
}
process.exit(checks.every((c) => c.ok) ? 0 : 1);
