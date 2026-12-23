/**
 * Mock-mode switches, read from ?mock-* query parameters and kept for the tab in sessionStorage.
 *   mock-as=builder|tester|fresh|operator|guest|builder2   sign in as a seeded persona (one-shot)
 *   mock-reset=1                                     reseed the mock database (one-shot)
 *   mock-wallet=locked|starting|funding|opening_channel|ready|other_tab|other_device|lost_channel|lost_channel_old|restoring|reopening|coming_back|back_with_tranches|came_back|back_elsewhere|awaiting_approval|awaiting_deposit|error|new|retired|unsupported
 *   mock-speed=fast|normal|slow                      wallet setup pace (slow is about 2 minutes)
 *   mock-prf=0                                       passkey without PRF: device-key fallback
 *   mock-sse=down                                    live updates keep reconnecting
 *   mock-latency=0                                   no artificial API latency
 *   mock-wrong-network=1                             the app hands out a mainnet invoice
 *   mock-hold-queue=1                                queued payouts stay queued
 *   mock-payee-offline=1                             new payouts queue as waiting_payee
 *   mock-app=silent                                  the tester's app never confirms anything
 *   mock-push=off|on|denied|apple|none               browser notifications: possible, turned on, blocked, or not taken here
 *   mock-clear=1                                     forget the switches above
 */
export interface MockSettings {
  wallet: string | null;
  speed: "fast" | "normal" | "slow";
  prf: boolean;
  sseDown: boolean;
  latency: number | null;
  wrongNetwork: boolean;
  holdQueue: boolean;
  payeeOffline: boolean;
  appSilent: boolean;
  push: "off" | "on" | "denied" | "apple" | "none" | null;
}

const KEY = "proba-mock-settings";
const DEFAULTS: MockSettings = { wallet: null, speed: "normal", prf: true, sseDown: false, latency: null, wrongNetwork: false, holdQueue: false, payeeOffline: false, appSilent: false, push: null };

export const settings: MockSettings = { ...DEFAULTS };
export const oneShot: { as: string | null; reset: boolean } = { as: null, reset: false };

export function readSettings(): void {
  let stored: Partial<MockSettings>;
  try {
    stored = JSON.parse(sessionStorage.getItem(KEY) ?? "{}") as Partial<MockSettings>;
  } catch {
    stored = {};
  }
  const url = new URL(location.href);
  const q = url.searchParams;
  if (q.get("mock-clear") === "1") stored = {};
  Object.assign(settings, DEFAULTS, stored);
  if (q.has("mock-wallet")) settings.wallet = q.get("mock-wallet") || null;
  if (q.has("mock-speed")) settings.speed = (q.get("mock-speed") as MockSettings["speed"]) ?? "normal";
  if (q.has("mock-prf")) settings.prf = q.get("mock-prf") !== "0";
  if (q.has("mock-sse")) settings.sseDown = q.get("mock-sse") === "down";
  if (q.has("mock-latency")) settings.latency = Number(q.get("mock-latency"));
  if (q.has("mock-wrong-network")) settings.wrongNetwork = q.get("mock-wrong-network") === "1";
  if (q.has("mock-hold-queue")) settings.holdQueue = q.get("mock-hold-queue") === "1";
  if (q.has("mock-payee-offline")) settings.payeeOffline = q.get("mock-payee-offline") === "1";
  if (q.has("mock-app")) settings.appSilent = q.get("mock-app") === "silent";
  if (q.has("mock-push")) settings.push = (q.get("mock-push") || null) as MockSettings["push"];
  oneShot.as = q.get("mock-as");
  oneShot.reset = q.get("mock-reset") === "1";
  try {
    sessionStorage.setItem(KEY, JSON.stringify(settings));
  } catch {
    // ignore
  }
  let changed = false;
  for (const k of [...q.keys()]) {
    if (k.startsWith("mock-")) {
      q.delete(k);
      changed = true;
    }
  }
  if (changed) history.replaceState(history.state, "", url.pathname + (q.toString() ? `?${q}` : "") + url.hash);
}
