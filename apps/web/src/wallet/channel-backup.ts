/**
 * Encrypted channel-key backups.
 *
 * A Fiber channel signs with its own keys, which fnn derives from a random per-node seed and keeps only in the node's
 * store (here, this browser's IndexedDB). The passkey brings the wallet's node key back anywhere, but not those
 * channel keys, so a browser that lost its data could not claim its side of a channel. This module reads a channel's
 * four keys (`InMemorySigner`: funding key, tlc base key, musig2 base nonce, commitment seed) from the store right
 * after the channel opens, encrypts them with AES-256-GCM under a key derived from the wallet's own node key (itself
 * derived from the passkey), and sends Proba the ciphertext only. The keys never change during a channel's life, so
 * one backup per channel never goes stale. Restoring is in `channel-restore.ts`.
 *
 * The store's value is the channel state as fnn serializes it (bincode). Rather than depend on that layout, the keys
 * are found by the hash chain fnn uses to derive them: tlc_base_key = blake2b_ckb("HTLC base key" || funding_key)
 * and musig2_base_nonce = blake2b_ckb("musig nocne" || tlc_base_key) (fiber-types InMemorySigner::generate_from_seed,
 * spelling as in the source). A match of both links cannot happen by chance.
 */
import { blake2b } from "@noble/hashes/blake2.js";
import { api } from "../api/client";

const CKB_PERSONAL = new TextEncoder().encode("ckb-default-hash");
const HTLC_INFO = new TextEncoder().encode("HTLC base key");
const MUSIG_INFO = new TextEncoder().encode("musig nocne");
const STORE = "main-store";

export interface ChannelKeys {
  fundingKey: Uint8Array;
  tlcBaseKey: Uint8Array;
  musig2BaseNonce: Uint8Array;
  commitmentSeed: Uint8Array;
}

export function blake2bCkb(...parts: Uint8Array[]): Uint8Array {
  const h = blake2b.create({ dkLen: 32, personalization: CKB_PERSONAL });
  for (const p of parts) h.update(p);
  return h.digest();
}

function same(a: Uint8Array, offset: number, b: Uint8Array): boolean {
  for (let i = 0; i < b.length; i++) if (a[offset + i] !== b[i]) return false;
  return true;
}

function head(a: Uint8Array, offset: number): number {
  return ((a[offset]! << 24) | (a[offset + 1]! << 16) | (a[offset + 2]! << 8) | a[offset + 3]!) >>> 0;
}

/** Find the channel signer's keys in a serialized channel state by their derivation chain; null if absent. */
export function findChannelKeys(state: Uint8Array): ChannelKeys | null {
  const n = state.length - 31;
  if (n <= 0) return null;
  const index = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const k = head(state, i);
    const list = index.get(k);
    if (list) list.push(i);
    else index.set(k, [i]);
  }
  const find = (v: Uint8Array, after: number) => (index.get(head(v, 0)) ?? []).find((j) => j > after && same(state, j, v));
  for (let i = 0; i < n; i++) {
    const funding = state.subarray(i, i + 32);
    const tlc = blake2bCkb(HTLC_INFO, funding);
    const j = find(tlc, i);
    if (j === undefined) continue;
    const musig = blake2bCkb(MUSIG_INFO, tlc);
    const k = find(musig, j);
    if (k === undefined || k + 64 > state.length) continue;
    return { fundingKey: funding.slice(), tlcBaseKey: tlc, musig2BaseNonce: musig, commitmentSeed: state.slice(k + 32, k + 64) };
  }
  return null;
}

