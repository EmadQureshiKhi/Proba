/**
 * Passkey sign-up and sign-in. One WebAuthn ceremony does both jobs: the server verifies it and opens a
 * session, and the authenticator's PRF output derives this user's Fiber node keys in the browser, so the
 * server never sees them.
 *
 * Testnet rules: the PRF salt is random per browser profile and kept in localStorage, so two devices never run
 * the same node identity; clearing storage yields a fresh node, and Proba re-requests queued payouts from it.
 * Mainnet rules: real money, so the salt is fixed and the passkey alone derives the wallet. Clearing site data,
 * or a synced passkey on another device, brings the same wallet back; the server holds it to one device at a
 * time. When the authenticator has no PRF, keys fall back to a random device key kept in this profile, and the
 * UI says so.
 */
import type { MeDto, RegisterOptionsBody } from "@proba/shared";
import { api, ApiCallError } from "../api/client";
import type { NodeKeys } from "../wallet/node";
import { RULES } from "../lib/network";

export interface PasskeyResult {
  me: MeDto;
  /** Node keys derived from the passkey PRF; null when they are not available, for the reason in `noKeys`. */
  keys: NodeKeys | null;
  /**
   * unsupported: this passkey cannot derive keys. later: it may, but the second prompt was closed or blocked, so the
   * wallet stays locked until the user unlocks it (never a device key, which would be a different wallet).
   */
  noKeys?: "unsupported" | "later";
}

/** Mainnet rules: the passkey was made but cannot hold a wallet, so no account was created with it. */
export class PasskeyNoWalletError extends Error {
  override readonly name = "PasskeyNoWalletError";
  constructor() {
    super("This passkey cannot hold a mainnet wallet.");
  }
}

const SALT_STORAGE = "proba.wallet.prf-salt";
const DEVICE_KEY_STORAGE = "proba.wallet.device-key.";

