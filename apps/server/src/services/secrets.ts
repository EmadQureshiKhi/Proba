/**
 * At-rest encryption for tranche preimages, app keys and testers' Google accounts (AES-256-GCM). The key lives outside the database:
 * env PROBA_PREIMAGE_KEY (64 hex chars) or keys/preimage.key, generated on first use.
 */
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { KEYS_DIR } from "../config/paths.js";

export class SecretBox {
  constructor(private readonly key: Buffer) {
    if (key.length !== 32) throw new Error("preimage key must be 32 bytes");
  }

  static fromEnvOrFile(): SecretBox {
    const env = process.env.PROBA_PREIMAGE_KEY;
    if (env) return new SecretBox(Buffer.from(env, "hex"));
    const file = path.join(KEYS_DIR, "preimage.key");
    if (!existsSync(file)) {
      mkdirSync(KEYS_DIR, { recursive: true, mode: 0o700 });
      writeFileSync(file, randomBytes(32).toString("hex"), { mode: 0o600 });
    }
    return new SecretBox(Buffer.from(readFileSync(file, "utf8").trim(), "hex"));
  }

  seal(plain: Buffer): Buffer {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const body = Buffer.concat([cipher.update(plain), cipher.final()]);
    return Buffer.concat([iv, body, cipher.getAuthTag()]);
  }

  open(sealed: Buffer): Buffer {
    const iv = sealed.subarray(0, 12);
    const tag = sealed.subarray(sealed.length - 16);
    const decipher = createDecipheriv("aes-256-gcm", this.key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(sealed.subarray(12, sealed.length - 16)), decipher.final()]);
  }

  /** Tells two equal texts apart from two different ones without keeping either. `use` keeps the hashes of one purpose to itself. */
  mark(use: string, text: string): string {
    return createHmac("sha256", createHmac("sha256", this.key).update(`proba/${use}`).digest()).update(text).digest("hex");
  }
}
