/**
 * The Google Play run: a new personal developer account needs at least 12 testers who stay opted in to a closed test for 14
 * days in a row before Google lets the app into production (support.google.com/googleplay/android-developer/answer/14151465).
 *
 * A tester gives the Google account they use on their phone, the builder adds it to the test's email list, the tester opts
 * in, installs the app and opens it once a day. Whoever stops coming is replaced, and a replacement starts at day one.
 *
 * On the demo clock a Play pass stays what it was: a daily open with a demo attestation, over in minutes.
 */
import { z } from "zod";
import type { TemplateId } from "./templates.js";

/** What Google asks for. */
export const PLAY_TESTERS = 12;
export const PLAY_DAYS = 14;
/** New testers can join for this long; everybody who joined in time finishes their own 14 days. */
export const PLAY_JOIN_DAYS = 28;
/** A place without a Google account goes to the next tester after this long. */
export const PLAY_EMAIL_S = 86_400;
/** Added to the test: this long to opt in and hand in the first step. */
export const PLAY_OPT_IN_S = 2 * 86_400;
/** In the test: after this long without a hand-in, somebody else can have the place. */
export const PLAY_AWAY_S = 3 * 86_400;
/** After the last day to join, an unanswered tester or a finished run keeps the campaign open this long, so the builder can act. */
export const PLAY_LAST_CALL_S = 3 * 86_400;

const DAY_MS = 86_400_000;

export const isPlayRun = (c: { template: TemplateId; demo: boolean }): boolean => c.template === "play_pass" && !c.demo;

// ---------- The test's link ----------

const PACKAGE = String.raw`[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+`;
const OPT_IN_RE = new RegExp(String.raw`^https://play\.google\.com/apps/testing/(${PACKAGE})/?(?:[?#].*)?$`, "i");

export const playPackage = (url: string): string | null => OPT_IN_RE.exec(url.trim())?.[1] ?? null;
export const playOptInLink = (pkg: string): string => `https://play.google.com/apps/testing/${pkg}`;

/** The opt-in link of the same app, when somebody pasted the address of its store page. */
export function optInFromStoreLink(url: string): string | null {
  try {
    const u = new URL(url.trim());
    const id = u.hostname === "play.google.com" && u.pathname.startsWith("/store/apps/details") ? u.searchParams.get("id") : null;
    return id && new RegExp(`^${PACKAGE}$`, "i").test(id) ? playOptInLink(id) : null;
  } catch {
    return null;
  }
}

