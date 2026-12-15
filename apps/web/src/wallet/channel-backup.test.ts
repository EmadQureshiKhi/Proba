import { describe, expect, it } from "vitest";
import { blake2bCkb, findChannelKeys, openChannelKeys, sealChannelKeys } from "./channel-backup";
import { matchSettlement } from "./channel-restore";

const enc = (s: string) => new TextEncoder().encode(s);
const hex = (h: string) => Uint8Array.from(h.replace(/^0x/, "").match(/../g)!.map((b) => parseInt(b, 16)));

function signerFrom(funding: Uint8Array) {
  const tlc = blake2bCkb(enc("HTLC base key"), funding);
  const musig = blake2bCkb(enc("musig nocne"), tlc);
  const seed = crypto.getRandomValues(new Uint8Array(32));
  return { funding, tlc, musig, seed };
}

describe("channel-key backups", () => {
  it("finds the signer's keys in a serialized channel state by their derivation chain, whatever the framing", () => {
    for (const prefix of [0, 8]) {
      const k = signerFrom(crypto.getRandomValues(new Uint8Array(32)));
      // bincode with or without length prefixes around each key, buried in other state.
      const parts: Uint8Array[] = [crypto.getRandomValues(new Uint8Array(517))];
      for (const key of [k.funding, k.tlc, k.musig]) parts.push(new Uint8Array(prefix).fill(prefix ? 32 : 0).slice(0, prefix), key);
      parts.push(k.seed, crypto.getRandomValues(new Uint8Array(911)));
      const state = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
      let o = 0;
      for (const p of parts) {
        state.set(p, o);
        o += p.length;
      }
      const found = findChannelKeys(state)!;
      expect(found.fundingKey).toEqual(k.funding);
      expect(found.tlcBaseKey).toEqual(k.tlc);
      expect(found.musig2BaseNonce).toEqual(k.musig);
      expect(found.commitmentSeed).toEqual(k.seed);
    }
    expect(findChannelKeys(crypto.getRandomValues(new Uint8Array(4000)))).toBeNull();
  });

  it("seals the keys so only the same wallet key opens them, and only for the same channel", async () => {
    const k = signerFrom(crypto.getRandomValues(new Uint8Array(32)));
    const keys = { fundingKey: k.funding, tlcBaseKey: k.tlc, musig2BaseNonce: k.musig, commitmentSeed: k.seed };
    const walletKey = crypto.getRandomValues(new Uint8Array(32));
    const channel = `0x${"ab".repeat(32)}`;
    const sealed = await sealChannelKeys(walletKey, channel, keys);
    expect(sealed.ciphertext).not.toContain(Buffer.from(k.tlc).toString("base64url").slice(0, 10));
    expect(await openChannelKeys(walletKey, channel, sealed)).toEqual(keys);
    await expect(openChannelKeys(crypto.getRandomValues(new Uint8Array(32)), channel, sealed)).rejects.toThrow();
    await expect(openChannelKeys(walletKey, `0x${"cd".repeat(32)}`, sealed)).rejects.toThrow();
  });
});

describe("claiming a restored channel", () => {
  // The hub's settlement of a force-closed channel on CKB testnet (tx 0x493abfa7...): it took its 919 CKB with unlock
  // 0xfe and left 281 CKB in output 0, under a settlement script naming the wallet's channel key eda526...
  const witness = hex(
    "0x1000000010000000100000001000000001005dbd064ac9cd8a074423f514f3b75719192ef24e00b7aa65150000000000000000000000eda526d795df3d8352f426dfe41ecab501b3ee9e00f9e38a060000000000000000000000fe004e3591c575bf9a66c18c2d874115663eecb3cdbd5ca333302c3f7a161e55c08679759344cb20a5eeea1f02cb2b7d7319f95d779dd20c847368d5818f0dc0e2c100",
  );
  const cellArgs = hex("0xff15dfc8448bd94e280febeefef68c167beedd0101000000000100a00000000000000003e62bbbc06d50873865061c4ec759ebd2b7ca5d840101");

  it("recognises the wallet's slot and rebuilds the settlement script the remaining cell commits to", () => {
    const m = matchSettlement(witness, hex("0xeda526d795df3d8352f426dfe41ecab501b3ee9e"), cellArgs)!;
    expect(m.mineIsLocal).toBe(true);
    // pending 0, the hub's slot zeroed, the wallet's slot: its key hash and 281 CKB.
    expect(Buffer.from(m.successor).toString("hex")).toBe(`00${"00".repeat(36)}eda526d795df3d8352f426dfe41ecab501b3ee9e${(28_100_000_000n).toString(16).padStart(32, "0").match(/../g)!.reverse().join("")}`);
  });

  it("refuses a settlement that is not this wallet's", () => {
    expect(matchSettlement(witness, hex(`0x${"11".repeat(20)}`), cellArgs)).toBeNull();
    expect(matchSettlement(witness, hex("0xeda526d795df3d8352f426dfe41ecab501b3ee9e"), hex(`0x${"00".repeat(58)}`))).toBeNull();
  });
});
