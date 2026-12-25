/**
 * Local-stack shortcuts for the real journeys: a campaign created over the API and funded from Proba's own builder
 * node, so a journey about testers does not spend three minutes on a builder's wallet. Local testnet nodes only.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";

/** A second local stack beside the first one, for example one with mainnet's rules, runs on ports 50 higher. */
const OFFSET = Number(process.env.PROBA_PORT_OFFSET ?? "0");
const API = process.env.PROBA_API_URL ?? `http://127.0.0.1:${42001 + OFFSET}`;
const ORIGIN = process.env.PROBA_WEB_URL ?? `http://localhost:${42000 + OFFSET}`;
/** RPC ports of the local nodes (apps/server/src/config/ports.ts). */
export const NODES = { hub: 42020 + OFFSET, merchant: 42022 + OFFSET, builder: 42024 + OFFSET, partner: 42026 + OFFSET } as const;
export type NodeName = keyof typeof NODES;

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function rpc<T = Record<string, never>>(node: NodeName, method: string, params?: unknown): Promise<T> {
  const res = await fetch(`http://127.0.0.1:${NODES[node]}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: params === undefined ? [] : [params] }),
  });
  const body = (await res.json()) as { result?: T; error?: { message: string } };
  if (body.error) throw new Error(`${node} ${method}: ${body.error.message}`);
  return body.result as T;
}

/** The local database, for what a journey cannot wait for: hours passing. */
export function moveTime(statement: string): string {
  return execFileSync("psql", [process.env.DATABASE_URL ?? "postgres://proba@127.0.0.1:42010/proba", "-v", "ON_ERROR_STOP=1", "-Atc", statement], { encoding: "utf8" }).trim();
}

/** Let hours pass for one campaign: everything that has happened in it, and every deadline, moves that far into the past. */
export function passHours(campaignId: string, hours: number): void {
  const move = (...columns: string[]) => columns.map((c) => `${c} = ${c} - interval '${hours} hours'`).join(", ");
  const mine = `(SELECT id FROM enrollment WHERE campaign_id = '${campaignId}')`;
  moveTime(
    [
      "BEGIN",
      `UPDATE campaign SET ${move("published_at", "closes_at", "paused_at")} WHERE id = '${campaignId}'`,
      `UPDATE campaign_pause SET ${move("started_at", "ended_at")} WHERE campaign_id = '${campaignId}'`,
      `UPDATE enrollment SET ${move("created_at", "active_since", "released_at", "email_at", "added_at")} WHERE campaign_id = '${campaignId}'`,
      `UPDATE claim SET ${move("created_at", "started_at", "expires_at")} WHERE enrollment_id IN ${mine}`,
      `UPDATE submission SET ${move("created_at", "decided_at", "review_due_at", "appeal_until")} WHERE campaign_id = '${campaignId}'`,
      `UPDATE appeal SET ${move("created_at", "due_at", "resolved_at")} WHERE submission_id IN (SELECT id FROM submission WHERE campaign_id = '${campaignId}')`,
      `UPDATE app_problem SET ${move("created_at", "resolved_at")} WHERE campaign_id = '${campaignId}'`,
      `UPDATE tranche SET ${move("created_at", "received_at", "settle_deadline_at", "tlc_expiry_at", "settle_requested_at", "settled_at")} WHERE campaign_id = '${campaignId}'`,
      "COMMIT",
    ].join("; "),
  );
}

export class LabUser {
  private constructor(readonly cookie: string) {}

  static async login(role: "builder" | "tester" | "operator", name?: string): Promise<LabUser> {
    const res = await fetch(`${API}/api/lab/session`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN }, body: JSON.stringify({ role, name }) });
    if (!res.ok) throw new Error(`lab session: ${res.status} (start the API with PROBA_LAB=1)`);
    return new LabUser(res.headers.get("set-cookie")!.split(";")[0]!);
  }

  /** The same account in a browser that others have used: Proba knows a browser by a cookie. */
  inBrowser(cookie: string): LabUser {
    return new LabUser(`${this.cookie}; ${cookie}`);
  }

  async raw(method: string, path: string, body?: unknown): Promise<{ status: number; body: unknown }> {
    const res = await fetch(API + path, {
      method,
      headers: { cookie: this.cookie, origin: ORIGIN, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  }

  async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const r = await this.raw(method, path, body);
    if (r.status >= 300) throw new Error(`${method} ${path}: ${r.status} ${JSON.stringify(r.body)}`);
    return r.body as T;
  }
}

interface Tranche {
  id: string;
  status: string;
  sendParams: unknown;
}
export interface LabCampaign {
  builder: LabUser;
  id: string;
  slug: string;
  steps: Array<{ id: string; kind: string; title: string; payoutShannons: string }>;
}

/** Pay a campaign's hold invoices from the local builder node and wait until every one is held. */
export async function fundHolds(builder: LabUser, campaignId: string): Promise<void> {
  const check = async () => (await builder.call<{ tranches: Tranche[] }>("POST", `/api/campaigns/${campaignId}/tranches/check`, {})).tranches;
  const asked = (await check()).filter((t) => t.status === "requested");
  for (const t of asked) await rpc("builder", "send_payment", t.sendParams);
  for (let i = 0; ; i++) {
    const tranches = (await check()).filter((t) => asked.some((a) => a.id === t.id));
    if (tranches.every((t) => t.status === "received")) return;
    if (i > 60) throw new Error(`tranches not locked: ${tranches.map((t) => t.status).join(", ")}`);
    await sleep(1000);
  }
}

/** Create, fund from the local builder node and publish. */
export async function labCampaign(body: Record<string, unknown>, beforePublish?: (c: { builder: LabUser; id: string }) => Promise<void>): Promise<LabCampaign> {
  const builder = await LabUser.login("builder");
  const c = await builder.call<{ id: string }>("POST", "/api/campaigns", { template: "validation_pack", title: "Journey: lab campaign", appUrl: `${ORIGIN}/sample-shop.html`, testers: 1, demoClock: true, ...body });
  await builder.call("POST", `/api/campaigns/${c.id}/tranches`, {});
  await fundHolds(builder, c.id);
  await beforePublish?.({ builder, id: c.id });
  const live = await builder.call<{ slug: string; steps: LabCampaign["steps"] }>("POST", `/api/campaigns/${c.id}/publish`, { policyAttested: true });
  console.log(`  lab campaign live: /c/${live.slug}`);
  return { builder, id: c.id, slug: live.slug, steps: live.steps };
}

export const nodePubkey = async (node: NodeName) => (await rpc<{ pubkey: string }>(node, "node_info")).pubkey.replace(/^0x/, "");

/** An invoice issued by one of our nodes, standing in for an app that sells through its own Fiber node. */
export async function appInvoice(node: NodeName, ckb: number, description = "Partner app: one play"): Promise<string> {
  const r = await rpc<{ invoice_address: string }>(node, "new_invoice", {
    amount: `0x${BigInt(Math.round(ckb * 1e8)).toString(16)}`,
    currency: "Fibt",
    description,
    payment_preimage: `0x${randomBytes(32).toString("hex")}`,
    expiry: "0xe10",
    allow_trampoline_routing: true,
  });
  return r.invoice_address;
}

/** Pay an invoice from another node (a wallet that is not Proba's) and return its preimage. */
export async function payFrom(node: NodeName, invoice: string): Promise<string> {
  const sent = await rpc<{ payment_hash: string }>(node, "send_payment", { invoice, trampoline_hops: [await nodePubkey("hub")], max_fee_amount: "0x5f5e100" });
  for (let i = 0; i < 120; i++) {
    const p = await rpc<{ status: string; payment_preimage?: string; failed_error?: string }>(node, "get_payment", { payment_hash: sent.payment_hash });
    if (p.status === "Success") return p.payment_preimage!;
    if (p.status === "Failed") throw new Error(`payment failed: ${p.failed_error}`);
    await sleep(500);
  }
  throw new Error("payment did not finish");
}
