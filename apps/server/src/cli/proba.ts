/**
 * Proba local operations, no Docker.
 *
 *   pnpm proba bootstrap   one-time testnet setup: wallets, faucet claim, node funding, sponsor pools, channels
 *   pnpm dev               start Postgres, the hub, the sample merchant, the demo builder node, the API and the web app
 *   pnpm proba stop        stop everything this command started (by PID file; never anything else)
 *   pnpm proba status      what is running and the testnet balances
 *
 * Every port is in 42000-42099 (config/ports.ts). Data lives in .data/, keys in keys/ (both git-ignored).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { nodeIdToPeerId } from "@fiber-pay/sdk";
import { DATA_DIR, REPO_ROOT } from "../config/paths.js";
import { PORTS } from "../config/ports.js";
import { loadOrCreateKey, type KeyRole } from "../ckb/keys.js";
import { addressOf, balanceShannons, signerFor, cliClient, cliNetwork, waitForTx, CKB } from "../ckb/l1.js";
import { BUILDER_SPONSOR_SHANNONS, SponsorPool, fillPool, testerDepositShannons } from "../ckb/sponsor-pool.js";
import { FiberRpc, sleep } from "../fiber/rpc.js";
import { RpcHub } from "../fiber/hub.js";
import { install, start as startNode, stop as stopNode, rpcUrl } from "./fnn.js";
import { startPg, stopPg, LOCAL_DATABASE_URL } from "./pg.js";
import { pidAlive, readPid } from "./proc.js";
import { treasuryTransfer } from "../ckb/treasury.js";

const client = cliClient();
const NETWORK = cliNetwork();
/** Use our private Postgres cluster unless DATABASE_URL points elsewhere (e.g. the system Postgres on a VPS). */
const localPg = !process.env.DATABASE_URL || process.env.DATABASE_URL === LOCAL_DATABASE_URL;
const log = (s: string) => console.log(`[proba] ${s}`);

async function rpcReady(url: string, ms = 60_000): Promise<RpcHub> {
  const hub = new RpcHub(new FiberRpc(url));
  const deadline = Date.now() + ms;
  for (;;) {
    try {
      await hub.nodeInfo();
      return hub;
    } catch (err) {
      if (Date.now() > deadline) throw err;
      await sleep(1000);
    }
  }
}

/** A first-run step the user must act on: printed as plain lines, not a stack trace. */
class BootstrapStopped extends Error {
  constructor(readonly lines: string[]) {
    super(lines[0]);
  }
}

async function claimFaucet(address: string): Promise<void> {
  const res = await fetch("https://faucet-api.nervos.org/claim_events", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ claim_event: { address_hash: address, amount: "300000" } }),
  });
  const text = await res.text();
  if (!res.ok) {
    let detail = text.slice(0, 200);
    try {
      detail = (JSON.parse(text) as { errors?: Array<{ detail?: string }> }).errors?.[0]?.detail ?? detail;
    } catch {
      // not JSON: keep the raw text
    }
    throw new BootstrapStopped([
      `the public testnet faucet did not send CKB: ${detail}`,
      `send at least 150,000 testnet CKB to ${address} (another network, a teammate, or the faucet at https://faucet.nervos.org), then run pnpm dev again.`,
    ]);
  }
  log("faucet claim accepted (300,000 testnet CKB); waiting for it to arrive");
}

async function split(role: KeyRole, perCellCkb: bigint, cells: number): Promise<void> {
  const signer = signerFor(client, loadOrCreateKey("treasury"));
  const address = await addressOf(client, loadOrCreateKey(role));
  const hash = await treasuryTransfer(signer, Array.from({ length: cells }, () => ({ address, shannons: perCellCkb * CKB })));
  await waitForTx(client, hash);
  log(`funded ${role}: ${cells} x ${perCellCkb} CKB`);
}

