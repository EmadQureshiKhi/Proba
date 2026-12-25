/** Row-to-DTO mappers. Every bigint leaves as a decimal string and every numeric as a number. */
import { isSampleMerchant } from "./sample-merchant.js";
import { RESUME_MIN_S, publicProofs, toHex, type BudgetDto, type CampaignDto, type ClaimDto, type StepDto, type TrancheDto } from "@proba/shared";
import type { AppConfirmation, Campaign, Claim, StepDef, Tranche } from "../db/types.js";
import type { Budget } from "./budget.js";
import { campaignDays } from "./clock.js";
import { confirmationDto } from "./confirmations.js";
import { pauseEndsAt } from "./pause.js";

/** `forBuilder` adds what only the campaign's builder and operators may see: accepted answers and codes. */
export function stepDto(s: StepDef, opts: { forBuilder?: boolean } = {}): StepDto {
  return {
    id: s.id,
    position: s.position,
    kind: s.kind,
    title: s.title,
    instructions: s.instructions,
    priceUsd: Number(s.builder_price_usd),
    payoutShannons: s.tester_payout_shannons.toString(),
    maxPerTester: s.max_per_tester,
    reviewer: s.reviewer,
    disputeRule: s.dispute_rule,
    timeoutS: s.timeout_s,
    minDurationS: s.min_duration_s,
    maxDurationS: s.max_duration_s,
    proofs: s.proofs ? (opts.forBuilder ? s.proofs : publicProofs(s.proofs)) : null,
    doneRule: s.done_rule,
    claimWindowS: s.claim_window_s,
    device: s.device,
    daily: s.kind === "daily_open" || s.daily,
  };
}

export function campaignDto(c: Campaign, steps: StepDef[], opts: { forBuilder?: boolean } = {}): CampaignDto {
  return {
    id: c.id,
    slug: c.slug,
    template: c.template,
    title: c.title,
    appUrl: c.app_url,
    appNodePubkey: c.app_node_pubkey,
    status: c.status,
    ckbUsdRate: Number(c.ckb_usd_rate),
    testerCap: c.tester_cap,
    clockSpeed: c.clock_speed,
    demo: c.demo,
    minApproved: c.min_approved,
    sampleMerchant: isSampleMerchant(c.app_node_pubkey),
    practice: c.standing_key !== null,
    steps: [...steps].sort((a, b) => a.position - b.position).map((s) => stepDto(s, opts)),
    createdAt: c.created_at.toISOString(),
    publishedAt: c.published_at?.toISOString() ?? null,
    closedAt: c.closed_at?.toISOString() ?? null,
    durationDays: campaignDays(c),
    closesAt: c.auto_end ? (c.closes_at?.toISOString() ?? null) : null,
    stopped: c.stopped_at ? { at: c.stopped_at.toISOString(), note: c.stopped_note ?? "" } : null,
    pause: c.paused_at ? { since: c.paused_at.toISOString(), note: c.pause_note, endsAt: pauseEndsAt(c.paused_at).toISOString() } : null,
  };
}

export function trancheDto(t: Tranche): TrancheDto {
  return {
    id: t.id,
    idx: t.idx,
    amountShannons: t.amount_shannons.toString(),
    status: t.status,
    invoice: t.invoice,
    paymentHash: t.payment_hash,
    tlcExpiryAt: t.tlc_expiry_at?.toISOString() ?? null,
    settleDeadlineAt: t.settle_deadline_at?.toISOString() ?? null,
    channelClosed: t.channel_closed_at !== null,
    sendParams: t.invoice && t.status === "requested" ? { invoice: t.invoice, tlc_expiry_limit: toHex(t.tlc_expiry_limit_ms) } : null,
  };
}

const nonNegative = (v: bigint) => (v < 0n ? 0n : v).toString();

export function budgetDto(b: Budget): BudgetDto {
  return {
    lockedShannons: b.locked.toString(),
    settledShannons: b.settled.toString(),
    paidShannons: b.paid.toString(),
    reservedShannons: b.reserved.toString(),
    returnedShannons: b.returned.toString(),
    refundingShannons: b.refunding.toString(),
    availableShannons: nonNegative(b.available),
  };
}

export function claimDto(c: Claim, confirmed?: AppConfirmation): ClaimDto {
  return {
    id: c.id,
    stepId: c.step_def_id,
    occurrenceKey: c.occurrence_key,
    sessionCode: c.session_code,
    status: c.status,
    startedAt: c.started_at.toISOString(),
    reservedShannons: c.reserved_shannons.toString(),
    expiresAt: c.expires_at.toISOString(),
    wrongAnswers: c.wrong_answers,
    frozenLeftS: c.status === "active" && c.frozen_left_ms !== null ? Math.max(RESUME_MIN_S, Math.floor(c.frozen_left_ms / 1000)) : null,
    confirmation: confirmationDto(confirmed),
  };
}
