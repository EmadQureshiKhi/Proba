/**
 * Passkey registration and sign-in, verified on the server with SimpleWebAuthn.
 * The same ceremony carries the WebAuthn PRF extension; its output never reaches the server and is used only
 * in the browser to derive the user's Fiber node keys.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import type { Env } from "../config/env.js";
import type { Db } from "../db/index.js";
import type { Account } from "../db/types.js";
import { ApiError, badRequest, unauthorized } from "../http/errors.js";

const CHALLENGE_TTL_MS = 5 * 60_000;
const RP_NAME = "Proba";

/**
 * The sites this API serves (PUBLIC_ORIGIN first, then PUBLIC_ORIGINS_EXTRA) and the passkey RP ID for a request.
 * A passkey is bound to the site it was made on, so a new ceremony uses the RP ID of the site asking (its Origin,
 * when it is one of ours), and verification accepts any of our sites: passkeys made on an earlier address keep
 * working there after a new domain is added.
 */
export function rpConfig(env: Env, requestOrigin?: string): { rpID: string; origins: string[]; rpIDs: string[] } {
  const primary = new URL(env.PUBLIC_ORIGIN);
  const extra = env.PUBLIC_ORIGINS_EXTRA.split(",").map((s) => s.trim()).filter(Boolean);
  const origins = [...new Set([primary.origin, ...extra.map((o) => new URL(o).origin)])];
  const rpIDs = [...new Set(origins.map((o) => new URL(o).hostname))];
  const asking = requestOrigin && origins.includes(requestOrigin) ? new URL(requestOrigin).hostname : primary.hostname;
  return { rpID: asking, origins, rpIDs };
}

function challengeFromClientData(clientDataJSON: string): string {
  try {
    const data = JSON.parse(Buffer.from(clientDataJSON, "base64url").toString("utf8")) as { challenge?: string };
    if (!data.challenge) throw new Error("no challenge");
    return data.challenge;
  } catch {
    throw badRequest("bad_response", "The passkey response could not be read.");
  }
}

async function takeChallenge(db: Db, challenge: string, purpose: "register" | "login") {
  const row = await db
    .deleteFrom("webauthn_challenge")
    .where("challenge", "=", challenge)
    .where("purpose", "=", purpose)
    .returningAll()
    .executeTakeFirst();
  if (!row || row.expires_at.getTime() < Date.now()) throw badRequest("challenge_expired", "This sign-in attempt expired. Try again.");
  return row;
}

/** SHA-256 of an operator invite token, as stored. */
export function inviteHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export async function registrationOptions(
  db: Db,
  env: Env,
  input: { displayName: string; role: "builder" | "tester"; country?: string | undefined; invite?: string | undefined },
  requestOrigin?: string,
) {
  if (input.invite) {
    const invite = await db.selectFrom("operator_invite").select(["used_at", "expires_at"]).where("token_sha256", "=", inviteHash(input.invite)).executeTakeFirst();
    if (!invite || invite.used_at || invite.expires_at.getTime() < Date.now()) throw badRequest("invite_invalid", "This operator invite was used or has expired. Ask for a new one.");
  }
  const { rpID } = rpConfig(env, requestOrigin);
  const userID = randomBytes(16);
  const options = await generateRegistrationOptions({
    rpName: RP_NAME,
    rpID,
    userName: input.displayName,
    userDisplayName: input.displayName,
    userID,
    attestationType: "none",
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
  });
  await db.deleteFrom("webauthn_challenge").where("expires_at", "<", new Date()).execute();
  await db
    .insertInto("webauthn_challenge")
    .values({ challenge: options.challenge, purpose: "register", data: JSON.stringify({ ...input, userID: userID.toString("base64url") }), expires_at: new Date(Date.now() + CHALLENGE_TTL_MS) })
    .execute();
  return options;
}