/** Why this is not the link testers of a closed test join with; null when it is. */
export function playLinkProblem(url: string): string | null {
  if (playPackage(url)) return null;
  const fixed = optInFromStoreLink(url);
  if (fixed) return `That is the app's store page. Testers join a closed test at ${fixed}`;
  if (/^https:\/\/play\.google\.com\/apps\/internaltest\//i.test(url.trim())) return "That is an internal test, and Google does not count those. Make a closed test in Play Console and copy its link.";
  return "Copy the test's web link from Play Console (Closed testing, Testers). It starts with https://play.google.com/apps/testing/";
}

// ---------- Google accounts ----------

export const PlayEmailBody = z.object({ email: z.string().trim().toLowerCase().max(254).email("Write the whole address, such as name@gmail.com.") });
export type PlayEmailBody = z.infer<typeof PlayEmailBody>;

/** One account, however it is written: Gmail ignores dots and everything after a plus. */
export function sameGoogleAccount(email: string): string {
  const [name = "", host = ""] = email.trim().toLowerCase().split("@");
  if (host !== "gmail.com" && host !== "googlemail.com") return `${name}@${host}`;
  return `${name.split("+")[0]!.replace(/\./g, "")}@gmail.com`;
}

/**
 * Which testers the builder has added to the test's list; `added: false` takes it back. `emailAt` names the address the
 * builder saw: one the tester has corrected since is not taken for added.
 */
export const PlayAddedBody = z.object({ testers: z.array(z.object({ testerId: z.string().uuid(), emailAt: z.string().datetime() })).min(1).max(500), added: z.boolean().default(true) });
export type PlayAddedBody = z.infer<typeof PlayAddedBody>;

export const ApproveManyBody = z.object({ submissionIds: z.array(z.string().uuid()).min(1).max(100) });
/** Those that were decided in the meantime are left as they are. */
export interface ApproveManyDto {
  approved: number;
  skipped: number;
}

/**
 * Google's list as a file: one address per line. Uploading a list replaces the one that is there, so this is always everybody.
 */
export const playCsv = (emails: string[]): string => emails.map((e) => `${e}\n`).join("");

// ---------- Where a tester stands ----------

/** All times in milliseconds. */
export interface PlayFacts {
  /** When the place was taken. */
  since: number;
  emailAt: number | null;
  addedAt: number | null;
  /** The first and the last hand-in that was not rejected for good. The first shows that the tester has opted in. */
  firstAt: number | null;
  lastAt: number | null;
  /** The end of the tester's last day, once the daily step has begun. */
  runEndsAt: number | null;
  /** The end of the last pause: time nobody could use does not count against anybody. */
  resumedAt: number | null;
}

/**
 * needs_email: the tester has to give their Google account. to_add: the builder has to add it to the test. invited: the
 * tester has to opt in and open the app. testing: day by day. done: their 14 days are over.
 */
export const PLAY_STATES = ["needs_email", "to_add", "invited", "testing", "done"] as const;
export type PlayState = (typeof PLAY_STATES)[number];

export interface PlayStanding {
  state: PlayState;
  /** When the place can go to somebody else if nothing happens; null while it is the builder's turn, or theirs for good. */
  keptUntil: number | null;
  /** Days in the test as Google counts them, the running one included. 0 before opting in. */
  day: number;
}

export function playStanding(f: PlayFacts, now: number): PlayStanding {
  const from = (at: number, allowS: number) => Math.max(at, f.resumedAt ?? 0) + allowS * 1000;
  if (f.firstAt !== null) {
    const day = Math.floor(Math.max(0, now - f.firstAt) / DAY_MS) + 1;
    const until = from(f.lastAt ?? f.firstAt, PLAY_AWAY_S);
    // Somebody who came until the end has nothing left to miss.
    if (f.runEndsAt !== null && until >= f.runEndsAt) return { state: now >= f.runEndsAt ? "done" : "testing", keptUntil: null, day };
    return { state: "testing", keptUntil: until, day };
  }
  if (f.addedAt !== null) return { state: "invited", keptUntil: from(f.addedAt, PLAY_OPT_IN_S), day: 0 };
  if (f.emailAt !== null) return { state: "to_add", keptUntil: null, day: 0 };
  return { state: "needs_email", keptUntil: from(f.since, PLAY_EMAIL_S), day: 0 };
}

/** After the last day to join: whether this tester still keeps the campaign open. */
export function playHoldsOpen(f: PlayFacts, now: number): boolean {
  const s = playStanding(f, now);
  if (s.state === "done") return now < f.runEndsAt! + PLAY_LAST_CALL_S * 1000;
  if (s.state === "to_add") return now < f.emailAt! + PLAY_LAST_CALL_S * 1000;
  return s.keptUntil === null || now < s.keptUntil;
}

/** When the 12th tester has been in the test for 14 days, if nobody leaves. Null with fewer than 12 in it. */
export function playReadyAt(firstHandIns: number[]): number | null {
  const twelfth = [...firstHandIns].sort((a, b) => a - b)[PLAY_TESTERS - 1];
  return twelfth === undefined ? null : twelfth + PLAY_DAYS * DAY_MS;
}

/** Testers in the test for 14 days in a row now. */
export const playDaysDone = (firstHandIns: number[], now: number): number => firstHandIns.filter((at) => now - at >= PLAY_DAYS * DAY_MS).length;

/** What a tester's whole run costs, and what is still open of it. */
export interface PlayMoneyDto {
  /** One tester from day one to the bonus. */
  perRunShannons: string;
  /** What everybody in the campaign can still earn. */
  owedShannons: string;
  /** Free places the locked budget pays for right now. */
  covers: number;
  /** Free places by number. */
  open: number;
  /** What is missing to pay for everybody in it and to fill all free places, and no tranche was asked for yet. */
  missingShannons: string;
  /** What is missing too, but a tranche that waits for the builder's wallet covers it. */
  waitingShannons: string;
}

/** GET /api/campaigns/:id/play, for the campaign's builder. Operators get no addresses. */
export interface PlayTesterDto {
  testerId: string;
  tester: string;
  displayName: string;
  email: string | null;
  state: PlayState;
  /** left: their place went to somebody else. away: nobody has taken it yet. */
  place: "held" | "away" | "left";
  /** The builder takes nothing new from them. */
  blocked: boolean;
  /** Their first step was refused for good, so their days cannot begin. */
  shut: boolean;
  joinedAt: string;
  emailAt: string | null;
  addedAt: string | null;
  optedInAt: string | null;
  lastAt: string | null;
  keptUntil: string | null;
  day: number;
  /** Daily opens handed in and not rejected. */
  opens: number;
}

export interface PlayRunDto {
  testers: PlayTesterDto[];
  /** In the test now. */
  inTest: number;
  /** In the test for 14 days in a row. */
  finished: number;
  readyAt: string | null;
  joinUntil: string | null;
  money: PlayMoneyDto;
  /** Decided and undecided hand-ins, for the answers Google asks for. */
  facts: { opens: number; notes: number; optedIn: number };
}

/** Why somebody whose place is gone cannot start again: they stopped coming, or their first step was refused. */
export type PlayOver = "away" | "refused";

/** The viewer's own way through a Play run, on their tasks page. */
export interface PlayPlaceDto {
  state: PlayState;
  /** Their own address, as they gave it. */
  email: string | null;
  canChangeEmail: boolean;
  keptUntil: string | null;
  /** Their first step was refused for good, so no day can begin. */
  shut: boolean;
  link: string;
}
