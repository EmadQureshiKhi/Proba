/** SubmissionDetailDto assembly for builders, testers and operators (never for public output). */
import { LATE_REVIEW_S, type PayoutDto, type ProofFileDto, type RejectReason, type SubmissionDetailDto, type SubmittedProofDto } from "@proba/shared";
import type { Db } from "../db/index.js";
import type { EvidenceUpload, StoredProof } from "../db/types.js";
import { payoutDto } from "../http/routes/me.js";
import { appealRoute, disputeRuleOf } from "./review.js";

export function evidenceUrl(uploadId: string): string {
  return `/api/evidence/${uploadId}`;
}

/** What the reviewer's player gets: the copy made for browsers once there is one, else the file as handed in. */
const servedMime = (u: EvidenceUpload) => (u.copy_state === "ready" ? u.copy_mime! : u.mime);
const preparing = (u: EvidenceUpload) => !u.deleted_at && (u.copy_state === "remux" || u.copy_state === "convert");

function proofDto(p: StoredProof, uploads: Map<string, EvidenceUpload>): SubmittedProofDto {
  const { uploadIds, ...rest } = p;
  if (!uploadIds) return rest;
  const files = uploadIds.flatMap((id): ProofFileDto[] => {
    const u = uploads.get(id);
    if (!u) return [];
    return [
      {
        uploadId: u.id,
        url: u.deleted_at ? null : evidenceUrl(u.id),
        mime: servedMime(u),
        sha256: u.sha256,
        durationS: u.duration_s === null ? null : Number(u.duration_s),
        width: u.width,
        height: u.height,
        preparing: preparing(u),
        deleted: u.deleted_at ? { at: u.deleted_at.toISOString(), reason: u.deleted_reason } : null,
      },
    ];
  });
  return { ...rest, files };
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
  const [steps, claims, testers, uploads, payouts, appeals, campaigns] = await Promise.all([
    db.selectFrom("step_def").selectAll().where("id", "in", stepIds).execute(),
    db.selectFrom("claim").selectAll().where("id", "in", claimIds).execute(),
    db.selectFrom("account").select(["id", "display_name"]).where("id", "in", testerIds).execute(),
    db.selectFrom("evidence_upload").selectAll().where("submission_id", "in", ids).execute(),
    db.selectFrom("payout").selectAll().where("submission_id", "in", ids).where("kind", "=", "base").execute(),
    db.selectFrom("appeal").selectAll().where("submission_id", "in", ids).execute(),
    db.selectFrom("campaign").select(["id", "title", "status", "finalizing_at"]).where("id", "in", uniq(subs.map((s) => s.campaign_id))).execute(),
  ]);
  const titles = new Map(campaigns.map((c) => [c.id, c.title]));
  const open = new Set(campaigns.filter((c) => c.status !== "closed" && !c.finalizing_at).map((c) => c.id));
  const deleted = new Set(uploads.filter((u) => u.deleted_at).map((u) => u.submission_id));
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
    const disputeRule = disputeRuleOf(step.dispute_rule, s.late_by_s);
    const route = appealRoute(disputeRule);
    return {
      id: s.id,
      campaignId: s.campaign_id,
      campaignTitle: titles.get(s.campaign_id),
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
      evidenceUploadId: s.evidence_upload_id,
      evidenceDeleted: upload?.deleted_at ? { at: upload.deleted_at.toISOString(), reason: upload.deleted_reason } : null,
      evidencePreparing: upload ? preparing(upload) : false,
      durationS: s.duration_s === null ? null : Number(s.duration_s),
      form: s.form,
      sessionCode: claim.session_code,
      lateByS: s.late_by_s,
      reviewDueAt: s.review_due_at?.toISOString() ?? null,
      createdAt: s.created_at.toISOString(),
      decidedAt: s.decided_at?.toISOString() ?? null,
      payout: payout ? (payoutDto(payout) as PayoutDto) : null,
      appeal: appeal ? { status: appeal.status, dueAt: appeal.due_at.toISOString(), route: appeal.route, note: appeal.note, decisionNote: appeal.decision_note } : null,
      decisionNote: s.decision_note,
      appealUntil: s.appeal_until?.toISOString() ?? null,
      canAppeal: s.status === "rejected" && s.decided_by !== "automatic" && route !== null && !appeal && open.has(s.campaign_id) && !(route === "operator" && deleted.has(s.id)),
      proofs: s.proofs ? s.proofs.map((p) => proofDto(p, uploadMap)) : null,
      doneRule: step.done_rule,
      rules: { reviewer: s.late_by_s !== null ? "builder" : step.reviewer, disputeRule, timeoutS: step.timeout_s ?? (s.late_by_s !== null ? LATE_REVIEW_S : null) },
      reproducesSubmissionId: step.kind === "reproduction" ? claim.occurrence_key : null,
    };
  });
}
