/**
 * A private PostgreSQL cluster for local development and tests, on Proba's port.
 * Uses the postgres binaries on PATH; data and socket live under .data/pg.
 *
 *   tsx src/cli/pg.ts start | stop | url
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { DATA_DIR } from "../config/paths.js";
import { PORTS } from "../config/ports.js";
import { pidAlive } from "./proc.js";

const PG_DIR = path.join(DATA_DIR, "pg");
const PG_DATA = path.join(PG_DIR, "data");
const PG_LOG = path.join(PG_DIR, "postgres.log");

export const LOCAL_DATABASE_URL = `postgres://proba@127.0.0.1:${PORTS.postgres}/proba`;

function running(): boolean {
  const pidFile = path.join(PG_DATA, "postmaster.pid");
  if (!existsSync(pidFile)) return false;
  try {
    const pid = Number(execFileSync("head", ["-1", pidFile], { encoding: "utf8" }).trim());
    return pidAlive(pid);
  } catch {
    return false;
  }
}

export function startPg(): void {
  mkdirSync(PG_DIR, { recursive: true });
  if (!existsSync(path.join(PG_DATA, "PG_VERSION"))) {
    execFileSync("initdb", ["-D", PG_DATA, "-U", "proba", "--auth=trust", "-E", "UTF8", "--no-locale"], { stdio: "ignore" });
  }
  if (!running()) {
    execFileSync(
      "pg_ctl",
      ["-D", PG_DATA, "-l", PG_LOG, "-w", "-o", `-p ${PORTS.postgres} -k ${PG_DIR} -c listen_addresses=127.0.0.1`, "start"],
      { stdio: "ignore" },
    );
  }
  const exists = execFileSync("psql", ["-h", "127.0.0.1", "-p", String(PORTS.postgres), "-U", "proba", "-d", "postgres", "-tAc", "SELECT 1 FROM pg_database WHERE datname='proba'"], { encoding: "utf8" }).trim();
  if (exists !== "1") {
    execFileSync("createdb", ["-h", "127.0.0.1", "-p", String(PORTS.postgres), "-U", "proba", "proba"]);
  }
}

export function stopPg(): void {
  if (running()) execFileSync("pg_ctl", ["-D", PG_DATA, "-m", "fast", "-w", "stop"], { stdio: "ignore" });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const cmd = process.argv[2];
  if (cmd === "start") {
    startPg();
    console.log(LOCAL_DATABASE_URL);
  } else if (cmd === "stop") stopPg();
  else console.log(LOCAL_DATABASE_URL);
}
