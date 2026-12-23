import { describe, expect, it, vi } from "vitest";
import { ccc } from "@ckb-ccc/core";
import { blake2bCkb } from "./channel-backup";
import { claimChannel, type ClaimClient } from "./channel-restore";
import { bytesToHex, hexToBytes as hex } from "./hex";
import { claimWith, claimWitness, isSettled, leftBy } from "./settlement";

/** Settlements of closed channels on CKB testnet: what each spend's witness says, and the lock args of the cell it left. */
const REAL = [
  // The hub took its 919 CKB; 281 CKB are left for the wallet with key hash eda526...
  { tx: "0x493abfa7", payments: 0, witness: "0x1000000010000000100000001000000001005dbd064ac9cd8a074423f514f3b75719192ef24e00b7aa65150000000000000000000000eda526d795df3d8352f426dfe41ecab501b3ee9e00f9e38a060000000000000000000000fe004e3591c575bf9a66c18c2d874115663eecb3cdbd5ca333302c3f7a161e55c08679759344cb20a5eeea1f02cb2b7d7319f95d779dd20c847368d5818f0dc0e2c100", args: "0xff15dfc8448bd94e280febeefef68c167beedd0101000000000100a00000000000000003e62bbbc06d50873865061c4ec759ebd2b7ca5d840101" },
  // The hub took its side while one payment was still open.
  { tx: "0xfb00d9c0df", payments: 1, witness: "0x10000000100000001000000010000000010102004fc7f9120000000000000000000000ff26bae925dfbea35ecdb5b5f6fb52f0a614d51de70ecd896b2cb7b26c4c670f4b19f1809cb273356241d5c1bb03798cc5afb4995736b61d6f4e3d86d14350d0f37109233ac92984f27d2b6b000000409bb982db69956f132233d500410eeba6ccb23bf900bf90ac9e0000000000000000000000a8cec964c98d7c3cdea8efa9699b3f69b1796c2100d3e4d4360000000000000000000000fe008f7e8b67f4e6ad490568d8d65942f71ca00b88e0d2a468c228fc3273d8df98496dcbb28549eef78b71a623cd319c182dc3ff600e037841033d241accf44a547b01", args: "0x19ad1abafc3468c74f148e0c6081fdfd0f1faad001000000000100a0000000000000000525a0aaaa1eaeca8487a76f0e9f2013b2cfee8e080101" },
  // The hub took its side while two were.
  { tx: "0x344197f48b", payments: 2, witness: "0x10000000100000001000000010000000010202004fc7f912000000000000000000000003724abb3a00bc5b3880333efaff27cb87ebcdcac6c566a0955058f1ba7c3097458593f1cf10bcdf7a0d7548183a01cc3f27c6a0bb1b17fc8762d6c9c207e3ed756b10523009e3671f7b2b6b0000004002004fc7f9120000000000000000000000df13aa1d539d52fde4a2cad87838b113e15bf80cd9ce77807e4ddb2c75161a5a5a43cc34e24ad54e3555c72571978c92e20216624f688bfda23d902a08d91d7be6cf5f0023b08f44267b2b6b00000040a5f243ef1e00f450dad8d0dc29fd232391641a100070c9b28b00000000000000000000009017912c7e7433519a276819bfc0da13fda80f8100d3e4d4360000000000000000000000fe0053b641c1a53a31ae73c72f3b7483fc032af341b59153c81446af95841a2a3ae904db51bda90ddd939d142241d71109d33b23e9c9925224decc680477a0a5cdd800", args: "0xab51d34cd8d706f7d57c149ef10fedcc6c9739f601000000000100a000000000000000044d24e3ee22c633bd80fb3fc20be74dbaeb43ec170101" },
  // The hub took back one of two payments, with a preimage slot in the unlock, and nobody has taken a side yet.
  { tx: "0x33e7502138", payments: 1, witness: "0x10000000100000001000000010000000010202004fc7f9120000000000000000000000fb26ead4667dc776c2116c5e685aa12b9193694919939123ec30b3a73e0a0f44ccf0ae647c6365b99d959737cefad82a043a2c6e94ebcfee064187d229dc41669d5ef48c8a912be0ec7d2b6b0000004002004fc7f9120000000000000000000000ff26bae925dfbea35ecdb5b5f6fb52f0a614d51de70ecd896b2cb7b26c4c670f4b19f1809cb273356241d5c1bb03798cc5afb4995736b61d6f4e3d86d14350d0f37109233ac92984f27d2b6b000000409bb982db69956f132233d500410eeba6ccb23bf900bf90ac9e0000000000000000000000a8cec964c98d7c3cdea8efa9699b3f69b1796c2100d3e4d436000000000000000000000000015b8e6fbf259e8274d837efab80765898df9fb2fe9ca696df5fabfaf720cb9969327f6d9d894a7c73aa44a28b31fd9a3dbfce76b2016b15ebaabae1b0cd88eee801e8635412a6f5cf9932a6dfebe4fb34acdcfcd1010be568dbef312ff51bc20952", args: "0x19ad1abafc3468c74f148e0c6081fdfd0f1faad001000000000100a0000000000000000599d588b4f6d0017b7a4140513c03fdcb9adf92410101" },
  // The last payment is gone, and the hub's side is still there.
  { tx: "0x49d53b4b5e", payments: 0, witness: "0x10000000100000001000000010000000010102004fc7f9120000000000000000000000baeaf812c03ce9b1f888461aac61adc0ddf7d6582553fcd9e1bbf4b9046179faa9f74a1eac7ac443ac43e593133ba69ebc952acb660614200c69f6d00a81d657b4d9c68abad7fcb631aa226b000000400e29a350da35bc0dc5d772276554854d7a51577a00e87648170000000000000000000000f30aac624450f5ac9898b100b355cbb9cc0992d200ff2e310500000000000000000000000001895c6961c0248bf0b989231bdded97068771f43ac0e443cc4ac3d8b774a7d2c141f83d68fa1c92ed5fd26eb9e872f9cdff0f44790d8096adfbcff828c60c960a014793ba129d07c0ea22f142f8b4eeaf64d2986652b1f49a8fc10d18929e992efe", args: "0xd336e6f90d214b9978f2d2184739163ffa802f1601000000000100a00000000000000002956b821d62671d71499239a65bf068934ac2f2f10101" },
];
const slot = (s: Uint8Array, fromEnd: number) => s.subarray(s.length - 36 * fromEnd, s.length - 36 * (fromEnd - 1));

