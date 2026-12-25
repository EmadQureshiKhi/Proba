/**
 * Browser notifications (Web Push). The browser hands over an address at its own push service and a key; the message is
 * encrypted to that key, so the push service never reads it. Only the push services browsers really use are called: the
 * address comes from the browser, and without that rule anyone could make this server call any host.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { WebPushError, generateVAPIDKeys, sendNotification, type VapidKeys } from "web-push";
import type { PushMessage, PushSubscribeBody } from "@proba/shared";
import { KEYS_DIR } from "../config/paths.js";
import type { Ctx } from "../context.js";
import type { PushSubscriptionRow } from "../db/types.js";
import { ApiError, badRequest, conflict } from "../http/errors.js";

/** delivered: accepted by the push service. gone: the browser took the permission back. later: try again. */
export type PushOutcome = "delivered" | "gone" | "later";

export interface PushSender {
  readonly publicKey: string;
  send(to: Pick<PushSubscriptionRow, "endpoint" | "p256dh" | "auth">, message: PushMessage, ttlS: number): Promise<PushOutcome>;
}

/** Chrome and most Chromium browsers, Firefox, Edge on Windows, Safari. */
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^android\.googleapis\.com$/, /^jmt17\.google\.com$/, /^([a-z0-9-]+\.)*push\.services\.mozilla\.com$/, /^([a-z0-9-]+\.)+notify\.windows\.com$/, /^([a-z0-9-]+\.)*push\.apple\.com$/];

export function isPushEndpoint(endpoint: string): boolean {
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    return false;
  }
  return u.protocol === "https:" && u.port === "" && !u.username && !u.password && PUSH_HOSTS.some((h) => h.test(u.hostname));
}

/** The server's own key pair, made on first use. A lost key ends every subscription, so it lives with the other keys. */
export function loadVapidKeys(dir = KEYS_DIR): VapidKeys {
  const file = path.join(dir, "vapid.json");
  if (!existsSync(file)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify(generateVAPIDKeys()), { mode: 0o600 });
  }
  return JSON.parse(readFileSync(file, "utf8")) as VapidKeys;
}

export class WebPushSender implements PushSender {
  readonly publicKey: string;
  constructor(
    private readonly keys: VapidKeys,
    /** Who the push service can turn to: this site. */
    private readonly subject: string,
  ) {
    this.publicKey = keys.publicKey;
  }

  async send(to: Pick<PushSubscriptionRow, "endpoint" | "p256dh" | "auth">, message: PushMessage, ttlS: number): Promise<PushOutcome> {
    if (!isPushEndpoint(to.endpoint)) return "gone";
    try {
      await sendNotification({ endpoint: to.endpoint, keys: { p256dh: to.p256dh, auth: to.auth } }, JSON.stringify(message), {
        vapidDetails: { subject: this.subject, ...this.keys },
        TTL: ttlS,
        urgency: "normal",
        topic: createHash("sha256").update(message.tag).digest("base64url").slice(0, 32),
        timeout: 10_000,
      });
      return "delivered";
    } catch (err) {
      const status = err instanceof WebPushError ? err.statusCode : 0;
      // 400 and 403: a subscription made with other keys. It will never work, and the browser makes a new one.
      return [400, 403, 404, 410].includes(status) ? "gone" : "later";
    }
  }
}

// ---------- Subscriptions ----------

const MAX_BROWSERS = 10;
/** A browser whose push service has not taken anything for a week, over several tries, is given up. */
const MAX_FAILURES = 5;
const GIVE_UP_MS = 7 * 86_400_000;

export async function subscribe(ctx: Ctx, accountId: string, body: PushSubscribeBody): Promise<void> {
  if (!ctx.push) throw new ApiError(503, "push_unavailable", "This server sends no notifications.");
  if (!isPushEndpoint(body.endpoint)) throw badRequest("unknown_push_service", "Proba does not know the notification service of this browser.");
  const values = { account_id: accountId, endpoint: body.endpoint, p256dh: body.keys.p256dh, auth: body.keys.auth };
  await ctx.db.transaction().execute(async (tx) => {
    await tx.selectFrom("account").select("id").where("id", "=", accountId).forNoKeyUpdate().execute();
    const others = await tx.selectFrom("push_subscription").select((eb) => eb.fn.countAll<string>().as("n")).where("account_id", "=", accountId).where("endpoint", "<>", body.endpoint).executeTakeFirstOrThrow();
    if (Number(others.n) >= MAX_BROWSERS) throw conflict("too_many_browsers", `Reminders are on in ${MAX_BROWSERS} browsers already. Turn them off in one of them first.`);
    // The same browser under another account: the reminders are for whoever is signed in now.
    await tx.insertInto("push_subscription").values(values).onConflict((oc) => oc.column("endpoint").doUpdateSet({ ...values, failures: 0, failing_since: null })).execute();
  });
}

export async function unsubscribe(ctx: Ctx, accountId: string, endpoint: string): Promise<void> {
  await ctx.db.deleteFrom("push_subscription").where("account_id", "=", accountId).where("endpoint", "=", endpoint).execute();
}

/** Send to every browser of an account: "delivered" when at least one push service took it, "later" when one may yet. */
export async function notify(ctx: Pick<Ctx, "db" | "push">, accountId: string, message: PushMessage, ttlS: number): Promise<PushOutcome> {
  if (!ctx.push) return "gone";
  const subs = await ctx.db.selectFrom("push_subscription").selectAll().where("account_id", "=", accountId).execute();
  const outcomes = await Promise.all(
    subs.map(async (s) => {
      const outcome = await ctx.push!.send(s, message, ttlS);
      const since = s.failing_since ?? new Date();
      if (outcome === "gone" || (outcome === "later" && Date.now() - since.getTime() > GIVE_UP_MS && s.failures + 1 >= MAX_FAILURES)) await ctx.db.deleteFrom("push_subscription").where("id", "=", s.id).execute();
      else await ctx.db.updateTable("push_subscription").set(outcome === "delivered" ? { last_ok_at: new Date(), failures: 0, failing_since: null } : { failures: s.failures + 1, failing_since: since }).where("id", "=", s.id).execute();
      return outcome;
    }),
  );
  return (["delivered", "later"] as const).find((o) => outcomes.includes(o)) ?? "gone";
}
