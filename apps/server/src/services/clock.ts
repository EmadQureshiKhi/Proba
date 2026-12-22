/**
 * Campaign time. A demo campaign runs on a labelled fast clock: one real second counts as
 * clock_speed campaign seconds, so every timeout, window and day length divides by clock_speed.
 * Services take `now` as a parameter so tests drive time without sleeping.
 */
import { APPEAL_FILE_S, CLAIM_WINDOW_S, TEMPLATES, type TemplateId } from "@proba/shared";

export type Now = () => Date;
export const systemNow: Now = () => new Date();

const DAY_S = 86_400;

/** Real milliseconds that `campaignSeconds` of campaign time take. */
export function realMs(clockSpeed: number, campaignSeconds: number): number {
  return Math.ceil((campaignSeconds * 1000) / Math.max(1, clockSpeed));
}

/** now + `campaignSeconds` of campaign time. */
export function afterCampaignSeconds(now: Date, clockSpeed: number, campaignSeconds: number): Date {
  return new Date(now.getTime() + realMs(clockSpeed, campaignSeconds));
}

/**
 * Things a person does at human speed (recording, uploading) never run on the fast demo clock:
 * these real-time floors apply whatever clock_speed is.
 */
export const CLAIM_REAL_FLOOR_MS = 30 * 60_000;
export const CLOSE_GRACE_REAL_FLOOR_MS = 10 * 60_000;

/**
 * How long a claim keeps its reservation: the step's own window (2 hours unless it sets one) of campaign time, but
 * never less than 30 real minutes, so a tester can record and upload even on a demo campaign.
 */
export function claimExpiry(now: Date, clockSpeed: number, windowS: number | null = null): Date {
  return new Date(now.getTime() + Math.max(realMs(clockSpeed, windowS ?? CLAIM_WINDOW_S), CLAIM_REAL_FLOOR_MS));
}

/** How many campaign days a campaign runs once published. */
export function campaignDays(c: { template: TemplateId; duration_days: number | null }): number {
  return c.duration_days ?? TEMPLATES[c.template].durationDays;
}

/** Grace in-progress claims get once a campaign starts closing: 2 hours of campaign time, at least 10 real minutes. */
export const CLOSE_GRACE_S = 2 * 3600;

export function closeGraceEnd(now: Date, clockSpeed: number): Date {
  return new Date(now.getTime() + Math.max(realMs(clockSpeed, CLOSE_GRACE_S), CLOSE_GRACE_REAL_FLOOR_MS));
}

/** Until when a rejected step's money and place wait for an appeal: a day, and never less than 10 real minutes. */
export function appealEnd(now: Date, clockSpeed: number): Date {
  return new Date(now.getTime() + Math.max(realMs(clockSpeed, APPEAL_FILE_S), CLOSE_GRACE_REAL_FLOOR_MS));
}

/** Recordings are deleted 30 real days after the campaign closes (never on the demo clock); hashes stay. */
export const EVIDENCE_RETENTION_S = 30 * DAY_S;

/** 1-based campaign day of `now`, counted from publication. */
export function campaignDay(publishedAt: Date, clockSpeed: number, now: Date): number {
  const elapsed = Math.max(0, now.getTime() - publishedAt.getTime());
  return Math.floor(elapsed / realMs(clockSpeed, DAY_S)) + 1;
}

/** Real instant campaign day `day` ends. */
export function campaignDayEnd(publishedAt: Date, clockSpeed: number, day: number): Date {
  return new Date(publishedAt.getTime() + day * realMs(clockSpeed, DAY_S));
}

export function closesAtFor(now: Date, clockSpeed: number, durationDays: number): Date {
  return afterCampaignSeconds(now, clockSpeed, durationDays * DAY_S);
}
