/** What testers found, on one page for the builder: bugs, written answers, notes, and moments the builder marked in recordings. */
import { z } from "zod";
import type { StepDto, SubmissionDto } from "./api.js";
import type { SubmissionDetailDto } from "./api-extra.js";

/** Marks one submission can have. */
export const MAX_MARKS = 50;
/** POST /api/submissions/:id/marks */
export const MarkBody = z.object({
  uploadId: z.string().uuid(),
  atS: z.number().min(0).max(3600),
  note: z.string().trim().min(1, "Say what happens there.").max(300),
});
export type MarkBody = z.infer<typeof MarkBody>;

/** A moment in a recording and what the builder wrote about it. Testers never see these. */
export interface MarkDto {
  id: string;
  submissionId: string;
  uploadId: string;
  atS: number;
  note: string;
  createdAt: string;
}

export const FINDING_KINDS = ["bug", "answer", "note", "mark"] as const;
export type FindingKind = (typeof FINDING_KINDS)[number];

export interface FindingDto {
  id: string;
  kind: FindingKind;
  submissionId: string;
  stepId: string;
  stepTitle: string;
  /** As on the public report, and the name the tester chose. */
  tester: string;
  testerName: string;
  status: SubmissionDto["status"];
  at: string;
  /** A bug's title, or the question an answer belongs to. */
  title: string | null;
  /** The answer, the note, or what the builder wrote about the moment. */
  text: string;
  bug?: { steps: string; expected: string; actual: string; device: string; severity: string; reproduced: number; notReproduced: number };
  mark?: { id: string; uploadId: string; atS: number };
  /** There is a recording of it to watch. */
  recording: boolean;
  evidenceSha256: string;
}
/** GET /api/campaigns/:id/findings, newest first */
export interface FindingsDto {
  findings: FindingDto[];
  /** Only the latest submissions were read, because there are very many. */
  cut: boolean;
}

type Sub = Pick<SubmissionDetailDto, "id" | "stepId" | "stepKind" | "stepTitle" | "testerId" | "testerName" | "status" | "form" | "proofs" | "evidenceUrl" | "evidenceSha256" | "createdAt" | "reproducesSubmissionId">;

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/** Rejected work is left out, except for the moments the builder marked in it. */
export function findingsOf(subs: Sub[], marks: MarkDto[], steps: Array<Pick<StepDto, "id" | "proofs">>, label: (testerId: string) => string): FindingDto[] {
  const proofs = new Map(steps.map((s) => [s.id, s.proofs]));
  const tries = subs.filter((s) => s.stepKind === "reproduction" && s.status !== "rejected");
  const out: FindingDto[] = [];
  for (const s of subs) {
    const base = {
      submissionId: s.id,
      stepId: s.stepId,
      stepTitle: s.stepTitle,
      tester: label(s.testerId),
      testerName: s.testerName,
      status: s.status,
      at: s.createdAt,
      recording: Boolean(s.evidenceUrl) || Boolean(s.proofs?.some((p) => p.type === "recording" && p.files?.some((f) => f.url))),
      evidenceSha256: s.evidenceSha256,
    };
    for (const m of marks) if (m.submissionId === s.id) out.push({ ...base, id: m.id, kind: "mark", title: null, text: m.note, at: m.createdAt, mark: { id: m.id, uploadId: m.uploadId, atS: m.atS } });
    if (s.status === "rejected") continue;
    const f = s.form as Record<string, unknown>;
    if (s.stepKind === "bug_report" && str(f.title)) {
      const mine = tries.filter((t) => t.reproducesSubmissionId === s.id).map((t) => t.form.reproduced === true);
      out.push({
        ...base,
        id: `${s.id}:bug`,
        kind: "bug",
        title: str(f.title),
        text: str(f.actual),
        bug: { steps: str(f.steps), expected: str(f.expected), actual: str(f.actual), device: str(f.device), severity: str(f.severity) || "medium", reproduced: mine.filter(Boolean).length, notReproduced: mine.filter((x) => !x).length },
      });
    }
    // Checked answers, codes and account names prove a step; only free answers say something about the app.
    const asked = proofs.get(s.stepId);
    for (const p of s.proofs ?? []) {
      const q = asked?.find((x) => x.id === p.id);
      if (p.type === "text" && q?.type === "text" && q.format === "free" && str(p.text)) out.push({ ...base, id: `${s.id}:${p.id}`, kind: "answer", title: p.label, text: str(p.text) });
    }
    const note = str(f.note) || str(f.notes);
    if (note) out.push({ ...base, id: `${s.id}:note`, kind: "note", title: null, text: note });
  }
  return out.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : a.id.localeCompare(b.id)));
}
