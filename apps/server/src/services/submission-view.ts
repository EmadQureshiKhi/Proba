/** SubmissionDetailDto assembly for builders, testers and operators (never for public output). */
import type { PayoutDto, RejectReason, SubmissionDetailDto } from "@proba/shared";
import type { Db } from "../db/index.js";
import { payoutDto } from "../http/routes/me.js";

export function evidenceUrl(uploadId: string): string {
  return `/api/evidence/${uploadId}`;
}

const byId = <T extends { id: string }>(rows: T[]) => new Map(rows.map((r) => [r.id, r]));

/** Details for the given submission ids, in creation order. */
export async function submissionDetails(db: Db, ids: string[]): Promise<SubmissionDetailDto[]> {
  if (ids.length === 0) return [];
  const subs = await db.selectFrom("submission").selectAll().where("id", "in", ids).orderBy("created_at").orderBy("id").execute();
  const uniq = <T>(xs: T[]) => [...new Set(xs)];
  const stepIds = uniq(subs.map((s) => s.step_def_id));
  const claimIds = uniq(subs.map((s) => s.claim_id));
  const testerIds = uniq(subs.map((s) => s.tester_id));
  const uploadIds = uniq(subs.map((s) => s.evidence_upload_id).filter((x): x is string => x !== null));
  const [steps, claims, testers, uploads, payouts, appeals] = await Promise.all([
    db.selectFrom("step_def").selectAll().where("id", "in", stepIds).execute(),
    db.selectFrom("claim").selectAll().where("id", "in", claimIds).execute(),
    db.selectFrom("account").select(["id", "display_name"]).where("id", "in", testerIds).execute(),
    uploadIds.length ? db.selectFrom("evidence_upload").select(["id", "deleted_at", "deleted_reason"]).where("id", "in", uploadIds).execute() : Promise.resolve([]),
    db.selectFrom("payout").selectAll().where("submission_id", "in", ids).where("kind", "=", "base").execute(),
    db.selectFrom("appeal").selectAll().where("submission_id", "in", ids).execute(),
  ]);
  const stepMap = byId(steps);
  const claimMap = byId(claims);
  const testerMap = byId(testers);
  const uploadMap = byId(uploads);
  const payoutMap = new Map(payouts.map((p) => [p.submission_id!, p]));
  const appealMap = new Map(appeals.map((a) => [a.submission_id, a]));
  return subs.map((s) => {
    const step = stepMap.get(s.step_def_id)!;
    const claim = claimMap.get(s.claim_id)!;
    const upload = s.evidence_upload_id ? uploadMap.get(s.evidence_upload_id) : undefined;
    const payout = payoutMap.get(s.id);
    const appeal = appealMap.get(s.id);
    return {
      id: s.id,
      campaignId: s.campaign_id,
      stepId: s.step_def_id,
      stepKind: step.kind,
      stepTitle: step.title,
      occurrenceKey: claim.occurrence_key,
      testerId: s.tester_id,
      testerName: testerMap.get(s.tester_id)?.display_name ?? "",
      status: s.status,
      decidedBy: s.decided_by,
      reasonCode: (s.reason_code as RejectReason | null) ?? null,
      evidenceSha256: s.evidence_sha256,
      evidenceUrl: upload && !upload.deleted_at ? evidenceUrl(upload.id) : null,
      evidenceDeleted: upload?.deleted_at ? { at: upload.deleted_at.toISOString(), reason: upload.deleted_reason } : null,
      durationS: s.duration_s === null ? null : Number(s.duration_s),
      form: s.form,
      sessionCode: claim.session_code,
      reviewDueAt: s.review_due_at?.toISOString() ?? null,
      createdAt: s.created_at.toISOString(),
      decidedAt: s.decided_at?.toISOString() ?? null,
      payout: payout ? (payoutDto(payout) as PayoutDto) : null,
      appeal: appeal ? { status: appeal.status, dueAt: appeal.due_at.toISOString(), route: appeal.route, note: appeal.note, decisionNote: appeal.decision_note } : null,
      decisionNote: s.decision_note,
      reproducesSubmissionId: step.kind === "reproduction" ? claim.occurrence_key : null,
    };
  });
}
