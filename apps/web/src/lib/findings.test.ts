import type { FindingDto } from "@proba/shared";
import { describe, expect, it } from "vitest";
import { MAX_ISSUE_URL, findingPath, findingsMarkdown, groupAnswers, issueBody, issueTitle, issueUrl, parseRepo, quiet } from "./findings";

const where = { campaignId: "c1", campaignTitle: "Harbor Pay", origin: "https://testnet.proba.fyi" };
const base: FindingDto = { id: "s1:bug", kind: "bug", submissionId: "s1", stepId: "st1", stepTitle: "Find a bug", tester: "Tester 3f9a", testerName: "Wanjiru K.", status: "approved", at: "2026-12-24T10:00:00.000Z", title: "Checkout freezes", text: "It freezes", recording: true, evidenceSha256: "ab" };
const bug: FindingDto = { ...base, bug: { steps: "1. Open the cart\n2. Tap pay twice", expected: "One payment", actual: "It freezes", device: "Pixel 7", severity: "high", reproduced: 1, notReproduced: 0 } };
const mark: FindingDto = { ...base, id: "m1", kind: "mark", title: null, text: "Taps the logo twice", mark: { id: "m1", uploadId: "u1", atS: 83.4 }, status: "pending_review" };
const answer: FindingDto = { ...base, id: "s2:p1", kind: "answer", title: "What was unclear?", text: "The fee.\n\nAnd the button." };

describe("a tester's words in an issue", () => {
  it("notify nobody, link nothing by themselves and hide no address", () => {
    expect(quiet("ask @torvalds, see #12 or GH-7")).toBe("ask @\u200Btorvalds, see #\u200B12 or GH-\u200B7");
    expect(quiet("![x](https://evil.example/a.png) [click](https://evil.example)")).toBe("!\\[x](https://evil.example/a.png) \\[click](https://evil.example)");
    expect(quiet("<img src=x> <!-- hidden")).toBe("\\<img src=x> \\<!-- hidden");
    expect(quiet("```\nnever closed")).toBe("\\`\\`\\`\nnever closed");
    expect(quiet("# Not a heading\nText\n---")).toBe("\\# Not a heading\nText\n\\---");
    expect(quiet("a\u202Eb\u0007c\r\nd")).toBe("abc\nd");
  });
  it("stay as written otherwise", () => {
    for (const s of ["1. Open the cart\n2. Tap `Pay`", "50% off * 2 = free?", "mail me at 5 pm", "C# and #hashtag", "- one\n- two"]) expect(quiet(s)).toBe(s);
  });
});

describe("an issue", () => {
  it("has the bug, how it was seen, and the way back, and never the tester's name", () => {
    const body = issueBody(bug, where);
    expect(body).toContain("### Steps to reproduce\n\n1. Open the cart\n2. Tap pay twice");
    expect(body).toContain("- Reproduced by another tester");
    expect(body).toContain("Found by Tester 3f9a in \"Harbor Pay\" on Proba");
    expect(body).toContain("https://testnet.proba.fyi/build/c1/review?s=s1&tab=decided");
    expect(body).not.toContain("Wanjiru");
    expect(issueTitle(bug)).toBe("Checkout freezes");
  });
  it("of a moment opens the recording there", () => {
    expect(findingPath("c1", mark)).toBe("/build/c1/review?s=s1&f=u1&t=83.4");
    expect(issueBody(mark, where)).toContain("At 1:23 in the recording");
  });
  it("of an answer quotes every line", () => {
    expect(issueBody(answer, where)).toContain("**What was unclear?**\n\n> The fee.\n>\n> And the button.");
    expect(issueTitle({ ...answer, text: "x".repeat(300) })).toHaveLength(120);
  });
  it("too long for an address is left to paste", () => {
    const ok = issueUrl("acme/app", bug, where);
    expect(ok.paste).toBe(false);
    expect(new URL(ok.url).searchParams.get("body")).toBe(issueBody(bug, where));
    const long = issueUrl("acme/app", { ...bug, bug: { ...bug.bug!, steps: "ä".repeat(3000) } }, where);
    expect([long.paste, long.url.length < MAX_ISSUE_URL, new URL(long.url).searchParams.has("body")]).toEqual([true, true, false]);
  });
});

it("finds the repository in what people paste", () => {
  for (const s of ["acme/app", " https://github.com/acme/app ", "github.com/acme/app/issues?q=1", "git@github.com:acme/app.git", "https://github.com/acme/app.git"]) expect(parseRepo(s)).toBe("acme/app");
  expect(parseRepo("acme/my.app_2")).toBe("acme/my.app_2");
  for (const s of ["", "acme", "https://gitlab.com/acme/app", "-a/app", "acme/..", "acme/app name", "javascript:alert(1)//a/b"]) expect(parseRepo(s)).toBeNull();
});

it("puts everything shown into one document, answers under their question", () => {
  const second = { ...answer, id: "s3:p1", submissionId: "s3", text: "Nothing", status: "pending_review" as const };
  expect(groupAnswers([answer, second, bug]).map((g) => [g.question, g.answers.length])).toEqual([["What was unclear?", 2]]);
  const md = findingsMarkdown([bug, answer, second, mark], where, new Date("2026-12-25T00:00:00Z"));
  expect(md.match(/^#+ .*/gm)).toEqual(["# Findings: Harbor Pay", "## Bugs (1)", "### Checkout freezes", "#### Steps to reproduce", "#### Expected", "#### What happens", "## Answers (2)", "### What was unclear?", "## Moments in recordings (1)"]);
  expect(md).toContain("> Nothing\n>\n> Tester 3f9a, 24 Dec 2026, waiting for review");
  expect(md).toContain("- 1:23, Tester 3f9a, \"Find a bug\": Taps the logo twice (https://");
});
