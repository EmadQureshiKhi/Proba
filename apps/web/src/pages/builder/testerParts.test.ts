import { expect, it } from "vitest";
import { flagTexts, recordText } from "./testerParts";

it("says how a tester's steps went, and names several campaigns only when there are some", () => {
  const since = "2026-12-01T00:00:00.000Z";
  expect(recordText({ approved: 0, rejected: 0, campaigns: 0, since })).toBe("No decided steps yet");
  expect(recordText({ approved: 3, rejected: 1, campaigns: 1, since })).toBe("3 approved, 1 rejected");
  expect(recordText({ approved: 3, rejected: 0, campaigns: 2, since })).toBe("3 approved, 0 rejected, in 2 campaigns");
});

it("puts hints in plain words and stays silent without one", () => {
  expect(flagTexts({ sameBrowser: 0, sameNetwork: 0, ownBrowser: false })).toEqual([]);
  expect(flagTexts({ sameBrowser: 1, sameNetwork: 2, ownBrowser: true })).toEqual(["Same browser as 1 other tester here", "Same network as 2 other testers here", "You have signed in from this tester's browser"]);
});
