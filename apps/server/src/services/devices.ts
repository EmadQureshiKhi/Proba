/**
 * Which browser an account uses: a random value in a cookie no script can read, stored as its hash. It says nothing about
 * the person or the machine; it only tells that two accounts were used in one browser. Forgotten after 400 days unused.
 */
import { randomBytes } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { sql, type Db, type Tx } from "../db/index.js";
import { hashToken } from "./auth.js";

export const DEVICE_COOKIE = "proba_device";
/** Browsers keep no cookie for longer. */
const DEVICE_DAYS = 400;
const TOKEN_RE = /^[A-Za-z0-9_-]{22}$/;

/** The hash of this browser's cookie, which it gets now if it has none. */
export function browserOf(req: FastifyRequest, reply: FastifyReply, secure: boolean): string {
  let token = req.cookies[DEVICE_COOKIE];
  if (!token || !TOKEN_RE.test(token)) {
    token = randomBytes(16).toString("base64url");
    reply.setCookie(DEVICE_COOKIE, token, { path: "/", httpOnly: true, sameSite: "strict", secure, maxAge: DEVICE_DAYS * 86_400 });
  }
  return hashToken(token);
}

export async function rememberBrowser(db: Db, accountId: string, hash: string, now: Date): Promise<void> {
  await db
    .insertInto("account_device")
    .values({ account_id: accountId, device_hash: hash, first_seen: now, last_seen: now })
    .onConflict((oc) => oc.columns(["account_id", "device_hash"]).doUpdateSet({ last_seen: now }).where("account_device.last_seen", "<", new Date(now.getTime() - 3_600_000)))
    .execute();
}

export async function forgetOldBrowsers(db: Db, now: Date): Promise<void> {
  await db.deleteFrom("account_device").where("last_seen", "<", new Date(now.getTime() - DEVICE_DAYS * 86_400_000)).execute();
}

/** Other accounts with a place in this campaign that were used in a browser this one was used in. */
export async function othersInBrowser(tx: Tx, campaignId: string, accountId: string): Promise<number> {
  const r = await tx
    .selectFrom("enrollment as e")
    .innerJoin("account as a", (j) => j.on("a.id", "=", accountId))
    .select((eb) => eb.fn.countAll<string>().as("n"))
    .where("e.campaign_id", "=", campaignId)
    .where("e.status", "=", "active")
    .where("e.tester_id", "<>", accountId)
    .where(sharedBrowser("e.tester_id", "a.id"))
    .executeTakeFirstOrThrow();
  return Number(r.n);
}

/** SQL: whether this builder blocked this tester, or somebody used in the same browser. */
export const blockedFor = (builder: string, tester: string) =>
  sql<boolean>`EXISTS (SELECT 1 FROM tester_block b WHERE b.builder_id = ${sql.ref(builder)} AND (b.tester_id = ${sql.ref(tester)} OR ${sharedBrowser("b.tester_id", tester)}))`;

/** SQL: whether two accounts were used in the same browser. */
export const sharedBrowser = (a: string, b: string) =>
  sql<boolean>`EXISTS (SELECT 1 FROM account_device x JOIN account_device y ON y.device_hash = x.device_hash WHERE x.account_id = ${sql.ref(a)} AND y.account_id = ${sql.ref(b)})`;
