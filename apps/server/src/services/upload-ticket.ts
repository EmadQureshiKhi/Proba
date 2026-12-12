/**
 * Upload tickets let a browser send a large recording straight to the API host instead of through the
 * frontend host's proxy (which may cap request bodies). A ticket is an HMAC-signed, 15-minute grant for one
 * claim of one account; it carries no other authority.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const TTL_MS = 15 * 60_000;
const secret = process.env.PROBA_TICKET_SECRET ? Buffer.from(process.env.PROBA_TICKET_SECRET) : randomBytes(32);

function sign(payload: string): string {
  return createHmac("sha256", secret).update(payload).digest("base64url");
}

export function issueUploadTicket(accountId: string, claimId: string, now = Date.now()): { token: string; expiresAt: Date } {
  const expiresAt = new Date(now + TTL_MS);
  const payload = Buffer.from(JSON.stringify({ a: accountId, c: claimId, e: expiresAt.getTime() })).toString("base64url");
  return { token: `${payload}.${sign(payload)}`, expiresAt };
}

/** Returns the account id the ticket grants for this claim, or null if invalid, expired or for another claim. */
export function verifyUploadTicket(token: string, claimId: string, now = Date.now()): string | null {
  const [payload, mac] = token.split(".");
  if (!payload || !mac) return null;
  const expected = Buffer.from(sign(payload));
  const given = Buffer.from(mac);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  try {
    const t = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { a: string; c: string; e: number };
    if (t.c !== claimId || t.e < now) return null;
    return t.a;
  } catch {
    return null;
  }
}
