/**
 * Looks at Proba the way a visitor does, from the public addresses: does the page open with what browsers need to run a
 * wallet, does the API answer through it, does the hub take a browser's connection, do the certificates last. It runs in
 * its own process (`cli/check-site.ts`, every 15 minutes), so it also notices when the API is the thing that is down.
 */
import { connect } from "node:tls";
import type { Network, SiteCheckDto } from "@proba/shared";
import type { Db } from "../db/index.js";
import { setAlert } from "./alerts.js";

export interface SiteTargets {
  network: Network;
  /** Where the app is served from, the main address first. */
  origins: string[];
  /** Pages without an API of their own, such as the sample-data demo. */
  pages: string[];
  /** Where browsers reach the hub, as a multiaddr such as /dns4/hub.example/tcp/443/wss. */
  hubWs: string;
  /** Campaigns that must stay open for whoever has the link. */
  campaigns: string[];
}

type Check = SiteCheckDto["checks"][number];
const FLAG = "site_check";
const MIN_CERT_DAYS = 10;
const WAIT_MS = 15_000;
const DAY = 86_400_000;

const hostOf = (origin: string) => new URL(origin).host;

async function get(url: string): Promise<Response> {
  const res = await fetch(url, { signal: AbortSignal.timeout(WAIT_MS), headers: { "user-agent": "proba-site-check" } }).catch((err: unknown) => {
    const e = err as Error & { cause?: { code?: string } };
    throw new Error(e.name === "TimeoutError" ? `no answer in ${WAIT_MS / 1000} s` : (e.cause?.code ?? e.message), { cause: err });
  });
  if (!res.ok) throw new Error(`answered ${res.status}`);
  return res;
}

async function page(origin: string, isolated: boolean): Promise<string> {
  const res = await get(`${origin}/`);
  const html = await res.text();
  const script = /<script[^>]+type="module"[^>]+src="([^"]+)"/.exec(html)?.[1];
  if (!html.includes('id="root"') || !script) throw new Error("the page is not Proba's");
  // Without these two a browser gives the wallet's Fiber node no shared memory, and no wallet starts.
  if (isolated && (res.headers.get("cross-origin-opener-policy") !== "same-origin" || !res.headers.get("cross-origin-embedder-policy"))) throw new Error("the isolation headers are missing, so no wallet can start");
  const js = await get(new URL(script, `${origin}/`).href);
  if (!/javascript/.test(js.headers.get("content-type") ?? "")) throw new Error("the page's script does not load");
  await js.arrayBuffer();
  return "opens";
}

async function api(origin: string, network: Network): Promise<string> {
  const hub = (await (await get(`${origin}/api/hub`)).json()) as { network?: string; pubkey?: string };
  if (hub.network !== network || !hub.pubkey) throw new Error(`the API answers for ${hub.network ?? "no network"}`);
  const list = (await (await get(`${origin}/api/market`)).json()) as { open?: number };
  if (typeof list.open !== "number") throw new Error("the list of campaigns does not load");
  return `answers, ${list.open} on the list`;
}

/** The address a browser's Fiber node dials. */
export function wsUrl(multiaddr: string): string {
  const m = /^\/(?:dns4|dns6|dns|ip4)\/([^/]+)\/tcp\/(\d+)\/(ws|wss)(?:\/|$)/.exec(multiaddr);
  if (!m) throw new Error(`not a WebSocket address: ${multiaddr}`);
  return `${m[3]}://${m[1]}:${m[2]}/`;
}

async function hubDoor(multiaddr: string): Promise<string> {
  const ws = new WebSocket(wsUrl(multiaddr));
  try {
    await new Promise<void>((resolve, reject) => {
      const late = setTimeout(() => reject(new Error(`no answer in ${WAIT_MS / 1000} s`)), WAIT_MS);
      ws.onopen = () => (clearTimeout(late), resolve());
      ws.onerror = () => (clearTimeout(late), reject(new Error("takes no connection, so no wallet can connect")));
    });
  } finally {
    ws.close();
  }
  return "takes connections";
}

