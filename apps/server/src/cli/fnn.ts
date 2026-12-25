/**
 * Local fnn v0.10.1 nodes for Proba: hub, sample merchant and demo builder.
 *
 *   tsx src/cli/fnn.ts install            download the pinned fnn release for this platform
 *   tsx src/cli/fnn.ts start <role>       start a node (data in .data/<role>)
 *   tsx src/cli/fnn.ts stop <role>        stop a node we started (by PID file)
 *   tsx src/cli/fnn.ts config <role>      write the node's config only; it is read at the next start
 *   tsx src/cli/fnn.ts status <role>      node_info over RPC
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { parseDocument } from "yaml";
import { DATA_DIR, KEYS_DIR } from "../config/paths.js";
import { PORTS } from "../config/ports.js";
import { readKey, loadOrCreateKey, type KeyRole } from "../ckb/keys.js";
import { startDetached, stopOwned } from "./proc.js";
import { cliNetwork } from "../ckb/l1.js";
import { relayUrl } from "../ckb/relay.js";
import { NETWORK_DEFAULTS } from "../config/env.js";

export const FNN_VERSION = "v0.10.1";
const BIN_DIR = path.join(DATA_DIR, "bin", `fnn-${FNN_VERSION}`);
const FNN = path.join(BIN_DIR, "fnn");

export type NodeRole = Extract<KeyRole, "hub" | "merchant" | "builder" | "custody">;
const NODE_PORTS: Record<NodeRole, { rpc: number; p2p: number }> = {
  hub: { rpc: PORTS.hubRpc, p2p: PORTS.hubP2p },
  merchant: { rpc: PORTS.merchantRpc, p2p: PORTS.merchantP2p },
  builder: { rpc: PORTS.builderRpc, p2p: PORTS.builderP2p },
  custody: { rpc: PORTS.custodyRpc, p2p: PORTS.custodyP2p },
};

const CKB = 100_000_000n;
const NETWORK = cliNetwork();
/** Rules for channel sizes: PROBA_POLICY (rehearse mainnet rules on testnet), else the network. */
const POLICY = process.env.PROBA_POLICY === "mainnet" || NETWORK === "mainnet" ? "mainnet" : "testnet";
/**
 * The hub accepts a channel whose opener brings at least this much beyond Fiber's 100 CKB reserve, and adds its own
 * side for payouts. Testnet: 200 and 6,000 CKB. Mainnet: 100 and 1,000 CKB (testers open with 200 CKB).
 */
const HUB_AUTO_ACCEPT_MIN = BigInt(process.env.PROBA_HUB_AUTO_ACCEPT_MIN_CKB ?? (POLICY === "mainnet" ? "100" : "200")) * CKB;
const HUB_AUTO_ACCEPT_AMOUNT = BigInt(process.env.PROBA_HUB_AUTO_ACCEPT_CKB ?? (POLICY === "mainnet" ? "500" : "6000")) * CKB;

function platformAsset(): string {
  const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
  const os = process.platform === "darwin" ? "darwin" : process.platform === "linux" ? "linux" : null;
  if (!os) throw new Error(`fnn has no portable build for ${process.platform}`);
  return `fnn_${FNN_VERSION}-${arch}-${os}-portable.tar.gz`;
}

export function install(): string {
  if (existsSync(FNN)) return FNN;
  mkdirSync(BIN_DIR, { recursive: true });
  const asset = platformAsset();
  const url = `https://github.com/nervosnetwork/fiber/releases/download/${FNN_VERSION}/${asset}`;
  const tarball = path.join(BIN_DIR, asset);
  execFileSync("curl", ["-fsSL", "-o", tarball, url], { stdio: "inherit" });
  execFileSync("tar", ["xzf", tarball, "-C", BIN_DIR], { stdio: "inherit" });
  const version = execFileSync(FNN, ["--version"], { encoding: "utf8" });
  if (!version.includes(FNN_VERSION.slice(1))) throw new Error(`unexpected fnn version: ${version}`);
  return FNN;
}

