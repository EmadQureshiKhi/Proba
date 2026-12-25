/**
 * Fair places and steps: how long an unused place is kept, how many steps one tester holds at a time, how many accounts one
 * browser brings to a campaign, and what a builder sees about the testers of a campaign.
 */
import { z } from "zod";
import type { Network } from "./network.js";
import type { PlayOver } from "./play.js";

/** A place whose tester has handed in nothing is given away after this long without anything done. Real time. */
export const PLACE_IDLE_S = 86_400;
/** Steps one tester can have running at a time, over all campaigns. */
export const MAX_OPEN_STEPS = 3;
/** How often a step can be started without handing it in, before a day's wait. */
export const MAX_STARTS = 3;
/** The wait after that. Campaign time, so a demo campaign does not make anybody wait a day. */
export const START_AGAIN_S = 86_400;
/** Accounts one browser can bring to the same campaign. Testnet leaves room to try Proba with more than one. */
export const ACCOUNTS_PER_BROWSER: Record<Network, number> = { testnet: 3, mainnet: 1 };

export const BlockTesterBody = z.object({
  /** For the builder's own memory; the tester never sees it. */
  note: z.string().trim().max(300).optional(),
});

/** How a tester's decided steps went, over all campaigns but those of builders they share a browser with. */
export interface TrackRecordDto {
  approved: number;
  rejected: number;
  campaigns: number;
  since: string;
}

/** The approved steps a builder can ask new testers to have. 0: everybody can join. */
export const MIN_APPROVED = [0, 1, 3, 5, 10, 25] as const;
export const MinApproved = z.number().int().refine((n) => (MIN_APPROVED as readonly number[]).includes(n), `Choose one of ${MIN_APPROVED.join(", ")}.`);

/** Why this tester cannot join, in the same words everywhere; null when they can. */
export const tooFewApproved = (asked: number, have: number): string | null =>
  have >= asked ? null : `This builder asks for ${asked === 1 ? "an approved step" : `${asked} approved steps`} on Proba, and you have ${have === 0 ? "none yet" : `${have} so far`}. Campaigns open to everybody count towards it.`;

/** Hints, never proof: families, offices and phone networks share addresses, and people share computers. */
export interface TesterFlagsDto {
  /** Other testers of this campaign seen in the same browser. */
  sameBrowser: number;
  /** Other testers of this campaign who joined from the same network. */
  sameNetwork: number;
  /** The builder has signed in from this tester's browser. */
  ownBrowser: boolean;
}

/** GET /api/campaigns/:id/testers, for the builder: latest activity first. */
export interface CampaignTesterDto {
  testerId: string;
  /** The pseudonym the public report uses. */
  tester: string;
  displayName: string;
  country: string | null;
  joinedAt: string;
  lastAt: string;
  /** idle: nothing handed in, so the place goes to the next tester who wants it. released: it did. */
  place: "held" | "idle" | "released";
  submitted: number;
  inReview: number;
  approved: number;
  rejected: number;
  paid: number;
  paidShannons: string;
  flags: TesterFlagsDto;
  record: TrackRecordDto;
  blocked: { at: string; note: string | null } | null;
}

/** The viewer's own place in a campaign. */
export interface PlaceDto {
  /** blocked: this builder takes no new steps from them. released: it went to somebody else after a day without a step. */
  state: "held" | "released" | "blocked";
  /** Held with nothing handed in and no step running: when it can go to somebody else. */
  keptUntil: string | null;
  /** Released, and there is no coming back to this Play run, with the reason. */
  final?: PlayOver;
}

/** A campaign whose place this tester lost in the past week. */
export interface LostPlaceDto {
  campaignId: string;
  slug: string;
  title: string;
  at: string;
  slotsLeft: number;
  /** A Google Play run that cannot be started again, with the reason. */
  final?: PlayOver;
}
