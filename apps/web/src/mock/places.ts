/** Places, tries, blocks and what a builder sees about testers, played by the mock: the same rules as the server. */
import { MAX_OPEN_STEPS, MAX_STARTS, PLACE_IDLE_S, START_AGAIN_S, isPlayRun, type CampaignTesterDto, type LostPlaceDto, type PlaceDto, type StepDto, type TrackRecordDto } from "@proba/shared";
import { getDb, type MCampaign, type MClaim } from "./db";
import { playKeptUntil, playMoney, runOver, shut } from "./play";

const latest = (...at: Array<string | null | undefined>) => new Date(Math.max(...at.filter((x): x is string => Boolean(x)).map((x) => Date.parse(x)))).toISOString();
const claimsOf = (c: MCampaign, testerId: string): MClaim[] => getDb().claims.filter((cl) => cl.campaignId === c.id && cl.testerId === testerId);
const submitted = (c: MCampaign, testerId: string) => getDb().submissions.filter((s) => s.campaignId === c.id && s.testerId === testerId);
export const joinedAt = (c: MCampaign, testerId: string) => c.since?.[testerId] ?? c.publishedAt ?? c.createdAt;

const isDaily = (step: Pick<StepDto, "kind" | "daily">) => step.kind === "daily_open" || step.daily;
const pastEnd = (c: MCampaign) => Boolean(c.closesAt && Date.parse(c.closesAt) <= Date.now());

/** When a place can go to somebody else; null while something keeps it, or while nobody could take it. */
export function keptUntil(c: MCampaign, testerId: string): string | null {
  if (c.status !== "live" || c.pause || pastEnd(c)) return null;
  if (isPlayRun(c)) {
    const until = playKeptUntil(c, testerId);
    return until === null ? null : new Date(until).toISOString();
  }
  const claims = claimsOf(c, testerId);
  const running = claims.some((cl) => cl.status === "active");
  const after = (at: string) => new Date(Date.parse(at) + PLACE_IDLE_S * 1000).toISOString();
  const ended = claims.filter((cl) => cl.status !== "submitted").map((cl) => cl.expiresAt);
  if (isBlocked(c.builderId, testerId)) {
    const begun = c.steps.filter(isDaily).some((s) => {
      const first = claims.filter((cl) => cl.stepId === s.id).map((cl) => Date.parse(cl.startedAt ?? cl.expiresAt));
      return first.length > 0 && Math.min(...first) + (s.maxPerTester * 86_400_000) / c.clockSpeed > Date.now();
    });
    if (running || begun || submitted(c, testerId).some((s) => s.status === "pending_review" || s.status === "appealed")) return null;
    const appeals = submitted(c, testerId).flatMap((s) => (s.appealUntil ? [s.appealUntil] : []));
    return latest(new Date(0).toISOString(), ...(ended.length ? [after(latest(...ended))] : []), ...appeals);
  }
  if (submitted(c, testerId).length || running || (c.problems ?? []).some((p) => p.testerId === testerId && !p.resolvedAt)) return null;
  return after(latest(joinedAt(c, testerId), ...ended));
}
function idleTesters(c: MCampaign): string[] {
  return c.enrolled
    .map((id) => ({ id, until: keptUntil(c, id) }))
    .filter((x): x is { id: string; until: string } => x.until !== null && Date.parse(x.until) <= Date.now())
    .sort((a, b) => a.until.localeCompare(b.until))
    .map((x) => x.id);
}
export const idleCount = (c: MCampaign) => idleTesters(c).length;
/** A new tester of a Play run needs their whole run paid for. */
export const slotsLeft = (c: MCampaign) => (isPlayRun(c) && c.status === "live" ? playMoney(c).covers : Math.max(0, c.testerCap - c.enrolled.length) + idleCount(c));
export const isBlocked = (builderId: string, testerId: string) => (getDb().blocks ?? []).some((b) => b.builderId === builderId && b.testerId === testerId);

/** Room for one more, taking the longest unused place when the campaign is full. */
export function makeRoom(c: MCampaign): boolean {
  if (c.enrolled.length < c.testerCap) return true;
  const [first] = idleTesters(c);
  if (!first) return false;
  leave(c, first);
  return true;
}
function leave(c: MCampaign, testerId: string) {
  c.enrolled = c.enrolled.filter((id) => id !== testerId);
  c.gone = { ...c.gone, [testerId]: new Date().toISOString() };
  if (c.players) delete c.players[testerId];
}
export function join(c: MCampaign, testerId: string) {
  c.enrolled.push(testerId);
  c.since = { ...c.since, [testerId]: new Date().toISOString() };
  if (c.gone) delete c.gone[testerId];
}

