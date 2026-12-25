/**
 * The local address our fnn nodes use for the CKB chain; see `ckb/relay.ts`.
 *
 *   tsx src/cli/ckb-relay.ts run      in the foreground (systemd)
 *   tsx src/cli/ckb-relay.ts start    detached, PID file in .data/ckb-relay
 *   tsx src/cli/ckb-relay.ts stop
 *   tsx src/cli/ckb-relay.ts status   which public node is in use, and how each one is
 *
 * The nodes use it when their config was written with PROBA_CKB_RELAY=1 (`fnn.ts config <role>`). PROBA_CKB_NODES names
 * other CKB nodes than the two public ones, comma-separated.
 */
import { createServer, type IncomingMessage } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CkbRelay, relayUrl } from "../ckb/relay.js";
import { cliNetwork } from "../ckb/l1.js";
import { NETWORK_DEFAULTS } from "../config/env.js";
import { DATA_DIR } from "../config/paths.js";
import { PORTS } from "../config/ports.js";
import { startDetached, stopOwned } from "./proc.js";

const LOOK_EVERY_MS = 15_000;
const MAX_BODY = 8 * 1024 * 1024;
const DIR = path.join(DATA_DIR, "ckb-relay");
const PID = path.join(DIR, "relay.pid");
const ME = fileURLToPath(import.meta.url);

async function read(req: IncomingMessage): Promise<string | null> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of req as AsyncIterable<Buffer>) {
    size += part.length;
    if (size > MAX_BODY) return null;
    parts.push(part);
  }
  return Buffer.concat(parts).toString("utf8");
}

async function run(): Promise<void> {
  const { ckbRpcUrl, ckbRpcBackup } = NETWORK_DEFAULTS[cliNetwork()];
  const named = (process.env.PROBA_CKB_NODES ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const say = (msg: string) => console.log(`${new Date().toISOString()} ${msg}`);
  const relay = new CkbRelay(named.length ? named : [ckbRpcUrl, ckbRpcBackup], say);
  const server = createServer((req, res) => {
    void (async () => {
      if (req.method === "GET") {
        const s = relay.status();
        return void res.writeHead(s.ok ? 200 : 503, { "content-type": "application/json" }).end(JSON.stringify(s));
      }
      const body = await read(req);
      if (body === null) return void res.writeHead(413).end();
      const a = await relay.handle(body);
      res.writeHead(a.status, { "content-type": a.status === 200 ? "application/json" : "text/plain" }).end(a.body);
    })().catch((err: unknown) => {
      say(`failed: ${(err as Error).message}`);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  // The nodes keep their connections; one that waits longer than they do is never closed under a request.
  server.keepAliveTimeout = 120_000;
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(PORTS.ckbRelay, "127.0.0.1", resolve));
  say(`relay on ${relayUrl()}`);
  const look = () => void relay.look().catch((err: unknown) => say(`look failed: ${(err as Error).message}`));
  look();
  const timer = setInterval(look, LOOK_EVERY_MS);
  const stop = () => {
    clearInterval(timer);
    server.close(() => process.exit(0));
    server.closeIdleConnections();
    setTimeout(() => process.exit(0), 5_000).unref();
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const cmd = process.argv[2];
  if (cmd === "run") await run();
  else if (cmd === "start") console.log(`relay pid ${startDetached({ command: process.execPath, args: ["--import", "tsx", ME, "run"], cwd: path.join(path.dirname(ME), "../.."), pidFile: PID, logFile: path.join(DIR, "relay.log"), ownershipMarker: ME })}`);
  else if (cmd === "stop") console.log((await stopOwned(PID, ME)) ? "relay stopped" : "relay was not running");
  else if (cmd === "status") console.log(JSON.stringify(await (await fetch(relayUrl())).json(), null, 2));
  else {
    console.error("usage: ckb-relay.ts run|start|stop|status");
    process.exitCode = 1;
  }
}
