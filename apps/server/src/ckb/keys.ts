import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import path from "node:path";
import { KEYS_DIR } from "../config/paths.js";

export type KeyRole = "treasury" | "hub" | "merchant" | "builder" | "custody";

export function keyPath(role: KeyRole): string {
  return path.join(KEYS_DIR, `${role}.key`);
}

/** Load a 32-byte secp256k1 secret key (hex, with 0x) for a role, generating it on first use. */
export function loadOrCreateKey(role: KeyRole): `0x${string}` {
  const file = keyPath(role);
  if (!existsSync(file)) {
    mkdirSync(KEYS_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(file, `0x${randomBytes(32).toString("hex")}\n`, { mode: 0o600 });
    chmodSync(file, 0o600);
  }
  return readKey(role);
}

export function readKey(role: KeyRole): `0x${string}` {
  const raw = readFileSync(keyPath(role), "utf8").trim();
  const hex = raw.startsWith("0x") ? raw : `0x${raw}`;
  if (!/^0x[0-9a-f]{64}$/i.test(hex)) {
    throw new Error(`Key file for ${role} is not a 32-byte hex secret`);
  }
  return hex.toLowerCase() as `0x${string}`;
}
