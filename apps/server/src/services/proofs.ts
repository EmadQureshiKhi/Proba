/**
 * The proofs of a custom step: reading what a tester handed in, checking what a machine can check, and the single-use
 * codes. A payment and a missing or unusable file always stop a submission. A wrong written answer stops it where Proba
 * checks first (review "automatic" or "both"); where the builder alone decides, it is noted for them instead.
 */
import { sql } from "kysely";
import {
  MAX_WRONG_ANSWERS,
  answerProblem,
  customEvidenceSha256,
  lengthProblem,
  linkProblem,
  mentionsCode,
  normaliseAnswer,
  normalisePaymentProof,
  proofSummary,
  reviewModeOf,
  shannonsToCkb,
  type EvidencePart,
  type ProofCheck,
  type ProofConfig,
  type ProofOf,
  type SubmittedProof,
} from "@proba/shared";
import type { Ctx } from "../context.js";
import type { Db, Tx } from "../db/index.js";
import type { Campaign, Claim, ClaimStatus, EvidenceUpload, StepDef, StoredProof } from "../db/types.js";
import { ApiError, badRequest, conflict } from "../http/errors.js";
import { claimConfirmation } from "./confirmations.js";
import type { PaymentRules } from "./funding.js";
import { sameLook } from "./media.js";
import { isSampleMerchant } from "./sample-merchant.js";

/** Whether a step is done once a day: the built-in daily open, and custom steps marked daily. */
export const isDaily = (s: Pick<StepDef, "kind" | "daily">): boolean => s.kind === "daily_open" || s.daily;

export const stepProof = (step: Pick<StepDef, "proofs">, id: string): ProofConfig | undefined => step.proofs?.find((p) => p.id === id);

/** The payment a step asks for: a proof on custom steps and own-node payment steps, or the built-in rule (null). */
export function paymentProofOf(step: Pick<StepDef, "kind" | "proofs">): ProofOf<"payment"> | null | undefined {
  const p = step.proofs?.find((x): x is ProofOf<"payment"> => x.type === "payment");
  if (p) return p;
  return step.kind === "make_payment" ? null : undefined;
}

/** What an invoice must satisfy for this step and claim, beyond being the app's own. */
export function paymentRules(campaign: Campaign, claim: Pick<Claim, "session_code">, proof: ProofOf<"payment"> | null): PaymentRules {
  if (!proof) return {};
  return {
    // The sample shop binds its invoices to the claim id itself.
    ...(proof.requireCode && !isSampleMerchant(campaign.app_node_pubkey) ? { code: claim.session_code } : {}),
    ...(proof.minCkb ? { minShannons: BigInt(Math.round(proof.minCkb * 1e8)) } : {}),
  };
}

export interface HandedIn {
  evidenceSha256: string;
  stored: StoredProof[];
  uploadIds: string[];
  /** Hash of every file: each may count once on all of Proba. */
  fileHashes: string[];
  payment: { invoice: string; preimage: string; paymentHash: string } | null;
  /** Single-use codes to spend in the submission's transaction. */
  codes: Array<{ proofId: string; code: string }>;
  durationS: number | null;
}

/**
 * Take one try before an answer is compared, so answers sent at the same moment cannot all be compared on the same try. A
 * right answer gives it back.
 */
export async function takeTry(db: Db, claimId: string): Promise<void> {
  const r = await db.updateTable("claim").set({ wrong_answers: sql<number>`wrong_answers + 1` }).where("id", "=", claimId).where("wrong_answers", "<", MAX_WRONG_ANSWERS).executeTakeFirst();
  if (r.numUpdatedRows !== 1n) throw noTriesLeft();
}
const giveTryBack = (db: Db, claimId: string) => db.updateTable("claim").set({ wrong_answers: sql<number>`wrong_answers - 1` }).where("id", "=", claimId).execute();

/**
 * A wrong answer to a checked question, its try already taken, with the tries left. The last one ends the step for this
 * tester and releases the claim, so its money goes back to the campaign at once.
 */
