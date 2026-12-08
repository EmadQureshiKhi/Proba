import { NETWORK } from "../lib/network";
/** Deterministic helpers for mock fixtures: seeded randomness, hex, UUIDs and fake Fiber strings. */

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

let rng = mulberry32(20261213);
export function reseed(seed: number): void {
  rng = mulberry32(seed);
}
export function rand(): number {
  return rng();
}
/** Non-deterministic randomness for things created at runtime (new invoices, preimages). */
export function liveRandomHex(bytes: number): string {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

export function hex(bytes: number, r: () => number = rand): string {
  let s = "";
  for (let i = 0; i < bytes; i++) s += Math.floor(r() * 256).toString(16).padStart(2, "0");
  return s;
}

export function uuid(r: () => number = rand): string {
  const h = hex(16, r);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${"89ab"[Math.floor(r() * 4)]}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export function liveUuid(): string {
  return crypto.randomUUID();
}

const BECH = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
/** Looks like a Fiber testnet invoice; never parsed by anything real. */
export function fakeInvoice(prefix: "fibt" | "fibb" = "fibt", r: () => number = Math.random): string {
  let s = `${prefix}1`;
  for (let i = 0; i < 180; i++) s += BECH[Math.floor(r() * BECH.length)];
  return s;
}

export function fakeCkbAddress(r: () => number = Math.random): string {
  let s = `${NETWORK === "mainnet" ? "ckb" : "ckt"}1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xws`;
  for (let i = 0; i < 40; i++) s += BECH[Math.floor(r() * BECH.length)];
  return s;
}

export function pubkey(r: () => number = rand): string {
  return `02${hex(32, r)}`;
}

/** Unambiguous session codes like "H7K 4QM". */
export function sessionCode(r: () => number = Math.random): string {
  const A = "ACDEFHJKMNPQRTUVWXY3479";
  let s = "";
  for (let i = 0; i < 6; i++) s += A[Math.floor(r() * A.length)];
  return `${s.slice(0, 3)} ${s.slice(3)}`;
}

export function slugify(title: string): string {
  const base = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return `${base || "campaign"}-${Math.random().toString(36).slice(2, 6)}`;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function isoAgo(seconds: number, now = Date.now()): string {
  return new Date(now - seconds * 1000).toISOString();
}
export function isoIn(seconds: number, now = Date.now()): string {
  return new Date(now + seconds * 1000).toISOString();
}

export async function sha256HexOf(data: string | Uint8Array): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const d = await crypto.subtle.digest("SHA-256", bytes as unknown as ArrayBuffer);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
