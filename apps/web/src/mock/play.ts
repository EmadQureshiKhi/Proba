/** A Google Play run on the real clock, played by the mock with the shared rules. */
import {
  LATE_WINDOW_S,
  TEMPLATES,
  isPlayRun,
  playDaysDone,
  playHoldsOpen,
  playOptInLink,
  playPackage,
  playReadyAt,
  playStanding,
  sameGoogleAccount,
  usdToShannons,
  type PlayFacts,
  type PlayOver,
  type PlayPlaceDto,
  type PlayRunDto,
  type PlayStanding,
  type PlayTesterDto,
  type StepDto,
  type TaskBlockedReason,
} from "@proba/shared";
import { budgetOf, getDb, type MCampaign } from "./db";
import { isBlocked, joinedAt } from "./places";

const DAY_MS = 86_400_000;

/** The Google account a tester gave, and when the builder said it is on the test's list. */
export interface MPlayer {
  email: string;
  emailAt: string;
  addedAt: string | null;
}

const daily = (c: MCampaign): StepDto => c.steps.find((s) => s.daily)!;
const handedIn = (c: MCampaign, testerId: string) => getDb().submissions.filter((s) => s.campaignId === c.id && s.testerId === testerId && (s.status !== "rejected" || s.appealUntil));
const claimed = (c: MCampaign, testerId: string) => getDb().claims.filter((k) => k.campaignId === c.id && k.testerId === testerId);
const at = (iso: string | null | undefined) => (iso ? Date.parse(iso) : null);

/** Which of their days it is for a tester, and when it ends; day one until they have opened the app. */
export function playDay(c: MCampaign, testerId: string): { day: number; endsAt: number | null } {
  const first = claimed(c, testerId).filter((k) => k.stepId === daily(c).id).map((k) => Date.parse(k.startedAt ?? k.expiresAt));
  if (!first.length) return { day: 1, endsAt: null };
  const begun = Math.min(...first);
  const day = Math.floor((Date.now() - begun) / DAY_MS) + 1;
  return { day, endsAt: begun + day * DAY_MS };
}

function facts(c: MCampaign, testerId: string): PlayFacts {
  const p = c.players?.[testerId];
  const hands = handedIn(c, testerId).map((s) => Date.parse(s.createdAt));
  const { day, endsAt } = playDay(c, testerId);
  return {
    since: Date.parse(joinedAt(c, testerId)),
    emailAt: at(p?.emailAt),
    addedAt: at(p?.addedAt),
    firstAt: hands.length ? Math.min(...hands) : null,
    lastAt: hands.length ? Math.max(...hands) : null,
    runEndsAt: endsAt === null ? null : endsAt + (daily(c).maxPerTester - day) * DAY_MS,
    resumedAt: c.pause ? Date.now() : (c.problems ?? []).filter((x) => x.testerId === testerId && x.resolvedAt).reduce<number | null>((m, x) => Math.max(m ?? 0, Date.parse(x.resolvedAt!)), null),
  };
}
export const standingOf = (c: MCampaign, testerId: string): PlayStanding => playStanding(facts(c, testerId), Date.now());

/** Their first step was refused for good, so their days cannot begin. */
export function shut(c: MCampaign, testerId: string): boolean {
  const first = c.steps[0]!;
  const mine = getDb().submissions.filter((s) => s.testerId === testerId && s.stepId === first.id);
  return !first.daily && !begunDays(c, testerId) && mine.length >= first.maxPerTester && mine.every((s) => s.status === "rejected" && !s.appealUntil);
}
const begunDays = (c: MCampaign, testerId: string) => claimed(c, testerId).some((k) => k.stepId === daily(c).id);

/** When somebody else may have the place: the page and joining go by the same rule, as on the server. */
export function playKeptUntil(c: MCampaign, testerId: string): number | null {
  const running = claimed(c, testerId).filter((k) => k.status === "active").map((k) => Date.parse(k.expiresAt));
  const mine = getDb().submissions.filter((s) => s.campaignId === c.id && s.testerId === testerId);
  const blocked = isBlocked(c.builderId, testerId);
  if (shut(c, testerId)) return Math.max(0, ...running, ...mine.map((s) => Date.parse(s.decidedAt ?? s.createdAt)));
  if (blocked && !begunDays(c, testerId)) {
    if (mine.some((s) => s.status === "pending_review" || s.status === "appealed")) return null;
    const late = claimed(c, testerId).filter((k) => k.status === "active" || k.status === "expired").map((k) => Date.parse(k.expiresAt) + LATE_WINDOW_S * 1000);
    return Math.max(Date.parse(joinedAt(c, testerId)), ...late, ...mine.flatMap((s) => (s.appealUntil ? [Date.parse(s.appealUntil)] : [])));
  }
  if (!blocked && (c.problems ?? []).some((p) => p.testerId === testerId && !p.resolvedAt)) return null;
  const until = standingOf(c, testerId).keptUntil;
  return until === null ? null : Math.max(until, ...running);
}
const isHeld = (c: MCampaign, testerId: string) => (playKeptUntil(c, testerId) ?? Infinity) > Date.now();

