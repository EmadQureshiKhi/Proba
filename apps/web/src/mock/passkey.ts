import type { PasskeyApi } from "../auth/ceremony";
import type { NodeKeys } from "../wallet/node";
import { IDS, getDb } from "./db";
import { registerAccount, signInAs } from "./server";
import { settings } from "./settings";
import { sleep } from "./util";

const LAST = "proba-mock-last-account";

function fakeKeys(): NodeKeys {
  return { fiberKey: crypto.getRandomValues(new Uint8Array(32)), ckbKey: crypto.getRandomValues(new Uint8Array(32)) };
}

export const mockPasskeys: PasskeyApi = {
  async support() {
    // mock-inapp=Telegram and mock-route=phone|none show the other sign-up routes.
    const q = new URLSearchParams(location.search);
    const route = q.get("mock-route");
    return { os: q.get("mock-inapp") ? "ios" : "windows", webauthn: route !== "none", platformAuthenticator: route !== "phone", phone: true, prf: true, inApp: q.get("mock-inapp") };
  },
  async register(input) {
    await sleep(900);
    const me = registerAccount(input);
    localStorage.setItem(LAST, me.account.id);
    return { me, keys: settings.prf ? fakeKeys() : null };
  },
  async signIn() {
    await sleep(800);
    const last = localStorage.getItem(LAST);
    const id = last && getDb().accounts.some((a) => a.id === last) ? last : IDS.tester;
    const me = signInAs(id);
    localStorage.setItem(LAST, id);
    return { me, keys: settings.prf ? fakeKeys() : null };
  },
  async unlock() {
    await sleep(700);
    const me = signInAs(getDb().sessionId ?? IDS.tester);
    return { me, keys: settings.prf ? fakeKeys() : null };
  },
  deviceKeys() {
    return fakeKeys();
  },
  resetDeviceSalt() {
    settings.wallet = null;
    sessionStorage.setItem("proba-mock-settings", JSON.stringify(settings));
  },
  async autoUnlock() {
    if (settings.wallet === "locked" || !settings.prf) return null;
    return fakeKeys();
  },
};

export function rememberPersona(id: string): void {
  localStorage.setItem(LAST, id);
}
