/**
 * Some browsers (seen on Windows, in Chrome and Edge) refuse a passkey request at once, without opening their window.
 * Sign-up then retries once without the key derivation in the creation request; a second refusal, or a refusal at
 * sign-in, becomes PasskeyRefusedError so the screen can offer the phone. A person closing the window stays "closed".
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const net = vi.hoisted(() => ({ rules: "testnet" }));
vi.mock("../lib/network", async (original) => ({
  ...(await original<typeof import("../lib/network")>()),
  get RULES() {
    return net.rules;
  },
}));
vi.mock("../api/client", async (original) => ({
  ...(await original<typeof import("../api/client")>()),
  api: vi.fn(async (path: string) => {
    if (path === "/api/auth/register/options") {
      return { options: { rp: { id: "testnet.proba.fyi", name: "Proba" }, user: { id: "dXNlcg", name: "u", displayName: "u" }, challenge: "Y2hhbGxlbmdl", pubKeyCredParams: [{ type: "public-key", alg: -7 }], timeout: 60000, authenticatorSelection: { residentKey: "required", userVerification: "required" }, attestation: "none" } };
    }
    if (path === "/api/auth/login/options") return { options: { challenge: "Y2hhbGxlbmdl", timeout: 60000, rpId: "testnet.proba.fyi", userVerification: "required" } };
    if (path === "/api/me") return { account: { id: "a", role: "tester" } };
    return {};
  }),
}));

import { registerPasskey, signInPasskey, unlockWallet, PasskeyRefusedError } from "./passkey";
import { api } from "../api/client";
import { passkeyErrorDetail, passkeyErrorMessage, passkeyHasNoWallet, passkeyRefused } from "./ceremony";

const notAllowed = () => Object.assign(new Error("The operation either timed out or was not allowed."), { name: "NotAllowedError" });
const assertion = (first: ArrayBuffer | null) => ({ id: "c", rawId: new ArrayBuffer(4), type: "public-key", response: { clientDataJSON: new ArrayBuffer(2), authenticatorData: new ArrayBuffer(2), signature: new ArrayBuffer(2) }, getClientExtensionResults: () => (first ? { prf: { results: { first } } } : {}) });
const verified = () => vi.mocked(api).mock.calls.some(([path]) => path === "/api/auth/register/verify");
const fakeCredential = { id: "c", rawId: new ArrayBuffer(4), type: "public-key", authenticatorAttachment: "platform", response: { clientDataJSON: new ArrayBuffer(2), attestationObject: new ArrayBuffer(2), getTransports: () => ["internal"] }, getClientExtensionResults: () => ({}) };

let create: ReturnType<typeof vi.fn>;
let get: ReturnType<typeof vi.fn>;
let clock = 0;

beforeEach(() => {
  create = vi.fn();
  get = vi.fn();
  vi.stubGlobal("navigator", { credentials: { create, get }, userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)", maxTouchPoints: 0 });
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) });
  clock = 0;
  net.rules = "testnet";
  vi.mocked(api).mockClear();
  vi.spyOn(performance, "now").mockImplementation(() => clock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("passkey requests a browser refuses at once", () => {
  it("retries sign-up once without the key derivation in the creation request, and succeeds", async () => {
    create.mockRejectedValueOnce(notAllowed()).mockResolvedValueOnce(fakeCredential);
    const r = await registerPasskey({ displayName: "x", role: "tester" });
    expect(r.me.account.id).toBe("a");
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[0]![0].publicKey.extensions.prf.eval).toBeDefined();
    expect(create.mock.calls[1]![0].publicKey.extensions.prf).toEqual({});
  });

  it("reports a refusal on both attempts, with what the browser said", async () => {
    create.mockRejectedValue(notAllowed());
    const err = await registerPasskey({ displayName: "x", role: "tester" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PasskeyRefusedError);
    expect(passkeyRefused(err)).toBe(true);
    expect(passkeyErrorMessage(err)).toMatch(/didn't open its passkey window/);
    expect(passkeyErrorDetail(err)).toMatch(/^NotAllowedError: /);
  });

  it("offers the phone when this device cannot hold a passkey at all", async () => {
    create.mockRejectedValue(Object.assign(new Error("No authenticator"), { name: "NotSupportedError" }));
    const err = await registerPasskey({ displayName: "x", role: "tester" }).catch((e: unknown) => e);
    expect(passkeyRefused(err)).toBe(true);
  });

  it("keeps a person closing the window as a normal cancel, without a retry", async () => {
    create.mockImplementationOnce(async () => {
      clock = 4000;
      throw notAllowed();
    });
    const err = await registerPasskey({ displayName: "x", role: "tester" }).catch((e: unknown) => e);
    expect(create).toHaveBeenCalledTimes(1);
    expect(passkeyRefused(err)).toBe(false);
    expect(passkeyErrorMessage(err)).toMatch(/prompt was closed/);
  });

  it("does not retry sign-in without the key derivation, which would open a different wallet", async () => {
    get.mockRejectedValue(notAllowed());
    const err = await signInPasskey().catch((e: unknown) => e);
    expect(get).toHaveBeenCalledTimes(1);
    expect(err).toBeInstanceOf(PasskeyRefusedError);
  });

  it("asks for the phone (Chrome's QR code flow) when the user chooses it", async () => {
    create.mockResolvedValueOnce(fakeCredential);
    await registerPasskey({ displayName: "x", role: "tester" }, "phone");
    const opts = create.mock.calls[0]![0].publicKey;
    expect(opts.hints).toEqual(["hybrid"]);
    expect(opts.authenticatorSelection.authenticatorAttachment).toBe("cross-platform");
    get.mockResolvedValueOnce({ ...fakeCredential, response: { clientDataJSON: new ArrayBuffer(2), authenticatorData: new ArrayBuffer(2), signature: new ArrayBuffer(2) } });
    await signInPasskey("phone");
    expect(get.mock.calls.at(-1)![0].publicKey.hints).toEqual(["hybrid"]);
  });
});

describe("wallet keys from a new passkey", () => {
  it("asks once more when creation gave no key, so sign-up and every later unlock open the same wallet", async () => {
    create.mockResolvedValueOnce(fakeCredential);
    get.mockResolvedValueOnce(assertion(new ArrayBuffer(32)));
    const r = await registerPasskey({ displayName: "x", role: "tester" });
    expect(r.keys?.fiberKey).toHaveLength(32);
    expect(r.noKeys).toBeUndefined();
  });

  it("leaves the wallet locked, never on a device key, when that second prompt is closed", async () => {
    create.mockResolvedValueOnce(fakeCredential);
    get.mockRejectedValueOnce(notAllowed());
    const r = await registerPasskey({ displayName: "x", role: "tester" });
    expect(r).toMatchObject({ keys: null, noKeys: "later" });
  });

  it("on mainnet makes no account with a passkey that cannot hold a wallet", async () => {
    net.rules = "mainnet";
    create.mockResolvedValueOnce(fakeCredential);
    get.mockResolvedValueOnce(assertion(null));
    const err = await registerPasskey({ displayName: "x", role: "tester" }).catch((e: unknown) => e);
    expect(passkeyHasNoWallet(err)).toBe(true);
    expect(verified()).toBe(false);
  });

  it("on testnet makes the account and says the passkey has no key", async () => {
    create.mockResolvedValueOnce(fakeCredential);
    get.mockResolvedValueOnce(assertion(null));
    expect(await registerPasskey({ displayName: "x", role: "tester" })).toMatchObject({ keys: null, noKeys: "unsupported" });
    expect(verified()).toBe(true);
  });

  it("does not ask an operator, who has no wallet, for a key", async () => {
    create.mockResolvedValueOnce(fakeCredential);
    await registerPasskey({ displayName: "x", role: "tester", invite: "i".repeat(40) });
    expect(get).not.toHaveBeenCalled();
  });
});

describe("unlocking", () => {
  it("asks for the account's own passkeys, on this device or by phone", async () => {
    get.mockResolvedValue(assertion(new ArrayBuffer(32)));
    await unlockWallet();
    expect(vi.mocked(api)).toHaveBeenCalledWith("/api/auth/login/options", { body: { unlock: true } });
    await unlockWallet("phone");
    expect(get.mock.calls[1]![0].publicKey.hints).toEqual(["hybrid"]);
  });
});
