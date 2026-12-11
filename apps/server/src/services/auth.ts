/** Cookie sessions. The cookie holds a random token; the database stores only its SHA-256. */
import { createHash, randomBytes } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Db } from "../db/index.js";
import type { Account } from "../db/types.js";

export const SESSION_COOKIE = "proba_sid";
const SESSION_DAYS = 30;

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** Create a session row and return the raw token (only the hash is stored). */
export async function createSessionToken(db: Db, accountId: string): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  await db
    .insertInto("session")
    .values({ token_hash: hashToken(token), account_id: accountId, expires_at: new Date(Date.now() + SESSION_DAYS * 86_400_000) })
    .execute();
  return token;
}

export async function createSession(db: Db, reply: FastifyReply, accountId: string, secure: boolean): Promise<void> {
  const token = await createSessionToken(db, accountId);
  reply.setCookie(SESSION_COOKIE, token, { path: "/", httpOnly: true, sameSite: "strict", secure, maxAge: SESSION_DAYS * 86_400 });
}

export async function destroySession(db: Db, req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const token = req.cookies[SESSION_COOKIE];
  if (token) await db.deleteFrom("session").where("token_hash", "=", hashToken(token)).execute();
  reply.clearCookie(SESSION_COOKIE, { path: "/" });
}

export async function sessionAccount(db: Db, req: FastifyRequest): Promise<Account | null> {
  const token = req.cookies[SESSION_COOKIE];
  if (!token) return null;
  const row = await db
    .selectFrom("session")
    .innerJoin("account", "account.id", "session.account_id")
    .selectAll("account")
    .where("session.token_hash", "=", hashToken(token))
    .where("session.expires_at", ">", new Date())
    .executeTakeFirst();
  return row ?? null;
}
