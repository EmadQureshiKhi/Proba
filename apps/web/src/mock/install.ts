/**
 * Mock mode bootstrap (VITE_PROBA_MOCK=1 only; main.tsx imports this dynamically so production never ships it).
 * Patches fetch, XMLHttpRequest and EventSource for /api/* so the app's real data layer runs unchanged.
 */
import { publish, subscribe } from "./bus";
import { sampleClipUrl } from "./clip";
import { IDS, SAMPLE_MERCHANT_PUBKEY, getDb, loadDb, save } from "./db";
import { rememberPersona } from "./passkey";
import { config, handle, handleEvidence, handleParts, tickTimeouts } from "./server";
import { oneShot, readSettings, settings } from "./settings";

export async function installMock(): Promise<void> {
  readSettings();
  await loadDb(oneShot.reset);
  if (oneShot.as) {
    const map: Record<string, string | null> = { builder: IDS.builder, tester: IDS.tester, operator: IDS.operator, builder2: IDS.builder2, fresh: IDS.fresh, guest: null };
    const id = oneShot.as in map ? map[oneShot.as]! : oneShot.as;
    getDb().sessionId = id;
    if (id) rememberPersona(id);
    save();
  }
  if (settings.latency !== null) config.latency = [settings.latency, settings.latency];
  config.wrongNetwork = settings.wrongNetwork;
  config.holdQueue = settings.holdQueue;
  config.payeeOffline = settings.payeeOffline;
  config.appSilent = settings.appSilent;
  config.push = settings.push !== null;
  if (settings.push) playNotifications(settings.push);

  (globalThis as { __probaSampleMerchant?: string }).__probaSampleMerchant = SAMPLE_MERCHANT_PUBKEY;
  // Simulate a device without WebAssembly threads, where only the custodial fallback works.
  if (settings.wallet === "unsupported") (globalThis as { __probaNoNode?: boolean }).__probaNoNode = true;
  patchFetch();
  patchXhr();
  patchEventSource();
  setInterval(tickTimeouts, 1000);
  void sampleClipUrl();
  (window as unknown as { probaMock: unknown }).probaMock = { db: getDb, save, publish, settings, config };
  if (import.meta.env.VITE_PROBA_DEMO === "1") {
    const { mountDemoBar } = await import("./demo-bar");
    const id = getDb().sessionId;
    const view = id === IDS.builder ? "builder" : id === IDS.tester ? "tester" : id === IDS.operator ? "operator" : id ? null : "guest";
    mountDemoBar(view, import.meta.env.VITE_PROBA_LIVE_URL ?? "");
  }
  console.info("[proba] mock mode: API, wallet and passkeys are simulated in this tab.");
}

/** The browser's side of notifications, so every state of the reminders can be looked at without a push service. */
function playNotifications(mode: NonNullable<typeof settings.push>): void {
  if (mode === "apple" || mode === "none") {
    delete (window as { PushManager?: unknown }).PushManager;
    if (mode === "apple") Object.defineProperty(navigator, "userAgent", { configurable: true, value: "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1" });
    return;
  }
  // Safari on an iPhone has none to stand in for.
  if (!("Notification" in window)) return;
  let permission: NotificationPermission = mode === "on" ? "granted" : mode === "denied" ? "denied" : "default";
  let on = mode === "on";
  if (on) localStorage.setItem("proba.reminders.for", getDb().sessionId ?? "");
  Object.defineProperty(Notification, "permission", { configurable: true, get: () => permission });
  Notification.requestPermission = async () => (permission = permission === "default" ? "granted" : permission);
  const sub = {
    endpoint: "https://push.example/mock",
    options: { applicationServerKey: null },
    toJSON: () => ({ endpoint: "https://push.example/mock", keys: { p256dh: "mock", auth: "mock" } }),
    unsubscribe: async () => {
      on = false;
      return true;
    },
  };
  const reg = {
    pushManager: {
      getSubscription: async () => (on ? sub : null),
      subscribe: async () => {
        on = true;
        return sub;
      },
    },
  } as unknown as ServiceWorkerRegistration;
  const sw = navigator.serviceWorker;
  sw.getRegistration = async () => reg;
  sw.register = async () => reg;
  Object.defineProperty(sw, "ready", { configurable: true, value: Promise.resolve(reg) });
}

function isApi(u: URL): boolean {
  return u.origin === location.origin && u.pathname.startsWith("/api/");
}

function patchFetch() {
  const realFetch = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(href, location.origin);
    if (!isApi(url)) return realFetch(input, init);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    let body: unknown;
    if (typeof init?.body === "string" && init.body) {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    const res = await handle({ method, path: url.pathname, query: url.searchParams, body, headers: {} });
    if (res.text !== undefined) return new Response(res.text, { status: res.status, headers: { "content-type": res.contentType ?? "text/plain" } });
    return new Response(JSON.stringify(res.json ?? {}), { status: res.status, headers: { "content-type": "application/json" } });
  };
}