async function ensureChannel(role: "merchant" | "builder" | "custody", fundingCkb: bigint): Promise<void> {
  const node = await rpcReady(rpcUrl(role));
  const hubInfo = await (await rpcReady(rpcUrl("hub"))).nodeInfo();
  const open = async () => (await node.listChannels({ pubkey: hubInfo.pubkey })).find((c) => c.stateName !== "Closed");
  const existing = await open();
  if (existing?.stateName === "ChannelReady") return log(`${role} channel to hub: ChannelReady`);
  if (!existing) {
    await node.connectPeer(`/ip4/127.0.0.1/tcp/${PORTS.hubP2p}/p2p/${await nodeIdToPeerId(hubInfo.pubkey)}`);
    await sleep(2000);
    await node.openChannel({ pubkey: hubInfo.pubkey, fundingAmount: fundingCkb * CKB, isPublic: false });
    log(`${role}: opening a ${fundingCkb} CKB channel to the hub (about 2 minutes)`);
  } else log(`${role}: channel to hub is ${existing.stateName}, waiting for it`);
  // Wait for ChannelReady: stopping the nodes while the funding is negotiated drops the channel (the provision
  // script restarts them under systemd right after bootstrap).
  const deadline = Date.now() + 15 * 60_000;
  for (;;) {
    const c = await open();
    if (c?.stateName === "ChannelReady") return log(`${role}: channel to hub ready`);
    if (Date.now() > deadline) throw new BootstrapStopped([`${role}: the channel to the hub is still ${c?.stateName ?? "missing"} after 15 minutes; check the ${role} node log, then rerun.`]);
    await sleep(5000);
  }
}

/** Open (or wait for) the merchant's and builder's channels on nodes that are already running, e.g. under systemd. */
async function channels(): Promise<void> {
  for (const role of NODE_ROLES) {
    const channel = PLAN.roles[role]?.channelCkb;
    if (role !== "hub" && channel) await ensureChannel(role, channel);
  }
}

type FundedRole = "hub" | "merchant" | "builder" | "custody";
interface RolePlan {
  /** Cells sent to the role's wallet when it holds less than `min` CKB. */
  perCellCkb: bigint;
  cells: number;
  minCkb: bigint;
  /** The role's own channel to the hub, in CKB (not for the hub). */
  channelCkb?: bigint;
}

/**
 * What a first run funds. Testnet: everything, from one faucet claim. Mainnet: real money, so the hub, the sample
 * shop and Proba's demo builder only; no custodial node, no builder top-ups, and no faucet: the operator sends the
 * treasury its CKB.
 *
 * Mainnet is sized for a small pilot by PROBA_PILOT_TESTERS (default 3): the hub's 500 CKB side for each tester's
 * channel plus the sample shop's and the demo builder's, the demo builder's 1,900 CKB channel (it funds the demo
 * campaign), and one 262 CKB deposit cell per tester. Deposits are paid from testers' earnings, so the treasury
 * gets them back as the builder's tranches settle. 3 testers: about 5,700 CKB.
 */
const PILOT_TESTERS = BigInt(process.env.PROBA_PILOT_TESTERS ?? "3");
const HUB_CELLS = PILOT_TESTERS + 2n;
const PLAN: { treasuryMinCkb: bigint; roles: Partial<Record<FundedRole, RolePlan>>; testerPoolCells: number; builderPoolCells: number } =
  NETWORK === "mainnet"
    ? {
        treasuryMinCkb: HUB_CELLS * 510n + 310n + 1_970n + PILOT_TESTERS * 263n + 100n,
        roles: {
          hub: { perCellCkb: 510n, cells: Number(HUB_CELLS), minCkb: (HUB_CELLS * 510n * 3n) / 5n },
          merchant: { perCellCkb: 310n, cells: 1, minCkb: 300n, channelCkb: 200n },
          builder: { perCellCkb: 1_970n, cells: 1, minCkb: 1_950n, channelCkb: 1_900n },
        },
        testerPoolCells: Number(PILOT_TESTERS),
        builderPoolCells: 0,
      }
    : {
        treasuryMinCkb: 150_000n,
        roles: {
          hub: { perCellCkb: 6_200n, cells: 12, minCkb: 30_000n },
          merchant: { perCellCkb: 6_000n, cells: 1, minCkb: 5_500n, channelCkb: 5_000n },
          builder: { perCellCkb: 6_000n, cells: 3, minCkb: 5_500n, channelCkb: 15_000n },
          custody: { perCellCkb: 1_200n, cells: 2, minCkb: 1_300n, channelCkb: 1_500n },
        },
        testerPoolCells: 40,
        builderPoolCells: 4,
      };
