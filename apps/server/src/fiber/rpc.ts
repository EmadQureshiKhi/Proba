/**
 * JSON-RPC transport to the hub fnn, kept on 127.0.0.1.
 *
 * Errors are split by what they tell the caller:
 * - RpcRemoteError: the node answered with a JSON-RPC error; the call definitely did not succeed as asked.
 * - RpcTransportError: timeout, HTTP 429 or 5xx, or a network failure; for a mutating call the outcome is unknown.
 *
 * A global limiter keeps the hub well under fnn's 100-request concurrency cap (issue 1742):
 * at most 8 requests in flight and 50 per second. Read-only methods retry transport errors with jittered backoff;
 * mutating methods never retry here, because a retry must first ask the node what happened.
 */

export class RpcRemoteError extends Error {
  constructor(
    readonly method: string,
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(`${method}: ${message}`);
    this.name = "RpcRemoteError";
  }
}

export class RpcTransportError extends Error {
  constructor(
    readonly method: string,
    readonly kind: "timeout" | "rate_limited" | "http" | "network",
    message: string,
    readonly status?: number,
  ) {
    super(`${method}: ${message}`);
    this.name = "RpcTransportError";
  }
}

const READ_ONLY = new Set([
  "node_info", "get_invoice", "parse_invoice", "get_payment", "list_payments",
  "list_channels", "list_peers", "graph_nodes", "graph_channels",
]);

export interface RpcStats {
  calls: number;
  rateLimited: number;
  transportErrors: number;
  remoteErrors: number;
}

class Limiter {
  private inFlight = 0;
  private readonly queue: Array<() => void> = [];
  private readonly stamps: number[] = [];
  constructor(private readonly maxConcurrent: number, private readonly perSecond: number) {}

  async acquire(): Promise<void> {
    if (this.inFlight >= this.maxConcurrent) {
      await new Promise<void>((resolve) => this.queue.push(resolve));
    } else {
      this.inFlight++;
    }
    for (;;) {
      const now = Date.now();
      while (this.stamps.length && now - this.stamps[0]! >= 1000) this.stamps.shift();
      if (this.stamps.length < this.perSecond) break;
      await sleep(1000 - (now - this.stamps[0]!) + 1);
    }
    this.stamps.push(Date.now());
  }

  release(): void {
    const next = this.queue.shift();
    if (next) next();
    else this.inFlight--;
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export class FiberRpc {
  readonly stats: RpcStats = { calls: 0, rateLimited: 0, transportErrors: 0, remoteErrors: 0 };
  private id = 0;
  private readonly limiter: Limiter;

  constructor(
    private readonly url: string,
    private readonly opts: { timeoutMs?: number; maxConcurrent?: number; perSecond?: number; biscuitToken?: string } = {},
  ) {
    this.limiter = new Limiter(opts.maxConcurrent ?? 8, opts.perSecond ?? 50);
  }

  async call<T>(method: string, params: unknown[] = []): Promise<T> {
    const retries = READ_ONLY.has(method) ? 4 : 0;
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.once<T>(method, params);
      } catch (err) {
        if (err instanceof RpcTransportError && attempt < retries) {
          await sleep(Math.min(4000, 200 * 2 ** attempt) * (0.5 + Math.random()));
          continue;
        }
        throw err;
      }
    }
  }

  private async once<T>(method: string, params: unknown[]): Promise<T> {
    await this.limiter.acquire();
    this.stats.calls++;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.opts.timeoutMs ?? 30_000);
    try {
      let res: Response;
      try {
        res = await fetch(this.url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(this.opts.biscuitToken ? { authorization: `Bearer ${this.opts.biscuitToken}` } : {}),
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: ++this.id, method, params }),
          signal: controller.signal,
        });
      } catch (err) {
        this.stats.transportErrors++;
        const aborted = (err as Error).name === "AbortError";
        throw new RpcTransportError(method, aborted ? "timeout" : "network", aborted ? "request timed out" : (err as Error).message);
      }
      if (res.status === 429) {
        this.stats.rateLimited++;
        throw new RpcTransportError(method, "rate_limited", "HTTP 429 from fnn", 429);
      }
      if (!res.ok) {
        this.stats.transportErrors++;
        throw new RpcTransportError(method, "http", `HTTP ${res.status}`, res.status);
      }
      const body = (await res.json()) as { result?: T; error?: { code: number; message: string; data?: unknown } };
      if (body.error) {
        this.stats.remoteErrors++;
        throw new RpcRemoteError(method, body.error.code, body.error.message, body.error.data);
      }
      return body.result as T;
    } finally {
      clearTimeout(timer);
      this.limiter.release();
    }
  }
}