function finalOf(c: MCampaign, testerId: string) {
  const final = runOver(c, testerId);
  return final ? { final } : {};
}
export function placeOf(c: MCampaign, testerId: string): PlaceDto | null {
  const joined = c.enrolled.includes(testerId);
  if (isBlocked(c.builderId, testerId)) return { state: "blocked", keptUntil: null };
  if (joined) return { state: "held", keptUntil: isPlayRun(c) && shut(c, testerId) ? null : keptUntil(c, testerId) };
  return c.gone?.[testerId] ? { state: "released", keptUntil: null, ...finalOf(c, testerId) } : null;
}
export function lostPlaces(testerId: string): LostPlaceDto[] {
  return getDb()
    .campaigns.filter((c) => c.status === "live" && c.gone?.[testerId] && !c.enrolled.includes(testerId) && !isBlocked(c.builderId, testerId))
    .map((c) => ({ campaignId: c.id, slug: c.slug, title: c.title, at: c.gone![testerId]!, slotsLeft: slotsLeft(c), ...finalOf(c, testerId) }));
}

/** How often a step can still be started, and from when after too many tries: as soon as the oldest stop counting. */
export function triesOf(c: MCampaign, step: StepDto, testerId: string, key: string | null): { left: number; again: string | null } {
  const wait = (START_AGAIN_S * 1000) / c.clockSpeed;
  const fixed = (c.problems ?? []).find((p) => p.stepId === step.id && p.testerId === testerId)?.resolvedAt;
  const free = claimsOf(c, testerId)
    .filter((cl) => cl.stepId === step.id && cl.status !== "submitted" && (!isDaily(step) || cl.occurrenceKey === key) && !(fixed && fixed > (cl.startedAt ?? "")))
    .map((cl) => Date.parse(cl.expiresAt) + wait)
    .filter((at) => at > Date.now())
    .sort((x, y) => x - y);
  const left = Math.max(0, MAX_STARTS - free.length);
  return { left, again: left ? null : new Date(free[free.length - MAX_STARTS]!).toISOString() };
}
export const tooManyOpen = (testerId: string) => getDb().claims.filter((cl) => cl.testerId === testerId && cl.status === "active" && cl.frozenLeftS == null).length >= MAX_OPEN_STEPS;

export function trackRecord(testerId: string): TrackRecordDto {
  const mine = getDb().submissions.filter((s) => s.testerId === testerId);
  const approved = mine.filter((s) => s.status === "approved");
  const a = getDb().accounts.find((x) => x.id === testerId);
  const earlier = a?.earlier ?? { approved: 0, rejected: 0, campaigns: 0 };
  return {
    approved: approved.length + earlier.approved,
    rejected: mine.filter((s) => s.status === "rejected").length + earlier.rejected,
    campaigns: new Set(approved.map((s) => s.campaignId)).size + earlier.campaigns,
    since: "2026-12-13T08:00:00.000Z",
  };
}

export function campaignTesters(c: MCampaign, label: (id: string) => string): CampaignTesterDto[] {
  const d = getDb();
  const idle = new Set(idleTesters(c));
  return [...c.enrolled, ...Object.keys(c.gone ?? {}).filter((id) => !c.enrolled.includes(id))]
    .map((id): CampaignTesterDto => {
      const a = d.accounts.find((x) => x.id === id)!;
      const subs = submitted(c, id);
      const paid = d.payouts.filter((p) => p.campaignId === c.id && p.payeeAccountId === id && p.kind !== "refund" && p.status === "paid");
      const block = (d.blocks ?? []).find((b) => b.builderId === c.builderId && b.testerId === id);
      return {
        testerId: id,
        tester: label(id),
        displayName: a.displayName,
        country: a.country,
        joinedAt: joinedAt(c, id),
        lastAt: latest(joinedAt(c, id), ...subs.flatMap((s) => [s.createdAt, s.decidedAt]), ...paid.map((p) => p.paidAt), ...claimsOf(c, id).filter((cl) => cl.status !== "submitted").map((cl) => cl.startedAt)),
        place: !c.enrolled.includes(id) ? "released" : idle.has(id) ? "idle" : "held",
        submitted: subs.length,
        inReview: subs.filter((s) => s.status === "pending_review" || s.status === "appealed").length,
        approved: subs.filter((s) => s.status === "approved").length,
        rejected: subs.filter((s) => s.status === "rejected").length,
        paid: paid.length,
        paidShannons: paid.reduce((n, p) => n + BigInt(p.amountShannons), 0n).toString(),
        flags: { sameBrowser: 0, sameNetwork: 0, ownBrowser: false, ...c.flags?.[id] },
        record: trackRecord(id),
        blocked: block ? { at: block.at, note: block.note } : null,
      };
    })
    .sort((x, y) => y.lastAt.localeCompare(x.lastAt));
}
