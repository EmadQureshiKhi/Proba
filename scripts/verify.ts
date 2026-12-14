/**
 * pnpm verify: every check the project promises, in one command.
 *  1. Typecheck every package.        2. Lint.        3. Unit and integration tests (server needs local Postgres).
 *  4. Production web build, and the mock layer must not ship in it.
 *  5. Claims in the README that can be checked mechanically.
 * Exits non-zero on the first failing group and prints a summary.
 */
import { execSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const results: Array<{ name: string; ok: boolean; detail?: string }> = [];

function step(name: string, cmd: string, cwd = ROOT): boolean {
  process.stdout.write(`- ${name} ... `);
  try {
    execSync(cmd, { cwd, stdio: "pipe", env: { ...process.env, NODE_OPTIONS: "--no-deprecation" } });
    console.log("ok");
    results.push({ name, ok: true });
    return true;
  } catch (err) {
    const out = `${(err as { stdout?: Buffer }).stdout ?? ""}${(err as { stderr?: Buffer }).stderr ?? ""}`;
    console.log("FAILED");
    console.log(out.split("\n").slice(-40).join("\n"));
    results.push({ name, ok: false, detail: out.slice(-2000) });
    return false;
  }
}

function check(name: string, ok: boolean, detail = ""): void {
  console.log(`- ${name} ... ${ok ? "ok" : `FAILED ${detail}`}`);
  results.push({ name, ok, detail });
}

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    if (["node_modules", "dist", ".data", ".git", ".claude", "screenshots", "test-results"].includes(e)) continue;
    const p = path.join(dir, e);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

console.log("Typecheck");
step("shared", "npx tsc -p packages/shared/tsconfig.json");
step("server", "npx tsc -p apps/server/tsconfig.json");
step("web", "npx tsc -p apps/web/tsconfig.json");

console.log("Lint");
step("eslint", "npx eslint .");

console.log("Tests");
if (existsSync(path.join(ROOT, "packages/shared/test"))) step("shared tests", "npx vitest run", path.join(ROOT, "packages/shared"));
step("server tests (Postgres on 42010)", "npx vitest run", path.join(ROOT, "apps/server"));
step("web tests", "npx vitest run --passWithNoTests", path.join(ROOT, "apps/web"));

console.log("Build");
if (step("web production build", "npx vite build", path.join(ROOT, "apps/web"))) {
  const assets = walk(path.join(ROOT, "apps/web/dist"));
  const leaked = assets.filter((f) => f.endsWith(".js") && /FakeWalletController|VITE_PROBA_MOCK|mockFixtures/.test(readFileSync(f, "utf8")));
  check("mock layer absent from production bundle", leaked.length === 0, leaked.join(", "));
}
// Reads the private list in internal/ when present; a fresh clone has none and passes.
step("banned terms (tracked files, commit messages, built app)", "npx tsx scripts/banned-terms.ts");

console.log("Claims");
const tracked = execSync("git ls-files", { cwd: ROOT, encoding: "utf8" }).split("\n").filter(Boolean);
check("no secrets or research tracked", !tracked.some((f) => /^keys\/|^\.env($|\.)(?!example)|^internal\/|^BRIEF\.md$|CLAUDE(\.local)?\.md$|^AGENTS\.md$|^\.claude\/|\.key$/.test(f)), tracked.filter((f) => /^keys\/|^internal\/|CLAUDE|^AGENTS\.md$|^\.claude\//.test(f)).join(", "));
const textFiles = tracked.filter((f) => /\.(ts|tsx|md|sql|css|html|json|yml|yaml)$/.test(f) && existsSync(path.join(ROOT, f)));
const emDash = textFiles.filter((f) => readFileSync(path.join(ROOT, f), "utf8").includes(String.fromCharCode(0x2014)));
check("no em dash in tracked text", emDash.length === 0, emDash.join(", "));
const portFile = readFileSync(path.join(ROOT, "apps/server/src/config/ports.ts"), "utf8");
// Each port is a base plus PROBA_PORT_OFFSET (0 for testnet, 50 for the mainnet stack beside it): both must fit.
const bases = [...portFile.matchAll(/:\s*(\d{5})(?:\s*\+\s*OFFSET)?,/g)].map((m) => Number(m[1]));
const ports = bases.flatMap((p) => [p, p + 50]);
check("every configured port is in 42000-42099 (both stacks)", bases.length > 0 && ports.every((p) => p >= 42000 && p <= 42099), ports.join(","));
const vite = readFileSync(path.join(ROOT, "apps/web/vite.config.ts"), "utf8");
check("web dev server sends COOP and COEP", vite.includes("Cross-Origin-Opener-Policy") && vite.includes("require-corp"));
const app = readFileSync(path.join(ROOT, "apps/server/src/http/app.ts"), "utf8");
check("API sends COOP and COEP on every response", app.includes("Cross-Origin-Embedder-Policy") && app.includes("onSend"));
const report = path.join(ROOT, ".data/killtest/report.json");
if (existsSync(report)) {
  const r = JSON.parse(readFileSync(report, "utf8")) as { verdict: string; exactlyOnce: { doubleSuccess: unknown[] } };
  check("latest kill test verdict is GO with no double payment", r.verdict === "GO" && r.exactlyOnce.doubleSuccess.length === 0);
} else {
  console.log("- kill test report ... skipped (run pnpm killtest against testnet to produce one)");
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