export async function refuseAnswer(db: Db, claimId: string, proof: Pick<ProofConfig, "id" | "label">, why: string): Promise<never> {
  const over = sql<boolean>`status = 'active' AND wrong_answers >= ${MAX_WRONG_ANSWERS}`;
  const { wrong_answers } = await db
    .updateTable("claim")
    .set({
      status: sql<ClaimStatus>`CASE WHEN ${over} THEN 'released' ELSE status END`,
      // Nothing runs any more, so nothing waits for its time to run out.
      expires_at: sql<Date>`CASE WHEN ${over} THEN least(expires_at, now()) ELSE expires_at END`,
    })
    .where("id", "=", claimId)
    .returning("wrong_answers")
    .executeTakeFirstOrThrow();
  const left = MAX_WRONG_ANSWERS - wrong_answers;
  if (left <= 0) throw noTriesLeft();
  throw badRequest("wrong_answer", `${proof.label}: ${why} You have ${left} ${left === 1 ? "try" : "tries"} left.`, { proof: proof.id, triesLeft: left });
}

export const noTriesLeft = (): ApiError => conflict("no_tries", "You have used every try for this answer, so this step is closed for you.");

async function ownFiles(ctx: Ctx, claim: Claim, proof: ProofConfig, ids: string[]) {
  const rows = ids.length
    ? await ctx.db.selectFrom("evidence_upload").selectAll().where("id", "in", ids).where("claim_id", "=", claim.id).where("deleted_at", "is", null).execute()
    : [];
  const files = ids.map((id) => rows.find((r) => r.id === id && r.proof_id === proof.id));
  if (files.some((f) => !f)) throw badRequest("upload_not_found", `${proof.label}: upload the file for this step first.`, { proof: proof.id });
  return files.map((f) => f!);
}

/**
 * A picture handed in before and saved again has another hash but looks the same. Two people can honestly end on the same
 * screen, so this is only ever a note for the reviewer.
 */
async function copiedPictures(db: Db, claim: Claim, files: Array<Pick<EvidenceUpload, "look">>): Promise<string | null> {
  if (!files.some((f) => f.look)) return null;
  const { campaign_id, tester_id } = await db.selectFrom("enrollment").select(["campaign_id", "tester_id"]).where("id", "=", claim.enrollment_id).executeTakeFirstOrThrow();
  const earlier = await db
    .selectFrom("evidence_upload as u")
    .innerJoin("submission as s", "s.id", "u.submission_id")
    .select(["u.look", "s.tester_id"])
    .where("s.campaign_id", "=", campaign_id)
    .where("u.look", "is not", null)
    .orderBy("u.created_at", "desc")
    .limit(5000)
    .execute();
  const twins = earlier.filter((e) => files.some((f) => f.look && sameLook(f.look, e.look!)));
  if (!twins.length) return null;
  return twins.some((t) => t.tester_id !== tester_id) ? "Looks almost the same as a picture another tester handed in, so compare the two" : "Looks almost the same as a picture this tester handed in before";
}

/** Read and check every proof a custom step asks for. Remote calls only; the transaction re-checks what can race. */
export async function readProofs(ctx: Ctx, step: StepDef, campaign: Campaign, claim: Claim, handed: SubmittedProof[]): Promise<HandedIn> {
  const guessable = reviewModeOf(step.reviewer) !== "builder" && (step.proofs ?? []).some((p) => p.type === "text" && (p.format === "list" || p.format === "codes"));
  if (!guessable) return checkProofs(ctx, step, campaign, claim, handed);
  await takeTry(ctx.db, claim.id);
  let used = false;
  try {
    return await checkProofs(ctx, step, campaign, claim, handed);
  } catch (err) {
    used = err instanceof ApiError && (err.code === "wrong_answer" || err.code === "no_tries");
    throw err;
  } finally {
    if (!used) await giveTryBack(ctx.db, claim.id);
  }
}

