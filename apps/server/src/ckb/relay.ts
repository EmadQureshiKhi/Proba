/**
 * One local address in front of the public CKB nodes. An fnn node is started with a single `ckb.rpc_url` and keeps it, so
 * while that public node fails, no channel can open. This relay is that address: it stays with one public node, changes
 * to the next as soon as one does not answer, and leaves out a node that has fallen behind the chain.
 *
 * What the CKB node says is passed on word for word, also when it says no. Only silence, a refusal to serve or something
 * that is not an answer makes the relay ask the next one.
 */

import { PORTS } from "../config/ports.js";

export const relayUrl = (): string => `http://127.0.0.1:${PORTS.ckbRelay}/`;

/** fnn gives up after 10 seconds, so two tries have to fit in that. */
const TRY_MS = 4_500;
const LOOK_MS = 4_000;
/** A node this many blocks behind the best one tells old news. */
export const MAX_BEHIND = 20;
/** How long a node that failed is asked last; twice as long each time in a row. */
const REST_MS = 30_000;
const MAX_REST_MS = 5 * 60_000;
/** PoolRejectedDuplicatedTransaction: it is in the pool already, which is what the sender wanted. */
const DUPLICATE = -1107;

export interface RelayAnswer {
  status: number;
  body: string;
}

interface Upstream {
  url: string;
  tip: number | null;
  behind: boolean;
  failures: number;
  restUntil: number;
  lastError: string | null;
}

export interface RelayStatus {
  /** The node asked first, or null while none has answered yet. */
  using: string | null;
  /** At least one node answered the last time it was asked. */
  ok: boolean;
  nodes: Array<{ url: string; tip: number | null; behind: boolean; resting: boolean; lastError: string | null }>;
}

type Rpc = { method?: unknown; id?: unknown };
type Reply = { result?: unknown; error?: { code?: number; message?: string } | null };

/** Nothing was handed over: the connection was never made, or the node said it takes no more requests. */
class Refused extends Error {}

export class CkbRelay {
  private readonly nodes: Upstream[];
  private current = 0;

  constructor(
    urls: string[],
    private readonly log: (msg: string) => void = () => undefined,
    private readonly now: () => number = Date.now,
    private readonly tryMs = TRY_MS,
  ) {
    if (!urls.length) throw new Error("the relay needs at least one CKB node");
    this.nodes = [...new Set(urls)].map((url) => ({ url, tip: null, behind: false, failures: 0, restUntil: 0, lastError: null }));
  }

  /** The nodes in the order to ask them: the one in use, then the rest, with failing and outdated ones last. */
  private order(): Upstream[] {
    const at = this.now();
    const bad = (n: Upstream) => (n.behind ? 2 : 0) + (n.restUntil > at ? 1 : 0);
    const from = this.nodes.map((_, i) => this.nodes[(this.current + i) % this.nodes.length]!);
    return from.map((n, i) => ({ n, i })).sort((a, b) => bad(a.n) - bad(b.n) || a.i - b.i).map(({ n }) => n);
  }

