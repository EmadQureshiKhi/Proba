/**
 * What a channel's closing transaction settles on, with three real ones from CKB testnet: a payment that never arrived
 * because the wallet froze while it was being signed in, one that had arrived just before the close, and a builder's
 * channel with budget holds in it. Only the first may ever be sent again.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ccc } from "@ckb-ccc/core";
import { closeTerms, neverArrived, termsIn, type SettlementClient } from "../src/ckb/settlement.js";
import type { HubChannel } from "../src/fiber/hub.js";

interface Real {
  lockArgs: string;
  witness: string;
  localBalance: string;
  pendingTlcs: Array<{ amount: string; paymentHash: string; status: unknown }>;
}
const real = JSON.parse(readFileSync(path.resolve(import.meta.dirname, "data/closed-channel-settlements.json"), "utf8")) as Record<"neverArrived" | "paid" | "holds", Real>;
const buf = (hex: string) => Buffer.from(hex.slice(2), "hex");
const terms = (r: Real) => termsIn(buf(r.witness), buf(r.lockArgs))!;
const channel = (r: Real): Pick<HubChannel, "pendingTlcs" | "localBalance"> => ({
  localBalance: BigInt(r.localBalance),
  pendingTlcs: r.pendingTlcs.map((t, i) => ({ id: BigInt(i), amount: BigInt(t.amount), paymentHash: t.paymentHash, expiry: new Date(), status: t.status })),
});

describe("the terms of a closing transaction", () => {
  it("are read from the first settlement's witness", () => {
    expect(terms(real.neverArrived)).toEqual({ payments: [], sides: [591_900_000_000n, 58_100_000_000n] });
    const holds = terms(real.holds);
    expect(holds.payments).toHaveLength(real.holds.pendingTlcs.length);
    for (const t of real.holds.pendingTlcs) expect(holds.payments.some((h) => t.paymentHash.slice(2).startsWith(h))).toBe(true);
  });

  it("count only when they are the ones the closing transaction promised", () => {
    const w = buf(real.neverArrived.witness);
    const args = buf(real.neverArrived.lockArgs);
    const changed = Buffer.from(w);
    changed[60]! ^= 1;
    expect(termsIn(changed, args)).toBeNull();
    expect(termsIn(w, buf(real.paid.lockArgs))).toBeNull();
    expect(termsIn(w.subarray(0, 40), args)).toBeNull();
    expect(termsIn(Buffer.alloc(0), args)).toBeNull();
    expect(termsIn(w, args.subarray(0, 40))).toBeNull();
  });
});

describe("a payment caught in a closed channel", () => {
  const hash = (r: Real) => r.pendingTlcs[0]!.paymentHash;

  it("never arrived when the hub kept its money and never had a receipt", () => {
    expect(neverArrived(channel(real.neverArrived), terms(real.neverArrived), hash(real.neverArrived))).toBe(true);
  });

  it("may have arrived when it is not listed but the hub had its receipt", () => {
    const r = real.paid;
    expect(terms(r).payments).toEqual([]);
    expect(neverArrived(channel(r), terms(r), hash(r))).toBe(false);
    // Even if the hub had lost the receipt: the money is in the payee's share.
    const forgotten = channel(r);
    for (const t of forgotten.pendingTlcs) t.status = { Outbound: "Committed" };
    expect(neverArrived(forgotten, terms(r), hash(r))).toBe(false);
  });

  it("can still be claimed when it is listed, and is nobody's business when the channel does not carry it", () => {
    const c = channel(real.holds);
    for (const t of c.pendingTlcs) t.status = { Outbound: "Committed" };
    for (const t of c.pendingTlcs) expect(neverArrived(c, terms(real.holds), t.paymentHash)).toBe(false);
    expect(neverArrived(channel(real.neverArrived), terms(real.neverArrived), `0x${"ab".repeat(32)}`)).toBe(false);
  });
});

describe("looking a closing transaction up", () => {
  const LOCK = { codeHash: `0x${"6c".repeat(32)}`, hashType: "type" } as const;
  const r = real.neverArrived;
  const close = ccc.Transaction.from({ outputs: [{ lock: { ...LOCK, args: r.lockArgs }, capacity: 650_000_000_000n }], outputsData: ["0x"] });
  const spend = (witness: string, from = close.hash()) => ccc.Transaction.from({ inputs: [{ previousOutput: { txHash: `0x${"01".repeat(32)}`, index: 0 } }, { previousOutput: { txHash: from, index: 0 } }], outputs: [], witnesses: ["0x", witness] });
  function chain(txs: Array<{ tx: ccc.Transaction; status?: string }>): SettlementClient {
    const known = new Map(txs.map((t) => [t.tx.hash() as string, { transaction: t.tx, status: t.status ?? "committed" }]));
    return {
      getTransaction: async (h: string) => known.get(h),
      async *findTransactions() {
        for (const [txHash] of known) yield { txHash, isInput: true, cells: [] };
      },
    } as unknown as SettlementClient;
  }

  it("finds its terms once somebody has taken a part of it", async () => {
    expect(await closeTerms(chain([{ tx: close }, { tx: spend(r.witness) }]), close.hash())).toEqual(terms(r));
  });

  it("knows nothing before that, or when the answer is not about this transaction", async () => {
    expect(await closeTerms(chain([]), close.hash())).toBeNull();
    expect(await closeTerms(chain([{ tx: close, status: "pending" }, { tx: spend(r.witness) }]), close.hash())).toBeNull();
    expect(await closeTerms(chain([{ tx: close }]), close.hash())).toBeNull();
    expect(await closeTerms(chain([{ tx: close }, { tx: spend(r.witness), status: "sent" }]), close.hash())).toBeNull();
    expect(await closeTerms(chain([{ tx: close }, { tx: spend(r.witness, `0x${"02".repeat(32)}`) }]), close.hash())).toBeNull();
    expect(await closeTerms(chain([{ tx: close }, { tx: spend(real.paid.witness) }]), close.hash())).toBeNull();
    const liar = { ...chain([{ tx: close }, { tx: spend(r.witness) }]), getTransaction: async () => ({ transaction: close, status: "committed" }) } as unknown as SettlementClient;
    expect(await closeTerms(liar, `0x${"03".repeat(32)}`)).toBeNull();
  });
});