async function checkProofs(ctx: Ctx, step: StepDef, campaign: Campaign, claim: Claim, handed: SubmittedProof[]): Promise<HandedIn> {
  const checksFirst = reviewModeOf(step.reviewer) !== "builder";
  const configs = step.proofs ?? [];
  const extra = handed.find((h) => !configs.some((p) => p.id === h.id));
  if (extra || new Set(handed.map((h) => h.id)).size !== handed.length) throw badRequest("proofs_mismatch", "This step's proofs changed. Reload the page and hand them in again.");
  const parts: EvidencePart[] = [];
  const out: Omit<HandedIn, "evidenceSha256"> = { stored: [], uploadIds: [], fileHashes: [], payment: null, codes: [], durationS: null };
  const wrong: Array<{ proof: ProofConfig; why: string }> = [];
  for (const p of configs) {
    const h = handed.find((x) => x.id === p.id);
    const missing = () => badRequest("proof_missing", `${p.label}: this proof is still missing (${proofSummary(p).toLowerCase()}).`, { proof: p.id });
    const checks: ProofCheck[] = [];
    if (!h) throw missing();
    switch (p.type) {
      case "recording": {
        if (h.uploadIds?.length !== 1) throw missing();
        const [file] = await ownFiles(ctx, claim, p, h.uploadIds);
        const seconds = file!.duration_s === null ? null : Number(file!.duration_s);
        const wrongLength = seconds === null ? "Proba could not read how long this recording is. Upload another one." : lengthProblem(seconds, p);
        if (seconds === null || wrongLength) throw badRequest("duration_out_of_range", `${p.label}: ${wrongLength}`, { proof: p.id, minS: p.minS, maxS: p.maxS, durationS: seconds });
        checks.push({ ok: true, note: `${Math.round(seconds)} seconds long` });
        out.durationS = (out.durationS ?? 0) + seconds;
        if (out.fileHashes.includes(file!.sha256)) throw badRequest("same_file_twice", `${p.label}: this is the same file as another proof. Each proof needs its own recording.`, { proof: p.id });
        out.uploadIds.push(file!.id);
        out.fileHashes.push(file!.sha256);
        parts.push({ id: p.id, type: "recording", sha256: [file!.sha256] });
        out.stored.push({ id: p.id, type: p.type, label: p.label, uploadIds: [file!.id], checks });
        break;
      }
      case "screenshot": {
        const ids = h.uploadIds ?? [];
        if (new Set(ids).size !== ids.length || ids.length < p.min) throw missing();
        if (ids.length > p.max) throw badRequest("too_many_files", `${p.label}: hand in ${p.max} at most.`, { proof: p.id });
        const files = await ownFiles(ctx, claim, p, ids);
        const hashes = files.map((f) => f.sha256);
        if (new Set([...out.fileHashes, ...hashes]).size !== out.fileHashes.length + hashes.length) throw badRequest("same_file_twice", `${p.label}: the same picture is here twice. Each one has to be different.`, { proof: p.id });
        checks.push({ ok: true, note: `${files.length} ${files.length === 1 ? "picture" : "pictures"}, saved without location or camera details` });
        const copied = await copiedPictures(ctx.db, claim, files);
        if (copied) checks.push({ ok: false, note: copied });
        out.uploadIds.push(...files.map((f) => f.id));
        out.fileHashes.push(...hashes);
        parts.push({ id: p.id, type: "screenshot", sha256: hashes });
        out.stored.push({ id: p.id, type: p.type, label: p.label, uploadIds: files.map((f) => f.id), checks });
        break;
      }
      case "text": {
        const value = h.text?.trim() ?? "";
        if (!value) throw missing();
        const why = answerProblem(p, value);
        if (value.length > 2000) throw badRequest("answer_too_long", `${p.label}: ${why}`, { proof: p.id });
        if (why && checksFirst) {
          // A typing slip is not a guess: only answers checked against the builder's list use up a try.
          if (p.format === "list" || p.format === "codes") wrong.push({ proof: p, why });
          else throw badRequest("wrong_format", `${p.label}: ${why}`, { proof: p.id });
        }
        if (why) checks.push({ ok: false, note: why });
        else if (p.format !== "free") checks.push({ ok: true, note: p.format === "codes" ? "One of your codes, used once" : p.format === "list" ? "One of the accepted answers" : "Has the right form" });
        if (p.format === "codes" && !why) out.codes.push({ proofId: p.id, code: normaliseAnswer(value) });
        parts.push({ id: p.id, type: "text", value });
        out.stored.push({ id: p.id, type: p.type, label: p.label, text: value, checks });
        break;
      }
      case "link": {
        const value = h.text?.trim() ?? "";
        const why = linkProblem(p, value);
        if (why) throw badRequest("wrong_format", `${p.label}: ${why}`, { proof: p.id });
        // Never fetched: a tester's link could point anywhere, including inside this network.
        checks.push({ ok: true, note: `A full web address${p.host ? ` on ${p.host}` : ""}; Proba did not open it` });
        parts.push({ id: p.id, type: "link", value });
        out.stored.push({ id: p.id, type: p.type, label: p.label, text: value, checks });
        break;
      }
      case "confirm": {
        const said = await claimConfirmation(ctx.db, claim.id);
        if (!said) throw badRequest("not_confirmed", `${p.label}: the app has not told Proba yet. Finish it in the app, opened from this step.`, { proof: p.id });
        const at = said.signed_at.toISOString();
        parts.push({ id: p.id, type: "confirm", event: said.event, at, signature: said.signature });
        checks.push({ ok: true, note: "Your app confirmed it with a signed message" });
        out.stored.push({ id: p.id, type: p.type, label: p.label, confirm: { event: said.event, at, note: said.note }, checks });
        break;
      }
      case "payment": {
        if (!ctx.paymentSteps) throw badRequest("payment_steps_unavailable", "Payment steps are not available on this server.");
        if (!h.payment) throw missing();
        const proof = normalisePaymentProof(h.payment);
        const rules = paymentRules(campaign, claim, p);
        const v = await ctx.paymentSteps.verifyProof(campaign, claim, proof, rules);
        if (!v.ok) throw badRequest("payment_not_verified", v.reason, { proof: p.id, why: v.code });
        out.payment = { ...proof, paymentHash: v.paymentHash.toLowerCase() };
        parts.push({ id: p.id, type: "payment", invoice: proof.invoice, preimage: proof.preimage });
        out.stored.push({ id: p.id, type: p.type, label: p.label, payment: paymentDetails(out.payment, v), checks: paymentChecks(claim, v, rules, isSampleMerchant(campaign.app_node_pubkey)) });
        break;
      }
    }
  }
  // One try is spent however many answers are wrong, and only once every other proof is in order.
  if (wrong.length) await refuseAnswer(ctx.db, claim.id, wrong[0]!.proof, wrong[0]!.why);
  return { ...out, evidenceSha256: await customEvidenceSha256(claim.id, parts) };
}