const NODE_ROLES = Object.keys(PLAN.roles) as FundedRole[];

async function bootstrap(): Promise<void> {
  install();
  if (localPg) startPg();
  const treasury = await addressOf(client, loadOrCreateKey("treasury"));
  for (const role of NODE_ROLES) loadOrCreateKey(role);
  let balance = await balanceShannons(client, treasury);
  log(`${NETWORK} treasury ${treasury}: ${balance / CKB} CKB`);
  const need = PLAN.treasuryMinCkb * CKB;
  if (balance < need) {
    if (NETWORK === "mainnet") {
      throw new BootstrapStopped([
        "mainnet: Proba never claims faucet funds here; the treasury is funded with real CKB.",
        `send at least ${(need - balance) / CKB} more CKB (mainnet) to ${treasury}, then run this again.`,
      ]);
    }
    await claimFaucet(treasury);
    for (let i = 0; i < 60 && balance < need; i++) {
      await sleep(5000);
      balance = await balanceShannons(client, treasury);
    }
    if (balance < need) throw new Error("faucet funds did not arrive; try again later");
  }
  for (const role of NODE_ROLES) {
    const p = PLAN.roles[role]!;
    if ((await balanceShannons(client, await addressOf(client, loadOrCreateKey(role)))) < p.minCkb * CKB) await split(role, p.perCellCkb, p.cells);
  }
  const signer = signerFor(client, loadOrCreateKey("treasury"));
  const deposit = testerDepositShannons(NETWORK);
  if ((await new SponsorPool(signer, deposit).available()) < PLAN.testerPoolCells / 2) {
    await waitForTx(client, await fillPool(signer, PLAN.testerPoolCells, deposit));
    log(`tester ${NETWORK === "mainnet" ? "deposit" : "top-up"} pool: ${PLAN.testerPoolCells} cells of ${deposit / CKB} CKB`);
  }
  if (PLAN.builderPoolCells && (await new SponsorPool(signer, BUILDER_SPONSOR_SHANNONS).available()) < PLAN.builderPoolCells / 2) {
    await waitForTx(client, await fillPool(signer, PLAN.builderPoolCells, BUILDER_SPONSOR_SHANNONS));
    log(`builder top-up pool: ${PLAN.builderPoolCells} cells of 5,000 CKB`);
  }
  for (const role of NODE_ROLES) startNode(role);
  await rpcReady(rpcUrl("hub"));
  for (const role of NODE_ROLES) {
    const channel = PLAN.roles[role]!.channelCkb;
    if (role !== "hub" && channel) await ensureChannel(role, channel);
  }
  log("bootstrap done. Run `pnpm dev`.");
}

const children: ChildProcess[] = [];

function run(name: string, cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): void {
  const child = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  const prefix = (line: string) => `${name.padEnd(4)} | ${line}`;
  child.stdout?.on("data", (d: Buffer) => d.toString().split("\n").filter(Boolean).forEach((l) => console.log(prefix(l))));
  child.stderr?.on("data", (d: Buffer) => d.toString().split("\n").filter(Boolean).forEach((l) => console.error(prefix(l))));
  child.on("exit", (code) => log(`${name} exited with ${code}`));
  children.push(child);
  writeFileSync(path.join(DATA_DIR, `${name}.pid`), `${child.pid}\n`);
}

