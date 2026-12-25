/** Findings: what testers wrote and what the builder marked in their recordings, on one page. For the campaign's builder alone. */
import { MAX_MARKS, findingsOf, type FindingsDto, type MarkBody, type MarkDto } from "@proba/shared";
import type { Db } from "../db/index.js";
import type { Campaign, RecordingMark } from "../db/types.js";
import { badRequest, conflict, notFound } from "../http/errors.js";
import { campaignSteps } from "./campaigns.js";
import { stepDto } from "./dto.js";
import { testerLabels } from "./pseudonym.js";
import { submissionDetails } from "./submission-view.js";

/** Submissions read for one page. */
const READ = 3000;

const markDto = (m: RecordingMark): MarkDto => ({ id: m.id, submissionId: m.submission_id, uploadId: m.upload_id, atS: Number(m.at_s), note: m.note, createdAt: m.created_at.toISOString() });

export async function campaignMarks(db: Db, campaignId: string): Promise<MarkDto[]> {
  return (await db.selectFrom("recording_mark").selectAll().where("campaign_id", "=", campaignId).orderBy("at_s").orderBy("id").execute()).map(markDto);
}

export async function addMark(db: Db, submissionId: string, body: MarkBody): Promise<MarkDto> {
  return db.transaction().execute(async (tx) => {
    // One at a time per submission, so the limit holds.
    const s = await tx.selectFrom("submission").select(["id", "campaign_id"]).where("id", "=", submissionId).forNoKeyUpdate().executeTakeFirst();
    if (!s) throw notFound("Submission not found");
    const up = await tx.selectFrom("evidence_upload").select(["id", "mime", "duration_s", "deleted_at"]).where("id", "=", body.uploadId).where("submission_id", "=", submissionId).executeTakeFirst();
    if (!up || !up.mime.startsWith("video/")) throw badRequest("no_recording", "This submission has no such recording.");
    if (up.deleted_at) throw conflict("recording_deleted", "This recording was deleted, so nothing can be marked in it any more.");
    // The player rounds the end up now and then.
    if (up.duration_s !== null && body.atS > Number(up.duration_s) + 1) throw badRequest("past_the_end", "The recording is shorter than that.");
    const n = await tx.selectFrom("recording_mark").select((e) => e.fn.countAll<string>().as("n")).where("submission_id", "=", submissionId).executeTakeFirstOrThrow();
    if (Number(n.n) >= MAX_MARKS) throw conflict("too_many_marks", `One submission can have ${MAX_MARKS} marked moments. Remove one first.`);
    const m = await tx
      .insertInto("recording_mark")
      .values({ campaign_id: s.campaign_id, submission_id: s.id, upload_id: up.id, at_s: String(Math.round(body.atS * 10) / 10), note: body.note })
      .returningAll()
      .executeTakeFirstOrThrow();
    return markDto(m);
  });
}

export async function removeMark(db: Db, submissionId: string, markId: string): Promise<void> {
  const r = await db.deleteFrom("recording_mark").where("id", "=", markId).where("submission_id", "=", submissionId).executeTakeFirst();
  if (!r.numDeletedRows) throw notFound("This moment is not marked any more");
}

export async function campaignFindings(db: Db, c: Campaign): Promise<FindingsDto> {
  const [steps, marks, rows] = await Promise.all([
    campaignSteps(db, c.id),
    campaignMarks(db, c.id),
    db.selectFrom("submission").select(["id", "tester_id"]).where("campaign_id", "=", c.id).orderBy("created_at", "desc").orderBy("id").limit(READ + 1).execute(),
  ]);
  const enrolled = await db.selectFrom("enrollment").select("tester_id").where("campaign_id", "=", c.id).execute();
  // The same names as on the public report, which lengthens the ones that would be alike.
  const labels = testerLabels(c.id, new Set([...enrolled, ...rows].map((r) => r.tester_id)));
  const subs = await submissionDetails(db, rows.slice(0, READ).map((r) => r.id));
  return { findings: findingsOf(subs, marks, steps.map((s) => stepDto(s)), (id) => labels.get(id)!), cut: rows.length > READ };
}