describe("reading Fiber's settlements", () => {
  it("rebuilds what is left in the cell from the spend that left it, with payments of any number still open", () => {
    for (const r of REAL) {
      const left = leftBy(hex(r.witness), hex(r.args));
      expect(left, r.tx).not.toBeNull();
      expect(left![0], r.tx).toBe(r.payments);
      expect(isSettled(hex(r.args))).toBe(true);
    }
    const first = leftBy(hex(REAL[0]!.witness), hex(REAL[0]!.args))!;
    const amount = (28_100_000_000n).toString(16).padStart(32, "0").match(/../g)!.reverse().join("");
    expect(bytesToHex(first)).toBe(`0x00${"00".repeat(36)}eda526d795df3d8352f426dfe41ecab501b3ee9e${amount}`);
  });

  it("reads nothing from a witness of another cell, or from anything else", () => {
    expect(leftBy(hex(REAL[0]!.witness), hex(REAL[1]!.args))).toBeNull();
    expect(leftBy(hex(REAL[1]!.witness).slice(0, -1), hex(REAL[1]!.args))).toBeNull();
    expect(leftBy(new Uint8Array(0), hex(REAL[0]!.args))).toBeNull();
    expect(leftBy(new Uint8Array(500).fill(255), hex(REAL[0]!.args))).toBeNull();
    // A cell nobody has settled yet.
    expect(isSettled(hex(REAL[0]!.args).slice(0, 56))).toBe(false);
  });

  it("lets a wallet claim once the hub has its side, never before, and only its own channel", () => {
    for (const r of REAL) {
      const left = leftBy(hex(r.witness), hex(r.args))!;
      const mine = slot(left, 1).slice(0, 20);
      const hubGone = slot(left, 2).every((b) => b === 0);
      expect(claimWith(left, mine), r.tx).toEqual(hubGone ? { unlock: 0xff } : "wait");
      expect(claimWith(left, new Uint8Array(20).fill(7))).toBeNull();
    }
  });
});

