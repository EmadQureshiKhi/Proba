import { describe, expect, it } from "vitest";
import { ckbForUsd, clockLabel, demoHours, fmtCkb, fmtClock, fmtDateTime, fmtDuration, fmtLatency, fmtRelative, fmtTimer, fmtUsd, fmtUsdFromShannons, fmtWhen, hoursLabel, initials, occurrenceLabel, secondsBetween, shortHash } from "./format";

const RATE = 0.00122651;

describe("money", () => {
  it("formats dollars with cents and thousands", () => {
    expect(fmtUsd(1)).toBe("$1.00");
    expect(fmtUsd(0.12)).toBe("$0.12");
    expect(fmtUsd(1234.5)).toBe("$1,234.50");
    expect(fmtUsd(0)).toBe("$0.00");
    expect(fmtUsd(0.001)).toBe("<$0.01");
  });

  it("formats CKB from shannons, trimming zero decimals", () => {
    expect(fmtCkb("81500000000")).toBe("815");
    expect(fmtCkb(81550000000n)).toBe("815.5");
    expect(fmtCkb("100012345678")).toBe("1,000.12");
    expect(fmtCkb("0")).toBe("0");
  });

  it("converts a dollar price at the frozen rate, rounding down to whole CKB", () => {
    expect(ckbForUsd(1, RATE)).toBe("815");
    expect(ckbForUsd(0.12, RATE)).toBe("97");
    expect(ckbForUsd(-1, RATE)).toBe("0");
  });

  it("shows dollars for shannons at a rate", () => {
    expect(fmtUsdFromShannons("81500000000", RATE)).toBe("$1.00");
  });
});

describe("time", () => {
  it("writes a date the same way in every browser", () => {
    // Local time, as the viewer reads it.
    const iso = new Date(2026, 11, 22, 18, 1, 5).toISOString();
    expect(fmtWhen(iso)).toBe("22 Dec, 18:01");
    expect(fmtDateTime(iso)).toBe("22 Dec, 18:01:05");
    expect(fmtClock(iso)).toBe("18:01");
    expect(fmtClock(new Date(2026, 11, 22, 0, 5).toISOString())).toBe("00:05");
    expect(fmtDateTime(null)).toBe("-");
    expect(fmtDateTime("nonsense")).toBe("-");
  });
  it("formats a recording timer", () => {
    expect(fmtTimer(7)).toBe("0:07");
    expect(fmtTimer(65.9)).toBe("1:05");
    expect(fmtTimer(3723)).toBe("1:02:03");
    expect(fmtTimer(-3)).toBe("0:00");
  });

  it("formats spoken durations", () => {
    expect(fmtDuration(45)).toBe("45 s");
    expect(fmtDuration(65)).toBe("1 min 5 s");
    expect(fmtDuration(300)).toBe("5 min");
    expect(fmtDuration(3900)).toBe("1 h 5 min");
  });

  it("formats payout latency with sub-second precision", () => {
    expect(fmtLatency(1.234)).toBe("1.2 s");
    expect(fmtLatency(0.8)).toBe("0.8 s");
    expect(fmtLatency(14)).toBe("14 s");
    expect(fmtLatency(Number.NaN)).toBe("-");
  });

  it("measures seconds between two timestamps", () => {
    expect(secondsBetween("2026-12-13T10:00:00.000Z", "2026-12-13T10:00:01.200Z")).toBeCloseTo(1.2);
    expect(secondsBetween(null, "2026-12-13T10:00:00Z")).toBeNull();
  });

  it("formats relative times", () => {
    const now = Date.parse("2026-12-13T10:00:00Z");
    expect(fmtRelative("2026-12-13T09:57:00Z", now)).toBe("3 min ago");
    expect(fmtRelative("2026-12-13T10:00:05Z", now)).toBe("just now");
    expect(fmtRelative("2026-12-13T12:00:00Z", now)).toBe("in 2 h");
  });

  it("converts real seconds to hours on the demo clock", () => {
    expect(demoHours(31, 3600)).toBe(31);
    expect(demoHours(3600, 1)).toBe(1);
    expect(clockLabel(3600)).toBe("1 s = 1 h");
    expect(clockLabel(60)).toBe("1 s = 1 min");
    expect(hoursLabel(172800)).toBe("48 h");
  });
});

describe("text", () => {
  it("shortens hashes keeping both ends", () => {
    expect(shortHash(`0x${"ab".repeat(32)}`, 4)).toBe("0xabab…abab");
    expect(shortHash("abc")).toBe("abc");
    expect(shortHash(null)).toBe("-");
  });

  it("labels occurrence keys the server uses", () => {
    expect(occurrenceLabel("once")).toBe("");
    expect(occurrenceLabel("d4")).toBe("Day 4");
    expect(occurrenceLabel("n2")).toBe("#2");
    expect(occurrenceLabel("3f2a91c4-0000-4000-8000-000000000001")).toBe("Reproduction");
  });

  it("builds initials", () => {
    expect(initials("Harbor Labs")).toBe("HL");
    expect(initials("Wanjiru K.")).toBe("WK");
    expect(initials("x")).toBe("X");
  });
});
