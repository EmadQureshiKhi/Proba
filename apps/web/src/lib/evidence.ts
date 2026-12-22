/**
 * Evidence hashing. A recording's evidence hash is the SHA-256 of the file's bytes.
 * Non-file evidence uses the exact formulas the server checks, from @proba/shared (api-extra.ts).
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { attestationEvidenceSha256, paymentProofEvidenceSha256, sha256Hex } from "@proba/shared";

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

export async function sha256OfText(text: string): Promise<string> {
  return sha256Hex(new TextEncoder().encode(text));
}

/** A long recording does not fit in a phone's memory twice, so it is hashed piece by piece. */
const HASH_WHOLE_BELOW = 32 * 1024 * 1024;
export async function sha256OfBlob(blob: Blob): Promise<string> {
  if (blob.size < HASH_WHOLE_BELOW) return sha256Hex(new Uint8Array(await blob.arrayBuffer()));
  const h = sha256.create();
  for (let at = 0; at < blob.size; at += HASH_WHOLE_BELOW) h.update(new Uint8Array(await blob.slice(at, at + HASH_WHOLE_BELOW).arrayBuffer()));
  return bytesToHex(h.digest());
}

/** Evidence hash for a make_payment step: the app invoice paid and the preimage learned by paying it. */
export function paymentProofHash(proof: { invoice: string; preimage: string }): Promise<string> {
  return paymentProofEvidenceSha256(proof);
}

/** Evidence hash for a daily_open step: SHA-256 of the attestation token returned by /attest. */
export function attestationHash(token: string): Promise<string> {
  return attestationEvidenceSha256(token);
}

/** Check a receipt: SHA-256(preimage bytes) must equal the payment hash (Proba's invoices use sha256). */
export async function preimageMatches(preimage: string, paymentHash: string): Promise<boolean> {
  const hex = preimage.replace(/^0x/, "");
  if (!/^[0-9a-f]*$/i.test(hex) || hex.length % 2 !== 0) return false;
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  const digest = await sha256Hex(bytes);
  return `0x${digest}` === paymentHash.toLowerCase() || digest === paymentHash.toLowerCase();
}

/** Fiber testnet invoices start with "fibt"; mainnet with "fibb". */
export function invoiceNetwork(invoice: string): "testnet" | "mainnet" | "unknown" {
  const v = invoice.trim().toLowerCase();
  if (v.startsWith("fibt")) return "testnet";
  if (v.startsWith("fibb")) return "mainnet";
  return "unknown";
}
