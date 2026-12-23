import { afterEach, describe, expect, it, vi } from "vitest";
import { askChain, pickChainNode } from "./chain-node";

const A = "https://a.example/";
const B = "https://b.example/";

/** What each node does with the requests it gets, one after the other: an answer, a refusal, or nothing at all. */
function chain(plan: Record<string, (n: number) => unknown>) {
  const asked: Record<string, number> = {};
  vi.stubGlobal("fetch", (url: string, init: { signal: AbortSignal }) => {
    const n = (asked[url] = (asked[url] ?? 0) + 1);
    const answer = plan[url]!(n);
    if (answer === "silent") return new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new Error("timeout"))));
    if (answer === 502) return Promise.resolve(new Response("bad gateway", { status: 502 }));
    return Promise.resolve(new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, ...(answer as object) })));
  });
  return asked;
}
const good = () => ({ result: "0x1" });

afterEach(() => vi.unstubAllGlobals());

describe("choosing a public CKB node", () => {
  it("takes the preferred one when it answers everything, and does not wait for the other", async () => {
    chain({ [A]: good, [B]: () => "silent" });
    expect(await pickChainNode([A, B])).toBe(A);
  });

  it("takes the next one when the preferred one drops some requests or refuses them", async () => {
    chain({ [A]: (n) => (n === 2 ? 502 : good()), [B]: good });
    expect(await pickChainNode([A, B])).toBe(B);
    chain({ [A]: (n) => (n === 1 ? { error: { message: "busy" } } : good()), [B]: good });
    expect(await pickChainNode([A, B])).toBe(B);
  });

  it("takes the one that answers most when none is well, and the preferred one when all are silent", async () => {
    chain({ [A]: () => 502, [B]: (n) => (n === 1 ? 502 : good()) });
    expect(await pickChainNode([A, B])).toBe(B);
    chain({ [A]: () => 502, [B]: () => 502 });
    expect(await pickChainNode([A, B])).toBe(A);
  });

  it("asks nobody when there is nothing to choose", async () => {
    const asked = chain({ [A]: good });
    expect(await pickChainNode([A])).toBe(A);
    expect(asked).toEqual({});
  });
});

describe("asking the chain", () => {
  it("changes to the node that answers and stays there", async () => {
    const asked = chain({ [A]: () => 502, [B]: () => ({ result: { capacity: "0x5" } }) });
    const nodes = { ckbRpcUrl: A, ckbRpcUrls: [A, B] };
    expect(await askChain(nodes, "get_cells_capacity", [])).toEqual({ capacity: "0x5" });
    expect(nodes.ckbRpcUrl).toBe(B);
    await askChain(nodes, "get_cells_capacity", []);
    expect(asked).toEqual({ [A]: 1, [B]: 2 });
  });

  it("says so when nobody answers, instead of taking it for nothing", async () => {
    chain({ [A]: () => 502, [B]: () => ({ error: { message: "indexer is behind" } }) });
    await expect(askChain({ ckbRpcUrl: A, ckbRpcUrls: [A, B] }, "get_cells_capacity", [])).rejects.toThrow("indexer is behind");
  });
});
