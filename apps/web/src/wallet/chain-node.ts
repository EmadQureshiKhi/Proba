/**
 * Which public CKB node the wallet talks to. Its Fiber node is started with one address and keeps it, and a public node
 * that turns down every other request makes that start fail, or a balance look like nothing. So the wallet asks first,
 * and changes to another one when the one it has stops answering.
 */

export interface ChainNodes {
  /** The one in use. */
  ckbRpcUrl: string;
  /** Those to choose from, the preferred one first. */
  ckbRpcUrls?: string[];
}

/** A good node answers all of these at once; one that is overloaded drops some. */
const QUESTIONS = 3;
const QUICK_MS = 4000;
const ANSWER_MS = 10_000;

/** No public CKB node lets the wallet's node start. */
export class ChainAwayError extends Error {
  constructor() {
    super("The public CKB network nodes are not answering right now. Nothing is lost: press Retry in a minute.");
    this.name = "ChainAwayError";
  }
}

async function ask<T>(url: string, method: string, params: unknown[], timeoutMs: number): Promise<T> {
  const r = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) throw new Error(`the CKB node answered ${r.status}`);
  const { result, error } = (await r.json()) as { result?: T; error?: { message?: string } };
  if (result === undefined || result === null) throw new Error(error?.message ?? "the CKB node gave no answer");
  return result;
}

async function answers(url: string): Promise<number> {
  const asked = await Promise.allSettled(Array.from({ length: QUESTIONS }, () => ask(url, "get_tip_block_number", [], QUICK_MS)));
  return asked.filter((a) => a.status === "fulfilled").length;
}

/** The first node that answers everything; when none does, the one that answers most. */
export async function pickChainNode(urls: string[]): Promise<string> {
  if (urls.length < 2) return urls[0]!;
  const looks = urls.map(async (url) => ({ url, answers: await answers(url) }));
  for (const look of looks) {
    const { url, answers } = await look;
    if (answers === QUESTIONS) return url;
  }
  return (await Promise.all(looks)).reduce((best, l) => (l.answers > best.answers ? l : best)).url;
}

/** Ask the node in use, then the others; the one that answers is in use from then on. */
export async function askChain<T>(nodes: ChainNodes, method: string, params: unknown[]): Promise<T> {
  let failed: unknown;
  for (const url of new Set([nodes.ckbRpcUrl, ...(nodes.ckbRpcUrls ?? [])])) {
    try {
      const result = await ask<T>(url, method, params, ANSWER_MS);
      nodes.ckbRpcUrl = url;
      return result;
    } catch (err) {
      failed = err;
    }
  }
  throw failed;
}