async function certificate(host: string): Promise<string> {
  const [name = host, port] = host.split(":");
  const until = await new Promise<number>((resolve, reject) => {
    const s = connect({ host: name, port: Number(port ?? 443), servername: name, timeout: WAIT_MS }, () => {
      resolve(Date.parse(s.getPeerCertificate().valid_to));
      s.end();
    });
    s.once("timeout", () => s.destroy(new Error("no answer")));
    s.once("error", reject);
  });
  const days = Math.floor((until - Date.now()) / DAY);
  if (days < MIN_CERT_DAYS) throw new Error(`the certificate ends in ${days} days`);
  return `certificate good for ${days} days`;
}

async function campaign(origin: string, slug: string): Promise<string> {
  const c = (await (await get(`${origin}/api/c/${slug}`)).json()) as { status?: string; slotsLeft?: number; testerCap?: number; pause?: unknown };
  if (c.status !== "live") throw new Error(`is ${c.status ?? "gone"}`);
  if (c.pause) throw new Error("is paused");
  if (!c.slotsLeft) throw new Error("has no place left");
  return `open, ${c.slotsLeft} of ${c.testerCap} places free`;
}

export function checksFor(t: SiteTargets): Array<{ name: string; run: () => Promise<string> }> {
  const main = t.origins[0]!;
  const secure = [...t.origins, ...t.pages].filter((o) => o.startsWith("https://")).map(hostOf);
  const ws = new URL(wsUrl(t.hubWs));
  if (ws.protocol === "wss:") secure.push(ws.host);
  return [
    ...t.origins.map((o) => ({ name: hostOf(o), run: () => page(o, true) })),
    ...t.pages.map((o) => ({ name: hostOf(o), run: () => page(o, false) })),
    ...t.origins.map((o) => ({ name: `${hostOf(o)} API`, run: () => api(o, t.network) })),
    { name: "Hub connection", run: () => hubDoor(t.hubWs) },
    ...t.campaigns.map((slug) => ({ name: `/c/${slug}`, run: () => campaign(main, slug) })),
    ...[...new Set(secure)].map((host) => ({ name: `${host} certificate`, run: () => certificate(host) })),
  ];
}

/** Every check once, and those that failed again after a pause: one lost request is no news. */
export async function checkSite(t: SiteTargets, opts: { tries?: number; pauseMs?: number } = {}): Promise<Check[]> {
  const { tries = 3, pauseMs = 20_000 } = opts;
  const checks = checksFor(t);
  const results: Check[] = checks.map(({ name }) => ({ name, ok: false, detail: "" }));
  for (let i = 0; i < tries; i++) {
    const open = checks.map((c, at) => ({ c, at })).filter(({ at }) => !results[at]!.ok);
    if (!open.length) break;
    if (i > 0) await new Promise((r) => setTimeout(r, pauseMs));
    await Promise.all(
      open.map(async ({ c, at }) => {
        results[at] = await c.run().then(
          (detail) => ({ name: c.name, ok: true, detail }),
          (err: unknown) => ({ name: c.name, ok: false, detail: (err as Error).message }),
        );
      }),
    );
  }
  return results;
}

/** Keep the result for the operators' page, and open or close the alert. */
export async function recordSiteCheck(db: Db, checks: Check[], now: Date): Promise<void> {
  const value = JSON.stringify({ at: now.toISOString(), checks } satisfies SiteCheckDto);
  await db.insertInto("system_flag").values({ key: FLAG, value }).onConflict((oc) => oc.column("key").doUpdateSet({ value })).execute();
  const bad = checks.filter((c) => !c.ok);
  await setAlert(db, "site", bad.length ? bad.map((c) => `${c.name}: ${c.detail}`).join(". ") + "." : null, { checks: bad });
}

export async function lastSiteCheck(db: Db): Promise<SiteCheckDto | null> {
  const f = await db.selectFrom("system_flag").select("value").where("key", "=", FLAG).executeTakeFirst();
  return (f?.value as SiteCheckDto | undefined) ?? null;
}
