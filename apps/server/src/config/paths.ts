import { fileURLToPath } from "node:url";
import path from "node:path";

/** Repository root, resolved from this file's location. */
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
export const KEYS_DIR = process.env.PROBA_KEYS_DIR ?? path.join(REPO_ROOT, "keys");
export const DATA_DIR = process.env.PROBA_DATA_DIR ?? path.join(REPO_ROOT, ".data");
