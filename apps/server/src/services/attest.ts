/**
 * SIMULATED Play Integrity attestation for daily_open steps.
 * Real Play Integrity verdicts need a Play Console app; this demo stands in with a server-signed token whose
 * payload covers tester, campaign, claim, campaign day and a nonce, in the shape a requestHash would bind.
 * Every token and every submission built from it is labelled simulated.
 *
 * Secret: PROBA_ATTEST_SECRET, or 32 random bytes per process (tokens then die with the process,
 * which only costs a tester a re-attest).
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const ATTESTATION_KIND = "play_integrity_simulated";

export interface AttestationPayload {
  v: 1;
  kind: typeof ATTESTATION_KIND;
  simulated: true;
  tester: string;
  campaign: string;
  claim: string;
  day: number;
  nonce: string;
  iat: number;
}

let processSecret: Buffer | null = null;

function secret(): Buffer {
  const fromEnv = process.env.PROBA_ATTEST_SECRET;
  if (fromEnv && fromEnv.length >= 16) return Buffer.from(fromEnv, "utf8");
  processSecret ??= randomBytes(32);
  return processSecret;
}

function sign(body: string): Buffer {
  return createHmac("sha256", secret()).update(body).digest();
}

export function issueAttestation(p: { tester: string; campaign: string; claim: string; day: number }, now: Date): string {
  const payload: AttestationPayload = { v: 1, kind: ATTESTATION_KIND, simulated: true, ...p, nonce: randomBytes(16).toString("hex"), iat: Math.floor(now.getTime() / 1000) };
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${body}.${sign(body).toString("base64url")}`;
}

/** The payload if the signature is valid, else null. Field checks are the caller's. */
export function verifyAttestation(token: string): AttestationPayload | null {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [body, sig] = parts as [string, string];
  const expected = sign(body);
  const given = Buffer.from(sig, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Partial<AttestationPayload>;
    if (p.v !== 1 || p.kind !== ATTESTATION_KIND || p.simulated !== true) return null;
    if (typeof p.tester !== "string" || typeof p.campaign !== "string" || typeof p.claim !== "string" || typeof p.day !== "number" || typeof p.nonce !== "string") return null;
    return p as AttestationPayload;
  } catch {
    return null;
  }
}