describe("claiming the balance of a closed channel", () => {
  const LOCK = { codeHash: `0x${"6c".repeat(32)}`, hashType: "type" as const };
  const mine = { code_hash: `0x${"9b".repeat(32)}`, hash_type: "type", args: `0x${"ab".repeat(20)}` };
  const myLock = ccc.Script.from({ codeHash: mine.code_hash, hashType: "type", args: mine.args });
  const key = new Uint8Array(32).fill(5);
  const CLOSE = `0x${"c1".repeat(32)}`;
  const shared = `0x${"17".repeat(20)}${"01000000000100a0"}${"00".repeat(8)}`;

  async function chain(opts: { payments?: number; asRemote?: boolean; hubSettled?: boolean; settled?: boolean; strangers?: boolean } = {}) {
    const { payments = 0, asRemote = false, hubSettled = true, settled = true, strangers = false } = opts;
    const signer = new ccc.SignerCkbPrivateKey(new ccc.ClientPublicTestnet({ url: "http://127.0.0.1:9" }), bytesToHex(key));
    const myHash = hex(ccc.hashCkb(signer.publicKey)).slice(0, 20);
    const side = (hash: Uint8Array, amount: number) => Uint8Array.from([...hash, amount, ...new Uint8Array(15)]);
    const hub = side(new Uint8Array(20).fill(0xee), 9);
    const me = side(myHash, 5);
    const pending = Array.from({ length: payments }, (_, i) => new Uint8Array(97).fill(i + 1));
    const script = Uint8Array.from([payments, ...pending.flatMap((x) => [...x]), ...(asRemote ? [...me, ...hub] : [...hub, ...me])]);
    // The hub's own unlock, or one that only took a payment's side: here simply none at all.
    const unlock = hubSettled ? [1, ...script, asRemote ? 0xff : 0xfe, 0, ...new Uint8Array(65).fill(3)] : [0, ...script];
    const witness = Uint8Array.from([...hex("0x10000000100000001000000010000000"), ...unlock]);
    const after = script.slice();
    if (hubSettled) after.fill(0, after.length - (asRemote ? 36 : 72), after.length - (asRemote ? 0 : 36));
    const settledArgs = `${shared}${bytesToHex(blake2bCkb(after)).slice(2, 42)}0101`;
    const txs = new Map<string, { transaction: ccc.Transaction; status: string }>();
    const tx = (args: string, witnesses: string[] = []) => ccc.Transaction.from({ cellDeps: [{ outPoint: { txHash: `0x${"dd".repeat(32)}`, index: 0 }, depType: "code" }], outputs: [{ lock: { ...LOCK, args }, capacity: 50_000_000_000n }], outputsData: ["0x"], witnesses });
    txs.set(CLOSE, { transaction: tx(`${shared}${"77".repeat(20)}`.padEnd(shared.length + 42, "0")), status: "committed" });
    const SETTLE = `0x${"5e".repeat(32)}`;
    txs.set(SETTLE, { transaction: tx(settledArgs, [bytesToHex(witness)]), status: "committed" });
    let live: { txHash: string; args: string } | null = settled ? { txHash: SETTLE, args: settledArgs } : { txHash: CLOSE, args: `${shared}${"77".repeat(20)}00` };
    const sent: ccc.Transaction[] = [];
    let history: Array<{ txHash: string; cells: Array<{ isInput: boolean }> }> = [];
    const client = {
      getTransaction: async (h: string) => txs.get(h),
      sendTransaction: vi.fn(async (t: ccc.Transaction) => {
        sent.push(t);
        txs.set(t.hash(), { transaction: t, status: "sent" });
        return t.hash();
      }),
      async *findCellsOnChain() {
        // Cells somebody else made under this lock: one that looks settled, one that does not, both older than ours.
        const cell = (txHash: string, args: string) => ({ outPoint: ccc.OutPoint.from({ txHash, index: 0 }), cellOutput: ccc.CellOutput.from({ lock: { ...LOCK, args }, capacity: 10_000_000_000n }) });
        if (strangers) yield cell(CLOSE, `${shared}${"66".repeat(20)}0101`);
        if (strangers) yield cell(CLOSE, `${shared}${"66".repeat(20)}00`);
        if (live) yield { outPoint: ccc.OutPoint.from({ txHash: live.txHash, index: 0 }), cellOutput: ccc.CellOutput.from({ lock: { ...LOCK, args: live.args }, capacity: 50_000_000_000n }) };
      },
      async *findTransactions() {
        yield* history;
      },
    };
    const run = (over: { closeTxHash?: string } = {}) =>
      claimChannel({ network: "testnet", rpcUrl: "http://127.0.0.1:9", tlcBaseKey: key, closeTxHash: CLOSE, toLock: mine, client: client as unknown as ClaimClient, ...over });
    return {
      run,
      sent,
      txs,
      after,
      /** The next block: the claim is in, and its cell is gone. */
      mine: (h: string) => {
        txs.get(h)!.status = "committed";
        live = null;
        history = [{ txHash: h, cells: [{ isInput: true }] }];
      },
      lists: (order: typeof history) => {
        history = order;
      },
      collectedBy: (lock: ccc.Script) => {
        const other = ccc.Transaction.from({ outputs: [{ lock, capacity: 1n }], outputsData: ["0x"] });
        txs.set("0xother", { transaction: other, status: "committed" });
        live = null;
        history = [{ txHash: "0xother", cells: [{ isInput: true }] }];
      },
      indexerBehind: () => {
        live = null;
        history = [{ txHash: CLOSE, cells: [{ isInput: false }] }];
      },
    };
  }

  it("takes everything that is left, whichever side it has in the script and however many payments are open", async () => {
    for (const asRemote of [false, true]) {
      for (const payments of [0, 1, 3]) {
        const c = await chain({ asRemote, payments });
        const r = await c.run();
        expect(r.status).toBe("claiming");
        const [t] = c.sent;
        expect(t!.outputs).toHaveLength(1);
        expect(t!.outputs[0]!.lock.eq(myLock)).toBe(true);
        expect(t!.outputs[0]!.capacity).toBe(50_000_000_000n - 100_000n);
        const w = hex(t!.witnesses[0]!);
        expect(bytesToHex(w.slice(17, 17 + c.after.length))).toBe(bytesToHex(c.after));
        expect(w[16]).toBe(1);
        expect(w[17 + c.after.length]).toBe(asRemote ? 0xfe : 0xff);
        expect(w).toEqual(claimWitness(c.after, asRemote ? 0xfe : 0xff, w.slice(-65)));
      }
    }
  });

  it("sends it once: a claim on its way is found again, and is done only when a block has it", async () => {
    const c = await chain();
    const first = (await c.run()) as { status: string; txHash: string };
    expect(await c.run()).toEqual({ status: "claiming", txHash: first.txHash });
    expect(c.sent).toHaveLength(1);
    c.mine(first.txHash);
    expect(await c.run()).toMatchObject({ status: "claimed", txHash: first.txHash });
    expect(c.sent).toHaveLength(1);
    // Dropped by the network: sent again.
    const d = await chain();
    const lost = (await d.run()) as { txHash: string };
    d.txs.get(lost.txHash)!.status = "rejected";
    expect((await d.run()).status).toBe("claiming");
    expect(d.sent).toHaveLength(2);
  });

  it("waits for the close, for Fiber's delay and for the hub's side", async () => {
    expect((await (await chain()).run({ closeTxHash: `0x${"99".repeat(32)}` })).status).toBe("waiting_close");
    const c = await chain();
    c.txs.get(CLOSE)!.status = "pending";
    expect((await c.run()).status).toBe("waiting_close");
    expect((await (await chain({ settled: false })).run()).status).toBe("waiting_delay");
    expect((await (await chain({ hubSettled: false, payments: 2 })).run()).status).toBe("waiting_delay");
    const behind = await chain();
    behind.indexerBehind();
    expect((await behind.run()).status).toBe("waiting_delay");
  });

  it("is not held up by cells that somebody else made under the same lock", async () => {
    const c = await chain({ strangers: true });
    const first = (await c.run()) as { status: string; txHash: string };
    expect(first.status).toBe("claiming");
    expect(c.sent[0]!.outputs[0]!.capacity).toBe(50_000_000_000n - 100_000n);
    c.mine(first.txHash);
    expect(await c.run()).toEqual({ status: "claimed", txHash: first.txHash, shannons: 50_000_000_000n - 100_000n });
    expect((await (await chain({ strangers: true, hubSettled: false })).run()).status).toBe("waiting_delay");
  });

  it("finds its claim in whatever order the index lists the channel's transactions", async () => {
    const c = await chain();
    const { txHash } = (await c.run()) as { txHash: string };
    c.mine(txHash);
    // The index sorts by lock args, which are hashes. The hub's own settlement is listed twice, once for each end.
    const settle = { txHash: `0x${"5e".repeat(32)}`, cells: [{ isInput: true }] };
    const listed = [settle, { txHash: CLOSE, cells: [{ isInput: false }] }, { txHash, cells: [{ isInput: true }] }, { ...settle, cells: [{ isInput: false }] }];
    for (const order of [listed, [...listed].reverse()]) {
      c.lists(order);
      expect(await c.run()).toMatchObject({ status: "claimed", txHash });
    }
  });

  it("finds a claim made elsewhere, and says so when the money went somewhere else", async () => {
    const c = await chain();
    c.collectedBy(myLock);
    expect(await c.run()).toMatchObject({ status: "claimed", txHash: "0xother" });
    const d = await chain();
    d.collectedBy(ccc.Script.from({ ...LOCK, args: "0x01" }));
    expect((await d.run()).status).toBe("unsupported");
  });
});
