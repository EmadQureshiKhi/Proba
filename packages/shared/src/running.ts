/**
 * Running a campaign: pausing it, when it ends by itself, work handed in after the time ran out, and testers saying the
 * app does not work. Shared by the server, which decides, and the web app, which says the same rules in words.
 */
import { z } from "zod";

/** A paused campaign ends by itself after this long, so no budget and no tester waits for ever. Real time. */
export const PAUSE_MAX_S = 3 * 86_400;
/** What a tester gets at least once the campaign goes on, however little time was left. Real time. */
export const RESUME_MIN_S = 30 * 60;
/** How long after the time ran out finished work can still be handed in, for the builder to look at. Real time. */
export const LATE_WINDOW_S = 86_400;
/** The builder's time for late work on a step that has no review of its own. Campaign time. */
export const LATE_REVIEW_S = 24 * 3600;

export const PauseCampaignBody = z.object({
  /** Shown to testers. */
  note: z.string().trim().max(300).optional(),
});

/** What is wrong with the app, in the tester's words and one of these. */
export const PROBLEM_KINDS = ["cannot_open", "cannot_sign_in", "error", "payment", "other"] as const;
export type ProblemKind = (typeof PROBLEM_KINDS)[number];
export const PROBLEM_LABELS: Record<ProblemKind, string> = {
  cannot_open: "It does not open",
  cannot_sign_in: "I cannot sign up or sign in",
  error: "It shows an error or crashes",
  payment: "I cannot pay in it",
  other: "Something else",
};

export const ReportProblemBody = z.object({
  kind: z.enum(PROBLEM_KINDS),
  note: z.string().trim().min(5, "Say in a few words what happens.").max(500),
});
export type ReportProblemBody = z.infer<typeof ReportProblemBody>;

export const ResolveProblemsBody = z.object({
  /** Shown to the testers who reported it. */
  note: z.string().trim().max(300).optional(),
});

/** GET /api/campaigns/:id/problems, for the builder: newest first. */
export interface AppProblemDto {
  id: string;
  stepId: string;
  stepTitle: string;
  /** The pseudonym the public report uses. */
  tester: string;
  kind: ProblemKind;
  note: string;
  createdAt: string;
  resolvedAt: string | null;
}

/** The tester's own report on a step, in their task feed. */
export interface OwnProblemDto {
  kind: ProblemKind;
  note: string;
  createdAt: string;
  resolvedAt: string | null;
  /** The builder's answer. */
  answer: string | null;
}

/** GET /api/push/key: what the browser needs to subscribe; null where this server sends no notifications. */
export interface PushKeyDto {
  key: string | null;
}

/** POST /api/me/push: a browser's subscription, as PushSubscription.toJSON() gives it. */
export const PushSubscribeBody = z.object({
  endpoint: z.string().url().max(1000),
  keys: z.object({
    p256dh: z.string().regex(/^[A-Za-z0-9_-]{80,100}={0,2}$/),
    auth: z.string().regex(/^[A-Za-z0-9_-]{16,40}={0,2}$/),
  }),
});
export type PushSubscribeBody = z.infer<typeof PushSubscribeBody>;
export const PushUnsubscribeBody = z.object({ endpoint: z.string().max(1000) });

/** What the service worker gets and shows. */
export interface PushMessage {
  title: string;
  body: string;
  /** A path on this site, opened on a click. */
  url: string;
  /** A newer message with the same tag takes the place of the older one. */
  tag: string;
}