async function dev(): Promise<void> {
  mkdirSync(DATA_DIR, { recursive: true });
  if (!existsSync(path.join(DATA_DIR, "hub", "ckb", "key"))) {
    log("first run: bootstrapping testnet wallets and nodes");
    try {
      await bootstrap();
    } catch (err) {
      // Leave nothing running behind a failed first run (PostgreSQL and any node it started).
      await stopAll().catch(() => undefined);
      if (err instanceof BootstrapStopped) {
        for (const line of err.lines) log(line);
        process.exit(1);
      }
      throw err;
    }
  }
  if (localPg) startPg();
  for (const role of NODE_ROLES) startNode(role);
  await rpcReady(rpcUrl("hub"));
  const env = { DATABASE_URL: process.env.DATABASE_URL ?? LOCAL_DATABASE_URL, PROBA_LAB: process.env.PROBA_LAB ?? "0", NODE_OPTIONS: "--no-deprecation" };
  run("api", "npx", ["tsx", "watch", "--clear-screen=false", "src/main.ts"], path.join(REPO_ROOT, "apps/server"), env);
  run("web", "npx", ["vite"], path.join(REPO_ROOT, "apps/web"), {});
  log(`open http://localhost:${PORTS.web}  (API on ${PORTS.api}, hub RPC on ${PORTS.hubRpc})`);
  const shutdown = () => {
    for (const c of children) c.kill("SIGTERM");
    for (const n of ["api", "web"]) rmSync(path.join(DATA_DIR, `${n}.pid`), { force: true });
    log("api and web stopped; nodes and Postgres keep running (pnpm proba stop to stop them)");
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

async function stopAll(): Promise<void> {
  for (const n of ["api", "web"]) {
    const pid = readPid(path.join(DATA_DIR, `${n}.pid`));
    if (pid && pidAlive(pid)) process.kill(pid, "SIGTERM");
  }
  for (const role of ["custody", "builder", "merchant", "hub"] as const) log(`${role}: ${(await stopNode(role)) ? "stopped" : "not running"}`);
  if (localPg) {
    stopPg();
    log("postgres stopped");
  }
}

async function status(): Promise<void> {
  log(`network: ${NETWORK}`);
  for (const role of NODE_ROLES) {
    try {
      const info = await new RpcHub(new FiberRpc(rpcUrl(role))).nodeInfo();
      log(`${role.padEnd(8)} up   ${info.pubkey.slice(0, 16)}...  peers ${info.peersCount}  channels ${info.channelCount}`);
    } catch {
      log(`${role.padEnd(8)} down`);
    }
  }
  for (const role of ["treasury", ...NODE_ROLES] as const) {
    const a = await addressOf(client, loadOrCreateKey(role));
    log(`${role.padEnd(8)} ${(await balanceShannons(client, a)) / CKB} CKB on chain`);
  }
  const signer = signerFor(client, loadOrCreateKey("treasury"));
  log(`sponsor pools: tester ${await new SponsorPool(signer, testerDepositShannons(NETWORK)).available()}, builder ${PLAN.builderPoolCells ? await new SponsorPool(signer, BUILDER_SPONSOR_SHANNONS).available() : "none on mainnet"}`);
}

const cmd = process.argv[2];
if (cmd === "bootstrap") {
  await bootstrap().then(
    () => process.exit(0),
    (err: unknown) => {
      if (!(err instanceof BootstrapStopped)) throw err;
      for (const line of err.lines) console.error(`[proba] ${line}`);
      process.exit(1);
    },
  );
}
else if (cmd === "channels") {
  await channels().then(
    () => process.exit(0),
    (err: unknown) => {
      if (!(err instanceof BootstrapStopped)) throw err;
      for (const line of err.lines) console.error(`[proba] ${line}`);
      process.exit(1);
    },
  );
}
else if (cmd === "dev") await dev();
else if (cmd === "stop") await stopAll().then(() => process.exit(0));
else if (cmd === "status") await status().then(() => process.exit(0));
else {
  console.error("usage: proba bootstrap|channels|dev|stop|status");
  process.exit(1);
}
