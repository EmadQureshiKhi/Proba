import { describe, expect, it } from "vitest";
import { blake2bCkb, findChannelKeys, openChannelKeys, sealChannelKeys } from "./channel-backup";

const enc = (s: string) => new TextEncoder().encode(s);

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