interface VerifiedPayment {
  amountShannons: bigint | null;
  description: string | null;
}

export function paymentDetails(p: { invoice: string; preimage: string; paymentHash: string }, v: VerifiedPayment): NonNullable<StoredProof["payment"]> {
  return { ...p, amountShannons: v.amountShannons?.toString() ?? null, description: v.description };
}

export function paymentChecks(claim: Pick<Claim, "session_code">, v: VerifiedPayment, rules: PaymentRules, sampleShop: boolean): ProofCheck[] {
  const tied = sampleShop || Boolean(rules.code) || (v.description !== null && mentionsCode(v.description, claim.session_code));
  return [
    { ok: true, note: `Paid to the app's node${v.amountShannons === null ? "" : `, ${shannonsToCkb(v.amountShannons)} CKB`}` },
    tied ? { ok: true, note: "Made for this tester's claim" } : { ok: false, note: "The invoice does not carry the tester's code, so check that this tester made the payment" },
  ];
}

/** Spend single-use codes for a submission. Returns the proofs whose code was already used. */
export async function spendCodes(tx: Tx, step: StepDef, submissionId: string, codes: HandedIn["codes"]): Promise<string[]> {
  const taken: string[] = [];
  // One order for every submission, so two that share codes cannot wait on each other.
  for (const c of [...codes].sort((a, b) => (a.code < b.code ? -1 : 1))) {
    const row = await tx
      .insertInto("step_code_used")
      .values({ step_def_id: step.id, code: c.code, submission_id: submissionId })
      .onConflict((oc) => oc.columns(["step_def_id", "code"]).doNothing())
      .returning("code")
      .executeTakeFirst();
    if (!row) taken.push(c.proofId);
  }
  return taken;
}
