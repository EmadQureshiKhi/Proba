import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiCallError } from "../api/client";
import { keepOn, reminderError, reminderState, supported, turnOff, turnOn } from "./reminders";

const nav = (userAgent: string, platform = "", maxTouchPoints = 0) => ({ userAgent, platform, maxTouchPoints }) as Navigator;
const KEY = "BPUBLICKEYAA";
const raw = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0)).buffer;

/** A browser with a push service that can be looked into. */
function browser(o: { permission?: NotificationPermission; answer?: NotificationPermission; madeWith?: string; subscribeFails?: boolean } = {}) {
  const calls: string[] = [];
  const store = new Map<string, string>();
  let permission = o.permission ?? "default";
  const make = (key: string) => ({
    endpoint: "https://push.example/1",
    options: { applicationServerKey: raw(atob(key.replace(/-/g, "+").replace(/_/g, "/"))) },
    toJSON: () => ({ endpoint: "https://push.example/1", keys: { p256dh: "p", auth: "a" } }),
    unsubscribe: async () => {
      calls.push("browser:unsubscribe");
      sub = null;
      return true;
    },
  });
  let sub: ReturnType<typeof make> | null = o.madeWith ? make(o.madeWith) : null;
  const reg = {
    pushManager: {
      getSubscription: async () => sub,
      subscribe: async ({ applicationServerKey }: { applicationServerKey: string }) => {
        if (o.subscribeFails) throw new DOMException("Registration failed - push service error", "AbortError");
        calls.push("browser:subscribe");
        return (sub = make(applicationServerKey));
      },
    },
  };
  vi.stubGlobal("Notification", { get permission() { return permission; }, requestPermission: async () => (permission = o.answer ?? "granted") });
  vi.stubGlobal("window", { PushManager: class {}, Notification: {} });
  vi.stubGlobal("navigator", { userAgent: "Chrome", platform: "MacIntel", maxTouchPoints: 0, serviceWorker: { getRegistration: async () => reg, register: async () => reg, ready: Promise.resolve(reg) } });
  vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) });
  vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
    calls.push(`${init.method} ${path}`);
    return new Response(JSON.stringify(path === "/api/push/key" ? { key: KEY } : {}), { status: 200 });
  });
  return { calls, store };
}
beforeEach(() => vi.resetModules());
afterEach(() => vi.unstubAllGlobals());

describe("whether this browser can show reminders", () => {
  it("tells an iPhone and an iPad from a browser that is merely old", () => {
    expect(supported(nav("anything"), true)).toBe("yes");
    expect(supported(nav("Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)"), false)).toBe("apple_mobile");
    expect(supported(nav("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", "MacIntel", 5), false)).toBe("apple_mobile");
    expect(supported(nav("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", "MacIntel", 0), false)).toBe("no");
  });

  it("says in words what went wrong", () => {
    expect(reminderError(new ApiCallError(409, "too_many_browsers", "You have reminders on in 10 browsers."), false)).toBe("You have reminders on in 10 browsers.");
    expect(reminderError(new DOMException("push service error", "AbortError"), true)).toMatch(/brave:\/\/settings\/privacy/);
    expect(reminderError(new DOMException("push service error", "AbortError"), false)).toMatch(/not private/);
  });
});

describe("turning reminders on and off", () => {
  it("asks, subscribes and tells the server; the state is the account's own", async () => {
    const b = browser();
    expect(await reminderState("a1")).toBe("off");
    expect(await turnOn("a1")).toBe("on");
    expect(b.calls).toContain("browser:subscribe");
    expect(b.calls).toContain("POST /api/me/push");
    expect(await reminderState("a1")).toBe("on");
    // Somebody else signs in on the same browser: theirs are off until they turn them on.
    expect(await reminderState("a2")).toBe("off");
  });

  it("does nothing on a no, and says it is blocked", async () => {
    const b = browser({ answer: "denied" });
    expect(await turnOn("a1")).toBe("denied");
    expect(b.calls).not.toContain("POST /api/me/push");
    expect(await reminderState("a1")).toBe("denied");
  });

  it("closing the question leaves it off", async () => {
    browser({ answer: "default" });
    expect(await turnOn("a1")).toBe("off");
  });

  it("a subscription made with another server key is replaced", async () => {
    const b = browser({ madeWith: "BOTHERKEYSAA" });
    await turnOn("a1");
    expect(b.calls.filter((c) => c.startsWith("browser:"))).toEqual(["browser:unsubscribe", "browser:subscribe"]);
  });

  it("a push service that does not answer is an error, and nothing is remembered", async () => {
    const b = browser({ subscribeFails: true });
    await expect(turnOn("a1")).rejects.toThrow(/push service/);
    expect(b.store.size).toBe(0);
  });

  it("off tells the server and the browser; a second time is quiet", async () => {
    const b = browser();
    await turnOn("a1");
    b.calls.length = 0;
    await turnOff();
    expect(b.calls.sort()).toEqual(["DELETE /api/me/push", "browser:unsubscribe"]);
    expect(await reminderState("a1")).toBe("off");
    b.calls.length = 0;
    await turnOff();
    expect(b.calls).toEqual([]);
  });

  it("a visit hands an existing subscription over again, and only for its account", async () => {
    const b = browser();
    await turnOn("a1");
    b.calls.length = 0;
    await keepOn("a2");
    expect(b.calls).toEqual([]);
    await keepOn("a1");
    expect(b.calls).toEqual(["POST /api/me/push"]);
  });
});
