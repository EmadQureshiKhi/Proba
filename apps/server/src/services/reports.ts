/**
 * The public campaign report: one row per submission with its decision, reason and payment receipt, and
 * the campaign's metrics. Testers appear only as stable per-campaign pseudonyms; no account id, name or
 * recording is ever part of it.
 */
import { FEE_RATE, type ReportDto, type ReportRowDto } from "@proba/shared";
import type { Db } from "../db/index.js";
import type { Campaign } from "../db/types.js";
import { campaignBudget } from "./budget.js";
import { campaignSteps } from "./campaigns.js";
import { sharedBrowser } from "./devices.js";
import { campaignDto } from "./dto.js";
import { testerLabels } from "./pseudonym.js";

export function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

const round = (n: number, d: number) => Math.round(n * 10 ** d) / 10 ** d;

export async function buildReport(db: Db, c: Campaign, now: Date): Promise<ReportDto> {
  const [steps, builder, subs, enrollments, payouts, appeals, rejections, budget, head, own] = await Promise.all([
    campaignSteps(db, c.id),
    db.selectFrom("account").select("display_name").where("id", "=", c.builder_id).executeTakeFirstOrThrow(),
    db.selectFrom("submission").selectAll().where("campaign_id", "=", c.id).orderBy("created_at").orderBy("id").execute(),
    db
      .selectFrom("enrollment")
      .innerJoin("account", "account.id", "enrollment.tester_id")
      .select(["enrollment.id", "enrollment.tester_id", "enrollment.ip_country", "enrollment.status", "account.country_declared"])
      .where("enrollment.campaign_id", "=", c.id)
      .execute(),
    db.selectFrom("payout").selectAll().where("campaign_id", "=", c.id).where("kind", "<>", "refund").execute(),
    db
      .selectFrom("appeal")
      .innerJoin("submission", "submission.id", "appeal.submission_id")
      .select(["appeal.submission_id", "appeal.status"])
      .where("submission.campaign_id", "=", c.id)
      .execute(),
    db.selectFrom("ledger_event").select(["ref_id", "data"]).where("campaign_id", "=", c.id).where("type", "=", "submission.rejected").orderBy("seq").execute(),
    campaignBudget(db, c.id),
    db.selectFrom("ledger_event").select(["seq", "hash"]).where("campaign_id", "=", c.id).orderBy("seq", "desc").limit(1).executeTakeFirst(),
    db.selectFrom("submission as s").select("s.tester_id").distinct().innerJoin("campaign as c", "c.id", "s.campaign_id").where("c.id", "=", c.id).where(sharedBrowser("c.builder_id", "s.tester_id")).execute(),
  ]);
  const stepMap = new Map(steps.map((s) => [s.id, s]));
  const enrollmentByTester = new Map(enrollments.map((e) => [e.tester_id, e]));
  const appealBySubmission = new Map(appeals.map((a) => [a.submission_id, a.status]));
  // The ledger keeps every rejection, so an appealed one keeps its reason after an appeal overturns it.
  const rejectedReason = new Map(rejections.map((e) => [e.ref_id, (e.data as { reason?: string } | null)?.reason ?? null]));
  const baseBySubmission = new Map(payouts.filter((p) => p.kind === "base" && p.submission_id).map((p) => [p.submission_id!, p]));
  const labels = testerLabels(c.id, new Set([...enrollments.map((e) => e.tester_id), ...subs.map((s) => s.tester_id)]));

  const rows: ReportRowDto[] = subs.map((s) => {
    const step = stepMap.get(s.step_def_id)!;
    const e = enrollmentByTester.get(s.tester_id);
    const p = baseBySubmission.get(s.id);
    const paid = p?.status === "paid";
    return {
      submissionId: s.id,
      stepTitle: step.title,
      stepKind: step.kind,
      tester: labels.get(s.tester_id)!,
      countryDeclared: e?.country_declared ?? null,
      countryByIp: e?.ip_country ?? null,
      status: s.status,
      reason: s.reason_code,
      appealOutcome: appealBySubmission.get(s.id) ?? null,
      appealedReason: appealBySubmission.has(s.id) ? (rejectedReason.get(s.id) ?? s.reason_code) : null,
      evidenceSha256: s.evidence_sha256,
      paymentHash: paid ? p.payment_hash : null,
      preimage: paid ? p.preimage : null,
      amountShannons: p ? p.amount_shannons.toString() : null,
      submittedAt: s.created_at.toISOString(),
      decidedAt: s.decided_at?.toISOString() ?? null,
      paidAt: paid ? (p.paid_at?.toISOString() ?? null) : null,
    };
  });

  const approved = subs.filter((s) => s.status === "approved");
  const rejectionsByReason: Record<string, number> = {};
  for (const s of subs) if (s.status === "rejected" && s.reason_code) rejectionsByReason[s.reason_code] = (rejectionsByReason[s.reason_code] ?? 0) + 1;
  const testersByCountry: Record<string, number> = {};
  for (const e of enrollments) if (e.status === "active") testersByCountry[e.country_declared ?? "unknown"] = (testersByCountry[e.country_declared ?? "unknown"] ?? 0) + 1;
  const payDelays = payouts.filter((p) => p.status === "paid" && p.paid_at).map((p) => (p.paid_at!.getTime() - p.approved_at.getTime()) / 1000);
  const costs = approved.map((s) => Number(stepMap.get(s.step_def_id)!.builder_price_usd) * (1 + FEE_RATE));
  const med = median(payDelays);

  return {
    campaign: { ...campaignDto(c, steps), builderName: builder.display_name },
    metrics: {
      submitted: subs.length,
      approved: approved.length,
      rejected: subs.filter((s) => s.status === "rejected").length,
      paid: rows.filter((r) => r.paidAt !== null).length,
      rejectionsByReason,
      medianApprovalToPaySeconds: med === null ? null : round(med, 2),
      costPerVerifiedStepUsd: costs.length ? round(costs.reduce((a, b) => a + b, 0) / costs.length, 4) : null,
      testersByCountry,
      trancheSummary: { locked: budget.locked.toString(), settled: budget.settled.toString(), returned: budget.returned.toString() },
      ownBrowserTesters: own.length,
    },
    rows,
    ledgerHead: head ? { seq: head.seq, hash: head.hash } : null,
    generatedAt: now.toISOString(),
  };
}

const CSV_COLUMNS: Array<keyof ReportRowDto> = [
  "submissionId",
  "stepTitle",
  "stepKind",
  "tester",
  "countryDeclared",
  "countryByIp",
  "status",
  "reason",
  "appealOutcome",
  "appealedReason",
  "evidenceSha256",
  "paymentHash",
  "preimage",
  "amountShannons",
  "submittedAt",
  "decidedAt",
  "paidAt",
];

/** RFC 4180 cell, with spreadsheet formula injection neutralised. */
function csvCell(v: string | null): string {
  if (v === null) return "";
  let s = v;
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function reportCsv(r: ReportDto): string {
  const lines = [CSV_COLUMNS.join(",")];
  for (const row of r.rows) lines.push(CSV_COLUMNS.map((k) => csvCell(row[k])).join(","));
  return `${lines.join("\r\n")}\r\n`;
}
