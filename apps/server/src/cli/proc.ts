/**
 * Process helpers for the nodes and database Proba runs locally.
 * Processes are tracked by PID files under .data/ and only ever stopped by PID,
 * after checking the PID still belongs to our own binary and data directory.
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function commandOf(pid: number): string {
  try {
    return execFileSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}

export function readPid(pidFile: string): number | null {
  if (!existsSync(pidFile)) return null;
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

/** Start a detached process, log to logFile, record its PID. Refuses if our PID file points at a live process. */
export function startDetached(opts: {
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  pidFile: string;
  logFile: string;
  ownershipMarker: string;
}): number {
  const existing = readPid(opts.pidFile);
  if (existing && pidAlive(existing) && commandOf(existing).includes(opts.ownershipMarker)) {
    return existing;
  }
  mkdirSync(path.dirname(opts.logFile), { recursive: true });
  const out = openSync(opts.logFile, "a");
  const child = spawn(opts.command, opts.args, {
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env },
    detached: true,
    stdio: ["ignore", out, out],
  });
  child.unref();
  if (!child.pid) throw new Error(`failed to start ${opts.command}`);
  writeFileSync(opts.pidFile, `${child.pid}\n`);
  return child.pid;
}

/** Stop a process we started, verified by PID file and ownership marker in its command line. */
export async function stopOwned(pidFile: string, ownershipMarker: string, signal: NodeJS.Signals = "SIGTERM"): Promise<boolean> {
  const pid = readPid(pidFile);
  if (!pid || !pidAlive(pid)) {
    rmSync(pidFile, { force: true });
    return false;
  }
  if (!commandOf(pid).includes(ownershipMarker)) {
    throw new Error(`PID ${pid} in ${pidFile} is not ours (marker ${ownershipMarker} not in its command); refusing to stop it`);
  }
  process.kill(pid, signal);
  for (let i = 0; i < 100 && pidAlive(pid); i++) await new Promise((r) => setTimeout(r, 200));
  rmSync(pidFile, { force: true });
  return true;
}
