/**
 * Invoice descriptions Proba writes and checks.
 * A payout invoice is issued by the tester's own node and binds the evidence hash,
 * so the signed invoice and its paid preimage prove which evidence was paid for.
 */
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const SHA256 = "[0-9a-f]{64}";

export type PayoutKind = "base" | "bonus" | "repro_fee" | "refund" | "probe";

export interface PayoutDescription {
  campaignId: string;
  /** Submission id for step payouts; payout id for refunds and probes. */
  refId: string;
  kind: PayoutKind;
  evidenceSha256: string;
}

export function payoutDescription(d: PayoutDescription): string {
  return `proba:v1:${d.kind}:${d.campaignId}:${d.refId}:${d.evidenceSha256}`;
}

const PAYOUT_RE = new RegExp(`^proba:v1:(base|bonus|repro_fee|refund|probe):(${UUID}):(${UUID}):(${SHA256})$`);

export function parsePayoutDescription(text: string): PayoutDescription | null {
  const m = PAYOUT_RE.exec(text);
  if (!m) return null;
  return { kind: m[1] as PayoutKind, campaignId: m[2]!, refId: m[3]!, evidenceSha256: m[4]! };
}

export function trancheDescription(campaignId: string, idx: number): string {
  return `proba:v1:tranche:${campaignId}:${idx}`;
}

/** Lower-case hex SHA-256 of bytes, via WebCrypto (browser and Node 22+). */
export async function sha256Hex(data: ArrayBuffer | Uint8Array): Promise<string> {
  const view = data instanceof Uint8Array ? data : new Uint8Array(data);
  const digest = await crypto.subtle.digest("SHA-256", view as unknown as ArrayBuffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
