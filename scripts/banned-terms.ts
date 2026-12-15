/**
 * Fail if any term from a private list appears in a tracked file, a tracked file name, a commit message or the
 * built web app. The list itself stays out of git (internal/ is ignored), so no tracked file ever names the terms.
 * Each line of the list is one term, matched on word boundaries, case-insensitive; a leading "=" makes it
 * case-sensitive and a trailing "*" matches it as a prefix. Lines starting with "#" are comments.
 * New files count before they are staged (untracked files that git does not ignore are scanned too).
 * Usage: tsx scripts/banned-terms.ts [list=internal/design-banned-terms.txt]
 * Exit code 0 when clean or when the list is absent (a fresh clone), 1 on any hit.
 */
import { execSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const listPath = path.resolve(ROOT, process.argv[2] ?? "internal/design-banned-terms.txt");

type Term = { line: number; re: RegExp; prefix: boolean };

export function loadTerms(file: string): Term[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .map((raw, i) => ({ line: i + 1, l: raw.trim() }))
    .filter(({ l }) => l && !l.startsWith("#"))
    .map(({ line, l }) => {
      const exact = l.startsWith("=");
      const prefix = l.endsWith("*");
      const word = l.slice(exact ? 1 : 0, prefix ? -1 : undefined).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return { line, prefix, re: new RegExp(`(?<![A-Za-z0-9])${word}${prefix ? "" : "(?![A-Za-z0-9])"}`, exact ? "" : "i") };
    });
}

const BINARY = /\.(webp|png|jpe?g|gif|ico|woff2?|ttf|webm|mp4|pdf|zip|gz)$/i;

/** A file's text: as is, or for a binary file only its runs of 8+ printable characters (where embedded text sits). */
function textOf(file: string): string {
  const raw = readFileSync(file).toString("latin1");
  return BINARY.test(file) ? (raw.match(/[\x20-\x7e]{8,}/g) ?? []).join("\n") : raw;
}

function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const p = path.join(dir, name);
    return statSync(p).isDirectory() ? filesUnder(p) : [p];
  });
}

export function scan(terms: Term[]): string[] {
  const hits: string[] = [];
  // Minified bundles are full of short names, so prefix terms (class-name prefixes) apply to our sources only.
  const test = (where: string, text: string, minified = false) => {
    for (const t of terms) if (!(minified && t.prefix) && t.re.test(text)) hits.push(`${where}: list line ${t.line}`);
  };
  const tracked = execSync("git ls-files --cached --others --exclude-standard", { cwd: ROOT, encoding: "utf8" }).split("\n").filter(Boolean);
  for (const f of tracked) {
    test(`file name ${f}`, f);
    const abs = path.join(ROOT, f);
    if (existsSync(abs) && statSync(abs).isFile()) test(f, textOf(abs));
  }
  test("commit messages", execSync("git log --format=%B", { cwd: ROOT, encoding: "utf8", maxBuffer: 64 << 20 }));
  // Source maps repeat our sources (scanned above) and third-party comments, so only the served files count.
  for (const f of filesUnder(path.join(ROOT, "apps/web/dist")).filter((f) => !f.endsWith(".map"))) test(path.relative(ROOT, f), textOf(f), true);
  return hits;
}

if (process.argv[1] === import.meta.filename) {
  if (!existsSync(listPath)) {
    console.log(`banned terms: no list at ${path.relative(ROOT, listPath)}, nothing to check`);
    process.exit(0);
  }
  const hits = scan(loadTerms(listPath));
  if (hits.length) {
    console.log(`banned terms: ${hits.length} hit(s)`);
    for (const h of hits) console.log(`  ${h}`);
    process.exit(1);
  }
  console.log("banned terms: clean (tracked and new files, file names, commit messages, built web app)");
}