export async function verifyRegistration(db: Db, env: Env, response: RegistrationResponseJSON): Promise<Account> {
  const challenge = challengeFromClientData(response.response?.clientDataJSON ?? "");
  const pending = await takeChallenge(db, challenge, "register");
  const { rpIDs, origins } = rpConfig(env);
  let verified;
  try {
    verified = await verifyRegistrationResponse({ response, expectedChallenge: challenge, expectedOrigin: origins, expectedRPID: rpIDs, requireUserVerification: true });
  } catch (err) {
    throw badRequest("passkey_rejected", `The passkey could not be verified: ${(err as Error).message}`);
  }
  if (!verified.verified) throw badRequest("passkey_rejected", "The passkey could not be verified.");
  const { credential } = verified.registrationInfo;
  const data = pending.data as { displayName: string; role: "builder" | "tester"; country?: string; invite?: string };
  return db.transaction().execute(async (tx) => {
    const account = await tx
      .insertInto("account")
      .values({ role: data.invite ? "operator" : data.role, display_name: data.displayName, country_declared: data.country ?? null })
      .returningAll()
      .executeTakeFirstOrThrow();
    if (data.invite) {
      // Consumed in the same transaction as the account: a used or expired invite creates nothing.
      const used = await tx
        .updateTable("operator_invite")
        .set({ used_at: new Date(), account_id: account.id })
        .where("token_sha256", "=", inviteHash(data.invite))
        .where("used_at", "is", null)
        .where("expires_at", ">", new Date())
        .executeTakeFirst();
      if (used.numUpdatedRows !== 1n) throw badRequest("invite_invalid", "This operator invite was used or has expired. Ask for a new one.");
    }
    await tx
      .insertInto("passkey")
      .values({
        account_id: account.id,
        credential_id: credential.id,
        public_key: Buffer.from(credential.publicKey),
        sign_count: credential.counter,
        transports: credential.transports ?? [],
        prf_salt: Buffer.alloc(0), // PRF salts are per device and never leave the browser
      })
      .execute();
    return account;
  });
}

/** `accountId`: a signed-in account unlocking its wallet; the browser then offers that account's passkeys only. */
export async function authenticationOptions(db: Db, env: Env, requestOrigin?: string, accountId?: string) {
  const { rpID } = rpConfig(env, requestOrigin);
  const own = accountId ? await db.selectFrom("passkey").select(["credential_id", "transports"]).where("account_id", "=", accountId).execute() : [];
  const options = await generateAuthenticationOptions({
    rpID,
    userVerification: "required",
    ...(own.length ? { allowCredentials: own.map((p) => ({ id: p.credential_id, transports: p.transports as never })) } : {}),
  });
  await db.deleteFrom("webauthn_challenge").where("expires_at", "<", new Date()).execute();
  await db.insertInto("webauthn_challenge").values({ challenge: options.challenge, purpose: "login", expires_at: new Date(Date.now() + CHALLENGE_TTL_MS) }).execute();
  return options;
}

export async function verifyAuthentication(db: Db, env: Env, response: AuthenticationResponseJSON): Promise<Account> {
  const challenge = challengeFromClientData(response.response?.clientDataJSON ?? "");
  await takeChallenge(db, challenge, "login");
  const passkey = await db.selectFrom("passkey").selectAll().where("credential_id", "=", response.id).executeTakeFirst();
  // The passkey is real but no account here uses it: made on another Proba site, or its sign-up never finished.
  if (!passkey) throw new ApiError(404, "unknown_passkey", "No Proba account on this site uses that passkey. Pick another passkey, or create an account.");
  const { rpIDs, origins } = rpConfig(env);
  let verified;
  try {
    verified = await verifyAuthenticationResponse({
      response,
      expectedChallenge: challenge,
      expectedOrigin: origins,
      expectedRPID: rpIDs,
      requireUserVerification: true,
      credential: { id: passkey.credential_id, publicKey: new Uint8Array(passkey.public_key), counter: Number(passkey.sign_count), transports: passkey.transports as never },
    });
  } catch (err) {
    throw badRequest("passkey_rejected", `The passkey could not be verified: ${(err as Error).message}`);
  }
  if (!verified.verified) throw unauthorized();
  await db
    .updateTable("passkey")
    .set({ sign_count: verified.authenticationInfo.newCounter, last_used_at: new Date() })
    .where("id", "=", passkey.id)
    .execute();
  return db.selectFrom("account").selectAll().where("id", "=", passkey.account_id).executeTakeFirstOrThrow();
}