function keyPassword(): string {
  const file = path.join(KEYS_DIR, "fnn-password");
  if (!existsSync(file)) {
    mkdirSync(KEYS_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(file, randomBytes(24).toString("hex"), { mode: 0o600 });
  }
  return readFileSync(file, "utf8").trim();
}

function writeConfig(role: NodeRole, dir: string): string {
  const template = readFileSync(path.join(BIN_DIR, "config", NETWORK, "config.yml"), "utf8");
  const doc = parseDocument(template, { schema: "failsafe" });
  const { rpc, p2p } = NODE_PORTS[role];
  doc.setIn(["fiber", "listening_addr"], `/ip4/127.0.0.1/tcp/${p2p}`);
  doc.setIn(["fiber", "announce_listening_addr"], "false");
  doc.setIn(["fiber", "announced_node_name"], `proba-${role}`);
  // A node that holds others' funds waits for the disk on every write.
  doc.setIn(["fiber", "store_sync_writes"], "true");
  if (role === "hub") {
    doc.setIn(["fiber", "open_channel_auto_accept_min_ckb_funding_amount"], HUB_AUTO_ACCEPT_MIN.toString());
    doc.setIn(["fiber", "auto_accept_channel_ckb_funding_amount"], HUB_AUTO_ACCEPT_AMOUNT.toString());
  } else {
    // Non-hub nodes never accept channels they did not ask for.
    doc.setIn(["fiber", "auto_accept_channel_ckb_funding_amount"], "0");
  }
  doc.setIn(["rpc", "listening_addr"], `127.0.0.1:${rpc}`);
  // The mainnet template points at a local CKB node; use the relay in front of both public ones (cli/ckb-relay.ts), or
  // the public RPC of the network.
  doc.setIn(["ckb", "rpc_url"], process.env.PROBA_CKB_RELAY === "1" ? relayUrl() : (process.env.CKB_RPC_URL ?? NETWORK_DEFAULTS[NETWORK].ckbRpcUrl));
  const file = path.join(dir, "config.yml");
  // failsafe schema keeps every scalar a string; fnn expects numbers and booleans for these keys.
  const text = doc
    .toString({ lineWidth: 0 })
    .replace(/^(\s*announce_listening_addr): "?false"?$/m, "$1: false")
    .replace(/^(\s*store_sync_writes): "?true"?$/m, "$1: true")
    .replace(/^(\s*(?:open_channel_auto_accept_min_ckb_funding_amount|auto_accept_channel_ckb_funding_amount)): "?(\d+)"?$/gm, "$1: $2");
  writeFileSync(file, text);
  return file;
}

export function start(role: NodeRole): number {
  install();
  const dir = path.join(DATA_DIR, role);
  mkdirSync(path.join(dir, "ckb"), { recursive: true });
  const keyFile = path.join(dir, "ckb", "key");
  if (!existsSync(keyFile)) {
    writeFileSync(keyFile, loadOrCreateKey(role).slice(2), { mode: 0o600 });
    chmodSync(keyFile, 0o600);
  } else {
    readKey(role); // the role key must exist alongside the node's encrypted copy
  }
  const config = writeConfig(role, dir);
  return startDetached({
    command: FNN,
    args: ["-c", config, "-d", dir],
    env: { FIBER_SECRET_KEY_PASSWORD: keyPassword(), RUST_LOG: process.env.RUST_LOG ?? "info" },
    pidFile: path.join(dir, "fnn.pid"),
    logFile: path.join(dir, "fnn.log"),
    ownershipMarker: dir,
  });
}

export async function stop(role: NodeRole): Promise<boolean> {
  const dir = path.join(DATA_DIR, role);
  return stopOwned(path.join(dir, "fnn.pid"), dir);
}

export function rpcUrl(role: NodeRole): string {
  return `http://127.0.0.1:${NODE_PORTS[role].rpc}`;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [cmd, role] = process.argv.slice(2) as [string, NodeRole];
  if (cmd === "install") console.log(install());
  else if (cmd === "start") console.log(`${role} fnn pid ${start(role)}`);
  else if (cmd === "stop") console.log((await stop(role)) ? `${role} stopped` : `${role} was not running`);
  else if (cmd === "config") {
    install();
    console.log(writeConfig(role, path.join(DATA_DIR, role)));
  } else if (cmd === "status") {
    const res = await fetch(rpcUrl(role), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "node_info", params: [] }),
    });
    console.log(JSON.stringify(await res.json(), null, 2));
  } else {
    console.error("usage: fnn.ts install|start|stop|config|status [hub|merchant|builder|custody]");
    process.exitCode = 1;
  }
}