  private async post(url: string, body: string, ms: number): Promise<string> {
    let res: Response;
    try {
      res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(ms) });
    } catch (err) {
      const code = ((err as Error).cause as { code?: string } | undefined)?.code ?? "";
      if (["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT"].includes(code)) throw new Refused(code);
      throw new Error((err as Error).name === "TimeoutError" ? `no answer in ${ms} ms` : code || (err as Error).message, { cause: err });
    }
    if (res.status === 429) throw new Refused("429, too many requests");
    const text = await res.text().catch((err: unknown) => {
      throw new Error("the answer broke off", { cause: err });
    });
    if (!res.ok) throw new Error(`answered ${res.status}`);
    if (!isReply(text)) throw new Error("answered something that is no JSON-RPC");
    return text;
  }

  private failed(n: Upstream, err: unknown): void {
    n.failures++;
    n.lastError = (err as Error).message;
    n.restUntil = this.now() + Math.min(MAX_REST_MS, REST_MS * 2 ** (n.failures - 1));
  }

  private answered(n: Upstream): void {
    n.failures = 0;
    n.restUntil = 0;
    n.lastError = null;
  }

  private use(n: Upstream, why: string): void {
    const i = this.nodes.indexOf(n);
    if (i === this.current) return;
    this.log(`changed from ${this.nodes[this.current]!.url} to ${n.url}: ${why}`);
    this.current = i;
  }

  /** Pass one request on and bring back the answer; 502 when no node gave one. */
  async handle(body: string): Promise<RelayAnswer> {
    const call = parse(body);
    if (!call) return { status: 400, body: "not a JSON-RPC request" };
    const sends = (Array.isArray(call) ? call : [call]).some((c) => c.method === "send_transaction");
    /** A node may have taken the transaction before it went silent. */
    let maybeSent = false;
    let why = "";
    for (const n of this.order()) {
      let text: string;
      try {
        text = await this.post(n.url, body, this.tryMs);
      } catch (err) {
        this.failed(n, err);
        why = `${n.url} ${(err as Error).message}`;
        this.log(why);
        maybeSent ||= sends && !(err instanceof Refused);
        continue;
      }
      this.answered(n);
      this.use(n, why || this.trouble());
      // Sending the same signed transaction again is harmless, but a no to it proves nothing once the first node may have
      // taken it: its inputs can be spent by that very transaction. fnn hears "no answer" then, and looks for it itself.
      if (maybeSent && !accepted(text)) break;
      return { status: 200, body: text };
    }
    return { status: 502, body: `no CKB node answered: ${why}` };
  }

  /** Ask every node for its height, so that one that is stuck is found before anybody relies on it. */
  async look(): Promise<void> {
    await Promise.all(
      this.nodes.map(async (n) => {
        try {
          const { result } = JSON.parse(await this.post(n.url, '{"jsonrpc":"2.0","id":1,"method":"get_tip_block_number","params":[]}', LOOK_MS)) as { result?: string };
          if (typeof result !== "string") throw new Error("gave no height");
          n.tip = Number(result);
          this.answered(n);
        } catch (err) {
          this.failed(n, err);
          n.tip = null;
        }
      }),
    );
    const best = Math.max(...this.nodes.map((n) => n.tip ?? 0));
    for (const n of this.nodes) n.behind = n.tip !== null && best - n.tip > MAX_BEHIND;
    this.use(this.order()[0]!, this.trouble());
  }

  /** What is wrong with the node in use. */
  private trouble(): string {
    const n = this.nodes[this.current]!;
    return n.lastError ?? (n.behind ? "it is behind the chain" : "it did not answer");
  }

  status(): RelayStatus {
    const at = this.now();
    const nodes = this.nodes.map((n) => ({ url: n.url, tip: n.tip, behind: n.behind, resting: n.restUntil > at, lastError: n.lastError }));
    const ok = nodes.some((n) => n.tip !== null && !n.resting);
    return { using: ok ? this.nodes[this.current]!.url : null, ok, nodes };
  }
}

function parse(body: string): Rpc | Rpc[] | null {
  try {
    const v = JSON.parse(body) as unknown;
    return v !== null && typeof v === "object" ? (v as Rpc | Rpc[]) : null;
  } catch {
    return null;
  }
}

function replies(text: string): Reply[] | null {
  try {
    const v = JSON.parse(text) as unknown;
    const all = Array.isArray(v) ? v : [v];
    return all.length && all.every((r) => r !== null && typeof r === "object" && ("result" in r || "error" in r)) ? (all as Reply[]) : null;
  } catch {
    return null;
  }
}

const isReply = (text: string): boolean => replies(text) !== null;
const accepted = (text: string): boolean => replies(text)!.every((r) => !r.error || r.error.code === DUPLICATE);
