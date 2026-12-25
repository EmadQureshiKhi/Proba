import { describe, expect, it } from "vitest";
import { startAgain } from "./StopStep";

const c = { status: "live" as const, pause: null, place: { state: "held" as const, keptUntil: null }, builderName: "Acme", closesAt: null, template: "custom" as const, demo: false };
const step = { kind: "custom" as const, daily: false };
const daily = { kind: "custom" as const, daily: true };
const NO = /cannot start it again/;

describe("whether a stopped step can be started again", () => {
  it("says how often, and when", () => {
    expect(startAgain(c, step, 2)).toBe("You can start it again 2 more times.");
    expect(startAgain(c, step, 1)).toBe("You can start it again 1 more time.");
    expect(startAgain(c, step, undefined)).toBe("You can start it again.");
    expect(startAgain(c, step, 0)).toMatch(/wait up to a day/);
    expect(startAgain(c, daily, 0)).toMatch(/cannot start it again today/);
    expect(startAgain({ ...c, pause: { since: "", note: null, endsAt: "" } }, step, 1)).toBe("You can start it again 1 more time when the campaign goes on.");
  });

  it("says no when it cannot", () => {
    const now = Date.parse("2026-12-22T12:00:00Z");
    expect(startAgain({ ...c, status: "closing" }, step, 2)).toMatch(NO);
    expect(startAgain({ ...c, closesAt: "2026-12-22T11:00:00Z" }, step, 2, now)).toMatch(NO);
    expect(startAgain({ ...c, closesAt: "2026-12-22T13:00:00Z" }, step, 2, now)).not.toMatch(NO);
    expect(startAgain({ ...c, template: "play_pass", closesAt: "2026-12-22T11:00:00Z" }, { kind: "daily_open", daily: false }, 2, now)).not.toMatch(NO);
    const blocked = { ...c, place: { state: "blocked" as const, keptUntil: null } };
    expect(startAgain(blocked, step, 2)).toMatch(/Acme takes no new steps from you/);
    expect(startAgain(blocked, daily, 2)).toBe("You can start it again 2 more times.");
  });
});