const b64urlToBytes = (s: string): Uint8Array => {
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
};
const bytesToB64url = (b: ArrayBuffer | Uint8Array): string => {
  const bytes = b instanceof Uint8Array ? b : new Uint8Array(b);
  let s = "";
  for (const x of bytes) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const buf = (b: Uint8Array): ArrayBuffer => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;

/** Mainnet rules: SHA-256("proba/mainnet/wallet/v1"), the same for every device. */
const MAINNET_SALT = Uint8Array.from("3d019f6a919e88c5caca301d8e16db0f3be07335398dedcba77d3804399d6c23".match(/../g)!.map((h) => parseInt(h, 16)));

/** This profile's PRF salt: random and created once on testnet rules, fixed on mainnet rules. */
export function deviceSalt(): Uint8Array {
  if (RULES === "mainnet") return MAINNET_SALT;
  const stored = localStorage.getItem(SALT_STORAGE);
  if (stored) return b64urlToBytes(stored);
  const salt = crypto.getRandomValues(new Uint8Array(32));
  localStorage.setItem(SALT_STORAGE, bytesToB64url(salt));
  return salt;
}

/** Forget this profile's PRF salt, so the next unlock derives a fresh node identity. */
export function resetDeviceSalt(): void {
  localStorage.removeItem(SALT_STORAGE);
}

/** HKDF-SHA-256 expands the 32-byte PRF output into the Fiber key and the CKB key. */
export async function deriveNodeKeys(prfOutput: ArrayBuffer): Promise<NodeKeys> {
  const ikm = await crypto.subtle.importKey("raw", prfOutput, "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: new TextEncoder().encode("proba/wallet/v1"), info: new TextEncoder().encode("fiber-node-keys") },
    ikm,
    512,
  );
  const bytes = new Uint8Array(bits);
  return { fiberKey: bytes.slice(0, 32), ckbKey: bytes.slice(32, 64) };
}

/** Fallback when PRF is unavailable: a random key pair kept in this profile only. */
export function deviceKeys(accountId: string): NodeKeys {
  const k = DEVICE_KEY_STORAGE + accountId;
  let stored = localStorage.getItem(k);
  if (!stored) {
    stored = bytesToB64url(crypto.getRandomValues(new Uint8Array(64)));
    localStorage.setItem(k, stored);
  }
  const bytes = b64urlToBytes(stored);
  return { fiberKey: bytes.slice(0, 32), ckbKey: bytes.slice(32, 64) };
}

interface CreationOptionsJSON {
  rp: PublicKeyCredentialRpEntity;
  user: { id: string; name: string; displayName: string };
  challenge: string;
  pubKeyCredParams: PublicKeyCredentialParameters[];
  timeout?: number;
  excludeCredentials?: Array<{ id: string; type: "public-key"; transports?: AuthenticatorTransport[] }>;
  authenticatorSelection?: AuthenticatorSelectionCriteria;
  attestation?: AttestationConveyancePreference;
}

interface RequestOptionsJSON {
  challenge: string;
  timeout?: number;
  rpId?: string;
  allowCredentials?: Array<{ id: string; type: "public-key"; transports?: AuthenticatorTransport[] }>;
  userVerification?: UserVerificationRequirement;
}

type PrfResults = { prf?: { enabled?: boolean; results?: { first?: ArrayBuffer } } };

function prfInput(salt: Uint8Array) {
  return { prf: { eval: { first: buf(salt) } } } as AuthenticationExtensionsClientInputs;
}

/** Where the passkey lives: this device, or the user's phone (the browser's QR code flow). */
export type PasskeyVia = "device" | "phone";

/**
 * The browser refused the passkey request at once, without showing its window (some Windows setups do). Carries what
 * the browser said, so the screen can show it.
 */
export class PasskeyRefusedError extends Error {
  override readonly name = "PasskeyRefusedError";
  constructor(readonly detail: string) {
    super("The browser refused the passkey request without opening its window.");
  }
}

/** A refusal faster than this cannot be a person closing the window: the window never opened. */
const INSTANT_MS = 1000;

const errorText = (err: unknown) => {
  const e = err as { name?: string; message?: string };
  return [e?.name, e?.message].filter(Boolean).join(": ") || String(err);
};

/** Ask for the user's phone instead of this device: Chrome then shows its QR code flow. */
function onPhone<T extends PublicKeyCredentialCreationOptions | PublicKeyCredentialRequestOptions>(options: T, via: PasskeyVia): T {
  if (via !== "phone") return options;
  const out = { ...options, hints: ["hybrid"] } as T & { hints: string[] };
  if ("authenticatorSelection" in out && out.authenticatorSelection) {
    (out as PublicKeyCredentialCreationOptions).authenticatorSelection = { ...out.authenticatorSelection, authenticatorAttachment: "cross-platform" };
  }
  return out;
}

/** Runs one WebAuthn call; an instant NotAllowedError becomes PasskeyRefusedError, anything else is rethrown. */
async function ceremony<T>(run: () => Promise<T>): Promise<T> {
  const t0 = performance.now();
  try {
    return await run();
  } catch (err) {
    const name = (err as { name?: string })?.name;
    // NotAllowedError: refused without a window (seen on Windows). NotSupportedError: this device cannot hold the
    // passkey at all. Either way a phone still can.
    if ((name === "NotAllowedError" || name === "NotSupportedError") && performance.now() - t0 < INSTANT_MS) throw new PasskeyRefusedError(errorText(err));
    throw err;
  }
}

function serializeCredential(cred: PublicKeyCredential): Record<string, unknown> {
  const r = cred.response as AuthenticatorAttestationResponse & AuthenticatorAssertionResponse;
  const response: Record<string, unknown> = { clientDataJSON: bytesToB64url(r.clientDataJSON) };
  if ("attestationObject" in r && r.attestationObject) {
    response.attestationObject = bytesToB64url(r.attestationObject);
    response.transports = typeof r.getTransports === "function" ? r.getTransports() : [];
  } else {
    response.authenticatorData = bytesToB64url(r.authenticatorData);
    response.signature = bytesToB64url(r.signature);
    if (r.userHandle) response.userHandle = bytesToB64url(r.userHandle);
  }
  // The PRF output is a key: it is deliberately not sent to the server.
  return { id: cred.id, rawId: bytesToB64url(cred.rawId), type: cred.type, response, clientExtensionResults: {}, authenticatorAttachment: cred.authenticatorAttachment ?? undefined };
}

/** Tell the browser or password manager to forget a passkey Proba has no account for (best effort, new browsers). */
async function forgetPasskey(rpId: string, credentialId: string): Promise<void> {
  const pkc = globalThis.PublicKeyCredential as unknown as { signalUnknownCredential?: (o: { rpId: string; credentialId: string }) => Promise<void> } | undefined;
  await pkc?.signalUnknownCredential?.({ rpId, credentialId }).catch(() => undefined);
}

const prfOutput = (cred: PublicKeyCredential | null): ArrayBuffer | null => (cred?.getClientExtensionResults() as PrfResults | undefined)?.prf?.results?.first ?? null;

/** Ask the passkey just created for its key. Throws when the prompt was closed or blocked. */
async function prfAssertion(rpId: string | undefined, created: PublicKeyCredential, salt: Uint8Array): Promise<ArrayBuffer | null> {
  const r = created.response as AuthenticatorAttestationResponse;
  const transports = (typeof r.getTransports === "function" ? r.getTransports() : []) as AuthenticatorTransport[];
  return prfOutput(
    (await navigator.credentials.get({
      publicKey: {
        challenge: buf(crypto.getRandomValues(new Uint8Array(32))),
        rpId,
        allowCredentials: [{ id: created.rawId, type: "public-key", ...(transports.length ? { transports } : {}) }],
        userVerification: "required",
        extensions: prfInput(salt),
      },
    })) as PublicKeyCredential | null,
  );
}

export async function registerPasskey(input: RegisterOptionsBody, via: PasskeyVia = "device"): Promise<PasskeyResult> {
  const { options } = await api<{ options: CreationOptionsJSON }>("/api/auth/register/options", { body: input });
  const salt = deviceSalt();
  const publicKey = (extensions: AuthenticationExtensionsClientInputs): PublicKeyCredentialCreationOptions =>
    onPhone(
      {
        rp: options.rp,
        user: { id: buf(b64urlToBytes(options.user.id)), name: options.user.name, displayName: options.user.displayName },
        challenge: buf(b64urlToBytes(options.challenge)),
        pubKeyCredParams: options.pubKeyCredParams,
        timeout: options.timeout,
        excludeCredentials: (options.excludeCredentials ?? []).map((c) => ({ ...c, id: buf(b64urlToBytes(c.id)) })),
        authenticatorSelection: options.authenticatorSelection,
        attestation: options.attestation,
        extensions,
      },
      via,
    );
  let cred: PublicKeyCredential | null;
  try {
    cred = (await ceremony(() => navigator.credentials.create({ publicKey: publicKey(prfInput(salt)) }))) as PublicKeyCredential | null;
  } catch (err) {
    if (!(err instanceof PasskeyRefusedError)) throw err;
    // Some platforms refuse a key derivation inside the creation request itself. Ask once more without it: the wallet
    // key is then derived with a second touch below, as for authenticators that only report PRF at creation.
    cred = (await ceremony(() => navigator.credentials.create({ publicKey: publicKey({ prf: {} } as AuthenticationExtensionsClientInputs) }))) as PublicKeyCredential | null;
  }
  if (!cred) throw new Error("Passkey creation was cancelled.");
  let prf = prfOutput(cred);
  let noKeys: PasskeyResult["noKeys"];
  // Many authenticators give the key only when the passkey is used, and some do so without saying it at creation:
  // a second touch settles it, so the wallet made now is the one every later unlock opens. Operators have no wallet.
  if (!prf && !input.invite) {
    try {
      prf = await prfAssertion(options.rp.id, cred, salt);
      if (!prf) noKeys = "unsupported";
    } catch {
      noKeys = "later";
    }
    // Real money never rests on this browser's storage, and an account that cannot hold a wallet is a dead end:
    // say so before there is one, and let the user pick another place for the passkey.
    if (noKeys === "unsupported" && RULES === "mainnet") {
      if (options.rp.id) await forgetPasskey(options.rp.id, cred.id);
      throw new PasskeyNoWalletError();
    }
  }
  await api("/api/auth/register/verify", { body: { response: serializeCredential(cred) } });
  const me = await api<MeDto>("/api/me");
  return { me, keys: prf ? await deriveNodeKeys(prf) : null, ...(noKeys ? { noKeys } : {}) };
}

async function assertPasskey(via: PasskeyVia, unlock: boolean): Promise<PasskeyResult> {
  const { options } = await api<{ options: RequestOptionsJSON }>("/api/auth/login/options", { body: { unlock } });
  const salt = deviceSalt();
  // No lighter retry here: signing in without the key derivation would open a different wallet.
  const cred = (await ceremony(() =>
    navigator.credentials.get({
      publicKey: onPhone(
        {
          challenge: buf(b64urlToBytes(options.challenge)),
          timeout: options.timeout,
          rpId: options.rpId,
          // By phone, the stored transports of a passkey made on this computer would hide the QR code.
          allowCredentials: (options.allowCredentials ?? []).map((c) => ({ type: c.type, id: buf(b64urlToBytes(c.id)), ...(c.transports?.length && via === "device" ? { transports: c.transports } : {}) })),
          userVerification: options.userVerification ?? "required",
          extensions: prfInput(salt),
        },
        via,
      ),
    }),
  )) as PublicKeyCredential | null;
  if (!cred) throw new Error("Sign-in was cancelled.");
  try {
    // Verifying opens the session of the passkey's own account, so keys never run under another account's session.
    await api("/api/auth/login/verify", { body: { response: serializeCredential(cred) } });
  } catch (err) {
    if (err instanceof ApiCallError && err.code === "unknown_passkey" && options.rpId) await forgetPasskey(options.rpId, cred.id);
    throw err;
  }
  const prf = prfOutput(cred);
  const me = await api<MeDto>("/api/me");
  return { me, keys: prf ? await deriveNodeKeys(prf) : null, ...(prf ? {} : { noKeys: "unsupported" as const }) };
}

export const signInPasskey = (via: PasskeyVia = "device"): Promise<PasskeyResult> => assertPasskey(via, false);

/** Unlock the wallet of an already signed-in account (new tab, page reload): one passkey touch. */
export const unlockWallet = (via: PasskeyVia = "device"): Promise<PasskeyResult> => assertPasskey(via, true);
