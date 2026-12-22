import { MarketQuery } from "@proba/shared";
import { beforeEach, describe, expect, it } from "vitest";
import { IDS, getDb, loadDb } from "./db";
import { decideTag, market, openReports, opsCampaigns, ownTags, pickTags, report, settleReports, tagsOf } from "./market";

const refuse = (_status: number, code: string) => new Error(code);
const find = (slug: string) => getDb().campaigns.find((c) => c.slug === slug)!;
const slugs = (q: object = {}) => market(MarketQuery.parse(q)).campaigns.map((c) => c.slug);

/** The sample-data site has no server, so its list has to follow the same rules by itself. */
describe("the public list on the sample-data site", () => {
  beforeEach(async () => {
    await loadDb(true);
  });

  it("shows live, listed campaigns with a place and money, and nothing else", () => {
    const all = slugs();
    expect(all).toContain("lantern-levels-t5n7");
    for (const gone of ["quill-reader-f8w3", "kettle-notes-d9q2", "kettle-beta-m4t6", "comet-races-w4j8", "brightpay-signup-n8c1"]) expect(all).not.toContain(gone);
    find("lantern-levels-t5n7").listed = false;
    expect(slugs()).not.toContain("lantern-levels-t5n7");
  });

  it("filters by device, tag and pay", () => {
    expect(slugs({ device: "desktop" })).not.toContain("murmur-voice-z6t4");
    expect(slugs({ tag: "nervos" }).sort()).toEqual(["cellscope-explorer-p5w2", "molewallet-send-h4q8"]);
    expect(slugs({ min: 3.5 })).toEqual(["lantern-levels-t5n7"]);
  });

  it("marks what the signed-in tester joined, and hides builders who take no steps from them", () => {
    getDb().sessionId = IDS.tester;
    expect(market(MarketQuery.parse({})).campaigns.find((c) => c.slug === "harbor-pay-k3m9")!.joined).toBe(true);
    getDb().blocks!.push({ builderId: IDS.builder, testerId: IDS.tester, note: null, at: new Date().toISOString() });
    expect(slugs()).not.toContain("harbor-pay-k3m9");
  });

  it("applies an operator's decision about a tag to the next campaign too", () => {
    expect(pickTags(["Puzzles", "puzzle", "#ckb"], refuse)).toEqual(["puzzle", "ckb"]);
    expect(() => pickTags(["Free money"], refuse)).toThrow("bad_tag");
    decideTag("habits", { action: "merge", into: "Productivity" }, refuse);
    expect(tagsOf(find("tally-play-test-a71c")).map((t) => t.label)).toEqual(["Google Play", "Android", "Productivity"]);
    expect(pickTags(["Habits"], refuse)).toEqual(["productivity"]);
    expect(() => decideTag("explorer", { action: "merge", into: "Explorer" }, refuse)).toThrow("same_tag");
    expect(ownTags().find((t) => t.slug === "habits")!.mergedInto!.label).toBe("Productivity");
  });

  it("keeps one open report per person and counts what waits for an operator", () => {
    expect(openReports()).toBe(2);
    const c = find("molewallet-send-h4q8");
    report(c, "spam", null);
    report(c, "other", "The link is dead.");
    expect(opsCampaigns().reported.find((x) => x.slug === c.slug)!.reports).toMatchObject([{ reason: "other", from: "visitor" }]);
    settleReports(c.id);
    expect(opsCampaigns().listed.some((x) => x.slug === c.slug)).toBe(true);
    expect(opsCampaigns().hidden[0]).toMatchObject({ slug: "brightpay-signup-n8c1" });
  });
});