function hexToBytes(hex: string): Uint8Array {
  const h = hex.replace(/^0x/, "");
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function toBytes(v: unknown): Uint8Array | null {
  if (v instanceof Uint8Array) return v;
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (Array.isArray(v) && v.every((x) => typeof x === "number")) return Uint8Array.from(v as number[]);
  return null;
}

function request<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

/** Open an existing IndexedDB database without ever creating one. */
function openExisting(name: string): Promise<IDBDatabase | null> {
  return new Promise((resolve, reject) => {
    let created = false;
    const r = indexedDB.open(name);
    r.onupgradeneeded = () => {
      created = true;
      r.transaction?.abort();
    };
    r.onsuccess = () => resolve(created ? null : r.result);
    r.onerror = () => (created ? resolve(null) : reject(r.error));
  });
}

/** The serialized state of one channel from this node's fiber-js store (database `<prefix>/store`). */
export async function readChannelState(dbPrefix: string, channelId: string): Promise<Uint8Array | null> {
  const names = new Set([`${dbPrefix}/store`]);
  for (const d of (await indexedDB.databases?.().catch(() => [])) ?? []) if (d.name?.startsWith(dbPrefix)) names.add(d.name);
  const id = hexToBytes(channelId);
  for (const name of names) {
    const db = await openExisting(name).catch(() => null);
    if (!db) continue;
    try {
      if (!db.objectStoreNames.contains(STORE)) continue;
      const store = db.transaction(STORE, "readonly").objectStore(STORE);
      // fiber-js writes keys and values through serde_wasm_bindgen: arrays of numbers (or byte arrays).
      for (const key of [[0, ...id], Uint8Array.from([0, ...id])]) {
        const bytes = toBytes(await request(store.get(key as IDBValidKey)).catch(() => undefined));
        if (bytes) return bytes;
      }
    } finally {
      db.close();
    }
  }
  return null;
}

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(s: string): Uint8Array {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

/** AES-256-GCM key for channel backups, from the wallet's node key (so from its passkey); never leaves the browser. */
async function backupKey(fiberKey: Uint8Array): Promise<CryptoKey> {
  const ikm = await crypto.subtle.importKey("raw", fiberKey as unknown as ArrayBuffer, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new TextEncoder().encode("proba/channel-backup/v1"), info: new TextEncoder().encode("aes-256-gcm") },
    ikm,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/** Encrypt a channel's keys; the channel id is the associated data, so a backup cannot be replayed for another. */
export async function sealChannelKeys(fiberKey: Uint8Array, channelId: string, k: ChannelKeys): Promise<{ ciphertext: string; iv: string }> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plain = new Uint8Array(128);
  plain.set(k.fundingKey, 0);
  plain.set(k.tlcBaseKey, 32);
  plain.set(k.musig2BaseNonce, 64);
  plain.set(k.commitmentSeed, 96);
  const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: hexToBytes(channelId) as unknown as ArrayBuffer }, await backupKey(fiberKey), plain);
  plain.fill(0);
  return { ciphertext: b64url(new Uint8Array(sealed)), iv: b64url(iv) };
}

export async function openChannelKeys(fiberKey: Uint8Array, channelId: string, sealed: { ciphertext: string; iv: string }): Promise<ChannelKeys> {
  const plain = new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromB64url(sealed.iv) as unknown as ArrayBuffer, additionalData: hexToBytes(channelId) as unknown as ArrayBuffer },
      await backupKey(fiberKey),
      fromB64url(sealed.ciphertext) as unknown as ArrayBuffer,
    ),
  );
  const keys = { fundingKey: plain.slice(0, 32), tlcBaseKey: plain.slice(32, 64), musig2BaseNonce: plain.slice(64, 96), commitmentSeed: plain.slice(96, 128) };
  // The chain proves the backup decrypted to this channel's real keys.
  if (!same(blake2bCkb(HTLC_INFO, keys.fundingKey), 0, keys.tlcBaseKey) || !same(blake2bCkb(MUSIG_INFO, keys.tlcBaseKey), 0, keys.musig2BaseNonce)) {
    throw new Error("This channel backup does not match its channel.");
  }
  return keys;
}

export interface StoredBackup {
  channelId: string;
  ciphertext: string;
  iv: string;
  version: number;
}

export async function listBackups(): Promise<StoredBackup[]> {
  return (await api<{ backups: StoredBackup[] }>("/api/me/channel-backups")).backups;
}

/**
 * Back up every ready channel that has no backup yet. Returns the channel ids backed up now; a channel whose keys
 * cannot be found in the store (it should not happen) is reported to the caller to show, never guessed.
 */
export async function backUpChannels(dbPrefix: string, fiberKey: Uint8Array, channelIds: string[]): Promise<{ done: string[]; missing: string[] }> {
  const have = new Set((await listBackups()).map((b) => b.channelId));
  const done: string[] = [];
  const missing: string[] = [];
  for (const channelId of channelIds) {
    if (have.has(channelId)) continue;
    const state = await readChannelState(dbPrefix, channelId);
    const keys = state ? findChannelKeys(state) : null;
    if (!keys) {
      missing.push(channelId);
      continue;
    }
    const sealed = await sealChannelKeys(fiberKey, channelId, keys);
    await api("/api/me/channel-backups", { body: { channelId, ...sealed, version: 1 } });
    done.push(channelId);
  }
  return { done, missing };
}
