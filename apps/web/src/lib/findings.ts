/**
 * Findings as GitHub issues and as one Markdown document. Testers wrote most of this text, so it is made harmless first:
 * it can notify nobody, link to no other issue, hide no link behind words and break no layout around it.
 */
import type { FindingDto } from "@proba/shared";
import { fmtDate, fmtTimer } from "./format";

/** GitHub refuses addresses past about 8,000 characters. */
export const MAX_ISSUE_URL = 7500;

const SEP = "\u200B";

/** A tester's words inside Markdown: read the same, but do nothing. */
export function quiet(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2060-\u2069]/g, "")
    .replace(/[<[]/g, "\\$&")
    .replace(/`{3,}|~{3,}/g, (m) => [...m].map((x) => `\\${x}`).join(""))
    .replace(/@(?=[A-Za-z0-9])/g, `@${SEP}`)
    .replace(/#(?=\d)/g, `#${SEP}`)
    .replace(/\b(GH)-(?=\d)/gi, `$1-${SEP}`)
    .replace(/^(\s{0,3})(#{1,6}\s|[-=]{2,}\s*$)/gm, "$1\\$2")
    .trim();
}
const line = (text: string) => text.replace(/\s+/g, " ").trim();
const short = (text: string, n: number) => (text.length > n ? `${text.slice(0, n - 1).trimEnd()}…` : text);

export const KIND_LABEL: Record<FindingDto["kind"], [one: string, many: string]> = {
  bug: ["Bug", "Bugs"],
  answer: ["Answer", "Answers"],
  note: ["Note", "Notes"],
  mark: ["Moment", "Moments"],
};

/** Opens the submission behind a finding in the review queue, at its moment. */
export function findingPath(campaignId: string, f: FindingDto): string {
  const q = new URLSearchParams({ s: f.submissionId });
  if (f.status === "approved" || f.status === "rejected") q.set("tab", "decided");
  if (f.mark) {
    q.set("f", f.mark.uploadId);
    q.set("t", String(f.mark.atS));
  }
  return `/build/${campaignId}/review?${q}`;
}

/** Plain text: GitHub shows a title as it is, and a mention in one tells nobody. */
export function issueTitle(f: FindingDto): string {
  const words = f.kind === "bug" ? f.title! : f.kind === "mark" ? f.text : `${f.stepTitle}: ${f.text}`;
  return short(line(words), 120);
}

export type Where = { campaignId: string; campaignTitle: string; origin: string };

export function issueBody(f: FindingDto, w: Where): string {
  const parts: string[] = [];
  if (f.bug) {
    parts.push(`### Steps to reproduce\n\n${quiet(f.bug.steps)}`, `### Expected\n\n${quiet(f.bug.expected)}`, `### What happens\n\n${quiet(f.bug.actual)}`);
    const facts = [`- Device and browser: ${quiet(line(f.bug.device))}`, `- Severity, as the tester sees it: ${quiet(f.bug.severity)}`];
    if (f.bug.reproduced) facts.push(`- Reproduced by ${f.bug.reproduced === 1 ? "another tester" : `${f.bug.reproduced} other testers`}`);
    if (f.bug.notReproduced) facts.push(`- Not reproduced by ${f.bug.notReproduced === 1 ? "another tester" : `${f.bug.notReproduced} other testers`}`);
    parts.push(facts.join("\n"));
  } else if (f.mark) parts.push(quiet(f.text), `At ${fmtTimer(f.mark.atS)} in the recording of the step "${quiet(line(f.stepTitle))}".`);
  else parts.push(f.title ? `**${quiet(line(f.title))}**` : `A note on the step "${quiet(line(f.stepTitle))}":`, quote(f.text));
  parts.push(
    [
      `Found by ${f.tester} in "${quiet(line(w.campaignTitle))}" on Proba, ${fmtDate(f.at)}.`,
      `${f.recording ? "Recording" : "Submission"} (opens for the campaign's builder): ${w.origin}${findingPath(w.campaignId, f)}`,
    ].join("\n"),
  );
  return parts.join("\n\n");
}
const quote = (text: string) =>
  quiet(text)
    .split("\n")
    .map((l) => `> ${l}`.trimEnd())
    .join("\n");

/** "owner/name" from what somebody pastes: the short form or any address of the repository. */
export function parseRepo(input: string): string | null {
  const m = /^(?:(?:https?:\/\/)?(?:www\.)?github\.com\/|git@github\.com:)?([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?(?:[/?#].*)?$/.exec(input.trim());
  return m && m[2] !== "." && m[2] !== ".." ? `${m[1]}/${m[2]}` : null;
}

/** The prefilled issue form. A text too long for an address is left out and has to be pasted. */
export function issueUrl(repo: string, f: FindingDto, w: Where): { url: string; paste: boolean } {
  const at = (body?: string) => `https://github.com/${repo}/issues/new?${new URLSearchParams({ title: issueTitle(f), ...(body ? { body } : {}) })}`;
  const full = at(issueBody(f, w));
  return full.length <= MAX_ISSUE_URL ? { url: full, paste: false } : { url: at(), paste: true };
}

/** Findings of one kind under their heading; answers under their question. */
export function groupAnswers(findings: FindingDto[]): Array<{ key: string; stepTitle: string; question: string; answers: FindingDto[] }> {
  const out = new Map<string, { key: string; stepTitle: string; question: string; answers: FindingDto[] }>();
  for (const f of findings) {
    if (f.kind !== "answer") continue;
    const key = f.id.split(":")[1]! + f.stepId;
    const g = out.get(key) ?? { key, stepTitle: f.stepTitle, question: f.title ?? "", answers: [] };
    g.answers.push(f);
    out.set(key, g);
  }
  return [...out.values()];
}

/** Everything shown, as one document. */
export function findingsMarkdown(findings: FindingDto[], w: Where, now = new Date()): string {
  const of = (k: FindingDto["kind"]) => findings.filter((f) => f.kind === k);
  const by = (f: FindingDto) => `${f.tester}, ${fmtDate(f.at)}${f.status === "pending_review" ? ", waiting for review" : f.status === "appealed" ? ", under appeal" : ""}`;
  const out = [`# Findings: ${quiet(line(w.campaignTitle))}`, `From Proba, ${fmtDate(now.toISOString())}.`];
  const bugs = of("bug");
  if (bugs.length) out.push(`## Bugs (${bugs.length})`, ...bugs.map((f) => `### ${quiet(line(f.title!))}\n\n${issueBody(f, w).replace(/^### /gm, "#### ")}`));
  const answers = groupAnswers(findings);
  if (answers.length) out.push(`## Answers (${of("answer").length})`, ...answers.map((g) => `### ${quiet(line(g.question))}\n\nStep: ${quiet(line(g.stepTitle))}\n\n${g.answers.map((f) => `${quote(f.text)}\n>\n> ${by(f)}`).join("\n\n")}`));
  const notes = of("note");
  if (notes.length) out.push(`## Notes (${notes.length})`, ...notes.map((f) => `${quote(f.text)}\n>\n> ${by(f)}, on "${quiet(line(f.stepTitle))}"`));
  const marks = of("mark");
  if (marks.length) out.push(`## Moments in recordings (${marks.length})`, marks.map((f) => `- ${fmtTimer(f.mark!.atS)}, ${f.tester}, "${quiet(line(f.stepTitle))}": ${quiet(line(f.text))} (${w.origin}${findingPath(w.campaignId, f)})`).join("\n"));
  return `${out.join("\n\n")}\n`;
}
