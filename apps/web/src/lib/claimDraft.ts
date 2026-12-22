/**
 * What a tester has handed in so far, kept in this browser until the step is submitted. Phones drop a background tab
 * while the tester is in the app, and a paid invoice or a finished upload must survive that.
 */
import type { ClaimDto } from "@proba/shared";
import type { Uploaded } from "./recorderMachine";

export interface PaidInvoice {
  invoice: string;
  preimage: string;
  paymentHash: string;
  evidenceSha256: string;
}

export interface ProofValue {
  upload?: Uploaded;
  /** Screenshots and photos, in the order the tester added them. */
  pictures?: Uploaded[];
  text?: string;
  payment?: PaidInvoice;
}
/** Keyed by proof id; built-in steps use "step". */
export type ProofValues = Record<string, ProofValue>;

const PREFIX = "proba.claim.";
/** Long enough for any step, a pause and a day of late work; anything older is a step nobody came back to. */
const KEEP_MS = 6 * 86_400_000;

interface Stored {
  at: number;
  /** Starting an expired step again keeps its id but not its uploads. */
  startedAt: string;
  values: ProofValues;
}

export function loadClaimDraft(claim: Pick<ClaimDto, "id" | "startedAt">): ProofValues {
  const s = read(PREFIX + claim.id);
  if (!s) return {};
  if (s.startedAt === claim.startedAt) return s.values;
  return Object.fromEntries(Object.entries(s.values).map(([id, { upload: _gone, pictures: _too, ...rest }]) => [id, rest]));
}

export function saveClaimDraft(claim: Pick<ClaimDto, "id" | "startedAt">, values: ProofValues): void {
  try {
    localStorage.setItem(PREFIX + claim.id, JSON.stringify({ at: Date.now(), startedAt: claim.startedAt, values } satisfies Stored));
  } catch {
    // Storage full or blocked: the page still holds everything while it stays open.
  }
}

export function clearClaimDraft(claimId: string): void {
  try {
    localStorage.removeItem(PREFIX + claimId);
    for (const k of Object.keys(localStorage)) {
      if (k.startsWith(PREFIX) && Date.now() - (read(k)?.at ?? 0) > KEEP_MS) localStorage.removeItem(k);
    }
  } catch {
    // Nothing to clean where storage is blocked.
  }
}

function read(key: string): Stored | null {
  try {
    const s = JSON.parse(localStorage.getItem(key) ?? "null") as Stored | null;
    return s && typeof s.values === "object" ? s : null;
  } catch {
    return null;
  }
}