export const holdsOpen = (c: MCampaign): boolean => isPlayRun(c) && c.enrolled.some((id) => playHoldsOpen(facts(c, id), Date.now()));

/** Google counts days in a row, so a run that had begun cannot be picked up again. */
export function runOver(c: MCampaign, testerId: string): PlayOver | null {
  if (!isPlayRun(c) || !c.gone?.[testerId]) return null;
  if (shut(c, testerId)) return "refused";
  return begunDays(c, testerId) || getDb().submissions.some((s) => s.campaignId === c.id && s.testerId === testerId) ? "away" : null;
}

const bonusOf = (c: MCampaign) => usdToShannons(TEMPLATES[c.template].completionBonusUsd ?? 0, c.ckbUsdRate);
const perRun = (c: MCampaign) => c.steps.reduce((n, s) => n + BigInt(s.payoutShannons) * BigInt(s.maxPerTester), 0n) + bonusOf(c);

/** What somebody can still earn and nothing has set aside yet. */
function owed(c: MCampaign, testerId: string): bigint {
  if (shut(c, testerId) || (isBlocked(c.builderId, testerId) && !begunDays(c, testerId))) return 0n;
  const mine = claimed(c, testerId).filter((k) => k.status === "active" || k.status === "submitted");
  const { day } = playDay(c, testerId);
  const step = daily(c);
  const days = mine.filter((k) => k.stepId === step.id);
  const left = Math.max(0, step.maxPerTester - day + (days.some((k) => k.occurrenceKey === `d${day}`) ? 0 : 1));
  const first = c.steps.filter((s) => !s.daily && !mine.some((k) => k.stepId === s.id)).reduce((n, s) => n + BigInt(s.payoutShannons), 0n);
  const complete = days.length + left >= step.maxPerTester && !getDb().payouts.some((p) => p.campaignId === c.id && p.payeeAccountId === testerId && p.kind === "bonus");
  return first + BigInt(step.payoutShannons) * BigInt(left) + (complete ? bonusOf(c) : 0n);
}

export function playMoney(c: MCampaign): PlayRunDto["money"] {
  const now = Date.now();
  const held = c.enrolled.filter((id) => isHeld(c, id));
  const due = held.reduce((n, id) => n + owed(c, id), 0n);
  const run = perRun(c);
  const open = c.status === "live" && c.closesAt && Date.parse(c.closesAt) <= now ? 0 : Math.max(0, c.testerCap - held.length);
  const free = BigInt(budgetOf(c).availableShannons) - due;
  const covers = free > 0n ? Math.min(open, Number(free / run)) : 0;
  const asked = c.tranches.filter((t) => t.status === "requested").reduce((n, t) => n + BigInt(t.amountShannons), 0n);
  const over = BigInt(open) * run - free;
  const short = over > 0n ? over : 0n;
  const waiting = short < asked ? short : asked;
  return { perRunShannons: run.toString(), owedShannons: due.toString(), covers, open, missingShannons: (short - waiting).toString(), waitingShannons: waiting.toString() };
}

export function playRun(c: MCampaign, label: (id: string) => string, withEmails: boolean): PlayRunDto {
  const now = Date.now();
  const left = Object.keys(c.gone ?? {}).filter((id) => !c.enrolled.includes(id));
  const testers = [...c.enrolled, ...left].map((id): PlayTesterDto => {
    const f = facts(c, id);
    const gone = left.includes(id);
    const s = playStanding(f, gone ? Date.parse(c.gone![id]!) : now);
    const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
    return {
      testerId: id,
      tester: label(id),
      displayName: getDb().accounts.find((a) => a.id === id)!.displayName,
      email: withEmails && !gone ? (c.players?.[id]?.email ?? null) : null,
      state: s.state,
      place: gone ? "left" : isHeld(c, id) ? "held" : "away",
      blocked: !gone && isBlocked(c.builderId, id),
      shut: !gone && shut(c, id),
      joinedAt: joinedAt(c, id),
      emailAt: iso(f.emailAt),
      addedAt: iso(f.addedAt),
      optedInAt: iso(f.firstAt),
      lastAt: iso(f.lastAt),
      keptUntil: gone ? null : iso(playKeptUntil(c, id)),
      day: s.day,
      opens: handedIn(c, id).filter((x) => x.stepId === daily(c).id).length,
    };
  });
  const inTest = testers.filter((t) => t.place === "held" && t.optedInAt).map((t) => Date.parse(t.optedInAt!));
  const readyAt = playReadyAt(inTest);
  const notes = testers.flatMap((t) => handedIn(c, t.testerId)).flatMap((s) => s.proofs ?? []).filter((p) => p.type === "text" && p.text?.trim()).length;
  return {
    testers,
    inTest: inTest.length,
    finished: playDaysDone(inTest, now),
    readyAt: readyAt === null ? null : new Date(readyAt).toISOString(),
    joinUntil: c.closesAt ?? null,
    money: playMoney(c),
    facts: { opens: testers.reduce((n, t) => n + t.opens, 0), notes, optedIn: testers.filter((t) => t.optedInAt).length },
  };
}

