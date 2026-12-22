/**
 * Chooses the passkey implementation: the real WebAuthn ceremonies in auth/passkey.ts, or the mock
 * (dynamic import, so it never ships in the production bundle). Screens use this object only.
 */
import type { MeDto, RegisterOptionsBody } from "@proba/shared";
import { errorMessage } from "../api/errors";
import type { NodeKeys } from "../wallet/node";
import { onHandheld, passkeySupport, type PasskeySupport } from "./browser";
import { deviceKeys, registerPasskey, resetDeviceSalt, signInPasskey, unlockWallet, type PasskeyResult, type PasskeyVia } from "./passkey";

export type { PasskeyVia };

export interface PasskeyApi {
  support(): Promise<PasskeySupport>;
  register(input: RegisterOptionsBody, via?: PasskeyVia): Promise<PasskeyResult>;
  signIn(via?: PasskeyVia): Promise<PasskeyResult>;
  /** One passkey touch for an already signed-in session, limited to that account's passkeys. */
  unlock(via?: PasskeyVia): Promise<PasskeyResult>;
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
  if (name === "PasskeyRefusedError") return onHandheld() ? "Your phone didn't open its passkey window. Try again, or open Proba in Chrome or Safari." : "This device didn't open its passkey window. Try your phone instead.";
  if (name === "PasskeyNoWalletError") return "This passkey can't hold a mainnet wallet. No account was created.";
  if (name === "NotAllowedError" || name === "AbortError") return "The passkey prompt was closed. Try again when you are ready.";
  if (name === "InvalidStateError") return "This device already has a Proba passkey. Sign in instead.";
  if (name === "NotSupportedError" || name === "SecurityError") return "This browser cannot use passkeys here. Open Proba in Chrome, Edge or Safari.";
  return errorMessage(err);
}

/** True when the browser refused at once (no passkey window), so the screen should offer the phone instead. */
export function passkeyRefused(err: unknown): boolean {
  return (err as { name?: string })?.name === "PasskeyRefusedError";
}

/** The user closed the passkey window, or it had nothing to offer: a passkey from another Proba site looks like this. */
export function passkeyClosed(err: unknown): boolean {
  const name = (err as { name?: string })?.name;
  return name === "NotAllowedError" || name === "AbortError";
}

/** Mainnet rules: the passkey cannot derive wallet keys, and no account was made. */
export function passkeyHasNoWallet(err: unknown): boolean {
  return (err as { name?: string })?.name === "PasskeyNoWalletError";
}

/** What the browser itself said, for a refusal; shown small under the message so a user can report it. */
export function passkeyErrorDetail(err: unknown): string | null {
  return passkeyRefused(err) ? ((err as { detail?: string }).detail ?? null) : null;
}