function patchXhr() {
  const Real = window.XMLHttpRequest;
  type MockState = { method: string; path: string; query: URLSearchParams; headers: Record<string, string>; status: number; text: string; ready: number; aborted: boolean };
  const state = new WeakMap<XMLHttpRequest, MockState>();

  class MockXhr extends Real {
    override open(method: string, url: string | URL, async?: boolean, user?: string | null, password?: string | null): void {
      const u = new URL(String(url), location.origin);
      if (isApi(u)) {
        state.set(this, { method, path: u.pathname, query: u.searchParams, headers: {}, status: 0, text: "", ready: 1, aborted: false });
        return;
      }
      super.open(method, url, async ?? true, user ?? null, password ?? null);
    }
    override setRequestHeader(name: string, value: string): void {
      const s = state.get(this);
      if (s) s.headers[name.toLowerCase()] = value;
      else super.setRequestHeader(name, value);
    }
    override abort(): void {
      const s = state.get(this);
      if (!s) return super.abort();
      s.aborted = true;
      s.ready = 4;
      this.dispatchEvent(new ProgressEvent("abort"));
      this.dispatchEvent(new ProgressEvent("loadend"));
    }
    override send(body?: Document | XMLHttpRequestBodyInit | null): void {
      const s = state.get(this);
      if (!s) return super.send(body);
      const blob = body instanceof Blob ? body : new Blob([typeof body === "string" ? body : ""]);
      const total = Math.max(1, blob.size);
      const steps = 18;
      let i = 0;
      const tick = () => {
        if (s.aborted) return;
        i++;
        const loaded = Math.min(total, Math.round((total * i) / steps));
        this.upload.dispatchEvent(new ProgressEvent("progress", { lengthComputable: true, loaded, total }));
        if (i < steps) {
          setTimeout(tick, 70 + Math.random() * 60);
          return;
        }
        void (async () => {
          const m = /^\/api\/claims\/([^/]+)\/evidence$/.exec(s.path);
          const parts = /^\/api\/claims\/([^/]+)\/uploads(?:\/([^/]+))?(?:\/(finish))?$/.exec(s.path);
          const res = m
            ? await handleEvidence(decodeURIComponent(m[1]!), blob, s.headers["x-proba-duration-s"] ?? null, s.query.get("proof"))
            : parts
              ? await handleParts(s.method, parts[1]!, parts[2] ?? null, parts[3] ?? null, s.query, blob)
              : await handle({ method: s.method, path: s.path, query: new URLSearchParams(), body: undefined, headers: s.headers });
          if (s.aborted) return;
          s.status = res.status;
          s.text = res.text ?? JSON.stringify(res.json ?? {});
          s.ready = 4;
          this.dispatchEvent(new ProgressEvent("readystatechange"));
          this.dispatchEvent(new ProgressEvent("load"));
          this.dispatchEvent(new ProgressEvent("loadend"));
        })();
      };
      setTimeout(tick, 120);
    }
  }
  const proto = MockXhr.prototype;
  const realDesc = (k: string) => Object.getOwnPropertyDescriptor(Real.prototype, k)!;
  for (const [k, pick] of [
    ["status", (s: MockState) => s.status],
    ["responseText", (s: MockState) => s.text],
    ["readyState", (s: MockState) => s.ready],
    ["response", (s: MockState) => s.text],
  ] as const) {
    const desc = realDesc(k);
    Object.defineProperty(proto, k, {
      configurable: true,
      get(this: XMLHttpRequest) {
        const s = state.get(this);
        return s ? pick(s) : desc.get!.call(this);
      },
    });
  }
  window.XMLHttpRequest = MockXhr as unknown as typeof XMLHttpRequest;
}

function patchEventSource() {
  class MockEventSource extends EventTarget {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSED = 2;
    readonly CONNECTING = 0;
    readonly OPEN = 1;
    readonly CLOSED = 2;
    readyState = 0;
    readonly url: string;
    readonly withCredentials: boolean;
    onopen: ((e: Event) => void) | null = null;
    onerror: ((e: Event) => void) | null = null;
    onmessage: ((e: MessageEvent) => void) | null = null;
    private unsub: (() => void) | null = null;
    private timer: ReturnType<typeof setTimeout> | null = null;

    constructor(url: string | URL, init?: EventSourceInit) {
      super();
      this.url = String(url);
      this.withCredentials = Boolean(init?.withCredentials);
      this.timer = setTimeout(() => this.connect(), 250);
    }
    private connect() {
      if (this.readyState === 2) return;
      if (settings.sseDown || !getDb().sessionId) {
        this.readyState = 0;
        const e = new Event("error");
        this.dispatchEvent(e);
        this.onerror?.(e);
        this.timer = setTimeout(() => this.connect(), 3000);
        return;
      }
      this.readyState = 1;
      const open = new Event("open");
      this.dispatchEvent(open);
      this.onopen?.(open);
      this.unsub = subscribe((ev) => {
        if (this.readyState !== 1) return;
        this.dispatchEvent(new MessageEvent(ev.type, { data: JSON.stringify(ev) }));
      });
    }
    close() {
      this.readyState = 2;
      this.unsub?.();
      if (this.timer) clearTimeout(this.timer);
    }
  }
  window.EventSource = MockEventSource as unknown as typeof EventSource;
}