const begun = (c: MCampaign, testerId: string) => claimed(c, testerId).some((k) => k.status === "active" || k.status === "submitted");

/** The tester's own way through the test, for their tasks page. */
export function ownPlace(c: MCampaign, testerId: string): PlayPlaceDto {
  const s = standingOf(c, testerId);
  const kept = playKeptUntil(c, testerId);
  const pkg = playPackage(c.appUrl);
  return {
    state: s.state,
    email: c.players?.[testerId]?.email ?? null,
    canChangeEmail: c.status === "live" && !begun(c, testerId),
    keptUntil: kept === null ? null : new Date(kept).toISOString(),
    shut: shut(c, testerId),
    link: pkg ? playOptInLink(pkg) : c.appUrl,
  };
}

/** Null when it is saved; otherwise the server's code and words. */
export function giveEmail(c: MCampaign, testerId: string, email: string): { code: string; message: string } | null {
  if (c.players?.[testerId]?.email === email) return null;
  if (begun(c, testerId)) return { code: "play_started", message: "You have started testing with this Google account, so it stays." };
  if (Object.entries(c.players ?? {}).some(([id, p]) => id !== testerId && sameGoogleAccount(p.email) === sameGoogleAccount(email))) {
    return { code: "email_taken", message: "Another tester of this campaign gave this Google account. Use the one on your own phone." };
  }
  c.players = { ...c.players, [testerId]: { email, emailAt: new Date().toISOString(), addedAt: null } };
  return null;
}
export function markAdded(c: MCampaign, testers: Array<{ testerId: string; emailAt: string }>, added: boolean): void {
  for (const t of testers) {
    const p = c.players?.[t.testerId];
    if (p?.emailAt !== t.emailAt || Boolean(p.addedAt) === added || (!added && begun(c, t.testerId))) continue;
    p.addedAt = added ? new Date().toISOString() : null;
  }
}

/** What stops a step: the account, the builder's list, then the campaign's first step. */
export function playBlocked(c: MCampaign, step: StepDto, testerId: string): Extract<TaskBlockedReason, "email" | "not_added" | "earlier" | "earlier_rejected"> | null {
  const { state } = standingOf(c, testerId);
  if (state === "needs_email") return "email";
  if (state === "to_add") return "not_added";
  if (!step.daily || claimed(c, testerId).some((k) => k.stepId === step.id)) return null;
  const mine = getDb().submissions.filter((s) => s.testerId === testerId && s.stepId === c.steps[0]!.id);
  if (!mine.length) return "earlier";
  return mine.every((s) => s.status === "rejected" && !s.appealUntil) ? "earlier_rejected" : null;
}
export const PLAY_BLOCKED_WORDS = {
  email: "Give the Google account you use on your phone first, so the builder can add you to the test.",
  not_added: "The builder has to add your Google account to the test first. This step opens when that is done.",
  earlier: "Hand in the first step first: it shows that you have joined the test.",
  earlier_rejected: "The builder did not approve your first step, so the daily step stays closed.",
} as const;

export const RUN_OVER_WORDS: Record<PlayOver, string> = {
  away: "You were away from this test for three days, so your place went to somebody else. Google counts 14 days in a row, so a run cannot be picked up again.",
  refused: "Your first step in this test was not approved, so you cannot start it again.",
};

export const DAILY_NOTES = [
  "Logged a short walk. Saving took two taps, which I liked.",
  "Looked at the map of my week. The labels are small on my phone.",
  "Tried the search. It found the route I made yesterday.",
  "Changed the units to kilometres. The list kept showing miles until I opened it again.",
  "Added a photo to a hike. It worked, only the crop is off at the top.",
  "Opened the reminders. Nothing looked wrong today.",
  "Shared a route with myself. The link opened in the app.",
] as const;
