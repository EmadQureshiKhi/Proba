/**
 * Chooses the passkey implementation: the real WebAuthn ceremonies in auth/passkey.ts, or the mock
 * (dynamic import, so it never ships in the production bundle). Screens use this object only.
 */
import type { MeDto, RegisterOptionsBody } from "@proba/shared";
import type { NodeKeys } from "../wallet/node";
import { deviceKeys, passkeySupport, registerPasskey, resetDeviceSalt, signInPasskey, unlockWallet, type PasskeyResult, type PasskeySupport } from "./passkey";

export interface PasskeyApi {
  support(): Promise<PasskeySupport>;
  register(input: RegisterOptionsBody): Promise<PasskeyResult>;
  signIn(): Promise<PasskeyResult>;
  /** One passkey touch for an already signed-in session; null when the authenticator has no PRF. */
  unlock(): Promise<NodeKeys | null>;
  /** The no-PRF fallback: a random key kept in this browser profile. */
  deviceKeys(accountId: string): NodeKeys;
  /** Forget this profile's wallet identity so the next unlock derives a fresh node. */
  resetDeviceSalt(): void;
  /** Mock mode only: unlock on reload without a ceremony. */
  autoUnlock?(me: MeDto): Promise<NodeKeys | null>;
}

export async function loadPasskeyApi(): Promise<PasskeyApi> {
  if (import.meta.env.VITE_PROBA_MOCK === "1") {
    const { mockPasskeys } = await import("../mock/passkey");
    return mockPasskeys;
  }
  return { support: passkeySupport, register: registerPasskey, signIn: signInPasskey, unlock: unlockWallet, deviceKeys, resetDeviceSalt };
}

/** Friendly copy for WebAuthn failures. */
export function passkeyErrorMessage(err: unknown): string {
  const name = (err as { name?: string })?.name;
  if (name === "NotAllowedError" || name === "AbortError") return "The passkey prompt was closed. Try again when you are ready.";
  if (name === "InvalidStateError") return "This device already has a Proba passkey. Sign in instead.";
  if (name === "NotSupportedError" || name === "SecurityError") return "This browser cannot use passkeys here. Use desktop Chrome or Android Chrome.";
  if (err instanceof Error && err.message) return err.message;
  return "Something went wrong with the passkey. Try again.";
}
