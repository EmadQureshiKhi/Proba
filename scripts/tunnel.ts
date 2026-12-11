/**
 * Temporary public HTTPS for phone tests, ONLY after the team approves public exposure.
 * Starts two Cloudflare quick tunnels (no account): one for the app (built SPA + API on 42001) and one for the
 * hub's WebSocket P2P port (42021), then prints the env to restart the API with.
 * Quick-tunnel hostnames change on every run, and passkeys and browser wallets are bound to the hostname,
 * so use this for a one-off phone check, not for judges.
 *
 *   pnpm tunnel
 */
import { spawn } from "node:child_process";

function quickTunnel(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn("cloudflared", ["tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${port}`], { stdio: ["ignore", "pipe", "pipe"] });
    const onData = (d: Buffer) => {
      const m = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(d.toString());
      if (m) resolve(m[0]);
    };
    p.stdout.on("data", onData);
    p.stderr.on("data", onData);
    p.on("exit", (code) => reject(new Error(`cloudflared exited with ${code}`)));
    console.log(`cloudflared pid ${p.pid} -> 127.0.0.1:${port}`);
  });
}

const app = await quickTunnel(42001);
const hub = await quickTunnel(42021);
const hubHost = new URL(hub).hostname;
console.log(`\napp: ${app}\nhub: wss://${hubHost}\n`);
console.log("Restart the API with:");
console.log(`  PUBLIC_ORIGIN=${app} PUBLIC_ORIGINS_EXTRA=${app} HUB_PUBLIC_WS=/dns4/${hubHost}/tcp/443/wss PROBA_STATIC_DIR=$(pwd)/apps/web/dist pnpm --filter @proba/server start`);
console.log("Ctrl-C here closes both tunnels.");
