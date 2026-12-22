/**
 * Server-sent events reach only the accounts they concern: a tester sees its own payouts and submissions, the
 * campaign's builder (and operators) see everything about the campaign, enrolled testers see campaign changes.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { createHarness, type Harness } from "./harness.js";
import { ALL_ROUTES, createDraft, enroll, makeTester } from "./fixtures.js";
import { relevant, type ProbaEvent, type StreamViewer } from "../src/services/events.js";

let h: Harness;

beforeAll(async () => {
  h = await createHarness({ routes: ALL_ROUTES });
});
afterAll(async () => h.close());

interface OpenStream {
  events: ProbaEvent[];
  close(): void;
}

/** Open /api/stream as `cookie` and collect its events until closed. Resolves once the hello arrived. */
async function openStream(cookie: string): Promise<OpenStream> {
  const res = await h.app.inject({ method: "GET", url: "/api/stream", headers: { cookie }, payloadAsStream: true });
  expect(res.statusCode).toBe(200);
  const events: ProbaEvent[] = [];
  let buffer = "";
  let hello!: () => void;
  const helloSeen = new Promise<void>((r) => (hello = r));
  const stream = res.stream();
  stream.on("error", () => undefined);
  stream.on("data", (chunk: Buffer) => {
    buffer += chunk.toString();
    for (let i = buffer.indexOf("\n\n"); i >= 0; i = buffer.indexOf("\n\n")) {
      const block = buffer.slice(0, i);
      buffer = buffer.slice(i + 2);
      const data = block.split("\n").find((l) => l.startsWith("data: "));
      if (!data) continue;
      const e = JSON.parse(data.slice(6)) as ProbaEvent | { type: "hello" | "ping" };
      if (e.type === "hello") hello();
      else if (e.type !== "ping") events.push(e as ProbaEvent);
    }
  });
  await helloSeen;
  return { events, close: () => res.raw.res.destroy() };
}

/** Wait for a condition by wall-clock deadline, not a count of polls, so a loaded machine still gets 10 s. */
async function until(cond: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!cond() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
  expect(cond()).toBe(true);
}

async function campaignWith(builderId: string, testerIds: string[]): Promise<string> {
  const c = await h.db
    .insertInto("campaign")
    .values({ slug: `s-${randomUUID().slice(0, 8)}`, builder_id: builderId, template: "validation_pack", title: "T", app_url: "https://x.example", ckb_usd_rate: "0.001", tester_cap: 10, status: "live" })
    .returning("id")
    .executeTakeFirstOrThrow();
  for (const t of testerIds) await h.db.insertInto("enrollment").values({ campaign_id: c.id, tester_id: t }).execute();
  return c.id;
}

describe("event stream", () => {
  it("sends each account only the events that concern it", async () => {
    const builder = await h.login("builder");
    const a = await h.login("tester");
    const b = await h.login("tester");
    const operator = await h.login("operator");
    const otherBuilder = await h.login("builder");
    const stranger = await h.login("tester");
    const campaign = await campaignWith(builder.accountId, [a.accountId, b.accountId]);
    const elsewhere = await campaignWith(otherBuilder.accountId, [stranger.accountId]);

    const streams = { builder: await openStream(builder.cookie), a: await openStream(a.cookie), b: await openStream(b.cookie), operator: await openStream(operator.cookie) };
    const published: Array<[string, ProbaEvent]> = [
      ["a-paid", { type: "payout.paid", payoutId: randomUUID(), campaignId: campaign, payeeAccountId: a.accountId, status: "paid" }],
      ["a-submitted", { type: "submission.created", campaignId: campaign, submissionId: randomUUID(), testerId: a.accountId, status: "pending_review" }],
      ["b-decided", { type: "submission.decided", campaignId: campaign, submissionId: randomUUID(), testerId: b.accountId, status: "approved" }],
      ["b-invoice", { type: "payout.invoice_needed", payoutId: randomUUID(), campaignId: campaign, payeeAccountId: b.accountId, status: "needs_invoice" }],
      ["tranche", { type: "tranche.received", campaignId: campaign, trancheId: randomUUID() }],
      ["refund", { type: "payout.paid", payoutId: randomUUID(), campaignId: campaign, payeeAccountId: builder.accountId, status: "paid" }],
      ["b-probe", { type: "payout.paid", payoutId: randomUUID(), campaignId: null, payeeAccountId: b.accountId, status: "paid" }],
      ["a-online", { type: "node.presence", accountId: a.accountId, online: true }],
      ["elsewhere-paid", { type: "payout.paid", payoutId: randomUUID(), campaignId: elsewhere, payeeAccountId: stranger.accountId, status: "paid" }],
      ["elsewhere-tranche", { type: "tranche.settled", campaignId: elsewhere, trancheId: randomUUID() }],
      ["updated", { type: "campaign.updated", campaignId: campaign }],
      ["closed", { type: "campaign.closed", campaignId: campaign }],
    ];
    for (const [, e] of published) h.bus.publish(e);
    for (const s of Object.values(streams)) await until(() => s.events.some((e) => e.type === "campaign.closed"));
    for (const s of Object.values(streams)) s.close();

    const names = (s: OpenStream) => s.events.map((e) => published.find(([, p]) => p === e || JSON.stringify(p) === JSON.stringify(e))![0]);
    expect(names(streams.a)).toEqual(["a-paid", "a-submitted", "a-online", "updated", "closed"]);
    expect(names(streams.b)).toEqual(["b-decided", "b-invoice", "b-probe", "updated", "closed"]);
    expect(names(streams.builder)).toEqual(["a-paid", "a-submitted", "b-decided", "b-invoice", "tranche", "refund", "updated", "closed"]);
    expect(names(streams.operator)).toEqual(["a-paid", "a-submitted", "b-decided", "b-invoice", "tranche", "refund", "b-probe", "elsewhere-paid", "elsewhere-tranche", "updated", "closed"]);
  });

  it("follows a campaign created or joined after the stream opened", async () => {
    const builder = await h.login("builder");
    const tester = await makeTester(h);
    const b = await openStream(builder.cookie);
    const t = await openStream(tester.cookie);
    const { id: campaignId } = await createDraft(h, builder);
    const received: ProbaEvent = { type: "tranche.received", campaignId, trancheId: randomUUID() };
    h.bus.publish(received);
    await until(() => b.events.length > 0);
    expect(b.events).toEqual([received]);
    await h.db.updateTable("campaign").set({ status: "live" }).where("id", "=", campaignId).execute();
    await enroll(h, tester, campaignId);
    const closed: ProbaEvent = { type: "campaign.closed", campaignId };
    h.bus.publish(closed);
    await until(() => t.events.some((e) => e.type === "campaign.closed"));
    // Joining stays inside the server, and other events of the campaign stay with the builder.
    expect(t.events).toEqual([{ type: "campaign.updated", campaignId }, closed]);
    b.close();
    t.close();
  });

  it("stops forwarding events once the client disconnects", async () => {
    const tester = await h.login("tester");
    const before = h.bus.listenerCount();
    const s = await openStream(tester.cookie);
    expect(h.bus.listenerCount()).toBe(before + 1);
    s.close();
    await until(() => h.bus.listenerCount() === before);
  });
});

describe("relevant", () => {
  const viewer = (accountId: string, role: StreamViewer["role"], builds: string[] = [], tests: string[] = []): StreamViewer => ({ accountId, role, builds: new Set(builds), tests: new Set(tests) });

  it("does not show a tester another tester's payouts or submissions in a shared campaign", () => {
    const me = viewer("me", "tester", [], ["c1"]);
    expect(relevant({ type: "payout.updated", payoutId: "p", campaignId: "c1", payeeAccountId: "other", status: "sending" }, me)).toBe(false);
    expect(relevant({ type: "submission.decided", campaignId: "c1", submissionId: "s", testerId: "other", status: "rejected" }, me)).toBe(false);
    expect(relevant({ type: "tranche.cancelled", campaignId: "c1", trancheId: "t" }, me)).toBe(false);
    expect(relevant({ type: "campaign.closed", campaignId: "c1" }, me)).toBe(true);
    expect(relevant({ type: "campaign.closed", campaignId: "c2" }, me)).toBe(false);
  });

  it("does not show a builder another builder's campaign", () => {
    const me = viewer("me", "builder", ["c1"]);
    expect(relevant({ type: "submission.created", campaignId: "c1", submissionId: "s", testerId: "t", status: "pending_review" }, me)).toBe(true);
    expect(relevant({ type: "submission.created", campaignId: "c2", submissionId: "s", testerId: "t", status: "pending_review" }, me)).toBe(false);
    expect(relevant({ type: "payout.waiting", payoutId: "p", campaignId: null, payeeAccountId: "t", status: "waiting_payee" }, me)).toBe(false);
  });

  it("keeps presence private to its account, operators included", () => {
    expect(relevant({ type: "node.presence", accountId: "t", online: false }, viewer("op", "operator"))).toBe(false);
    expect(relevant({ type: "node.presence", accountId: "t", online: false }, viewer("t", "tester"))).toBe(true);
  });
});

describe("closing the server", () => {
  it("ends open streams, so a restart does not wait for every open page", async () => {
    const own = await createHarness();
    const user = await own.login("tester");
    const res = await own.app.inject({ method: "GET", url: "/api/stream", headers: { cookie: user.cookie }, payloadAsStream: true });
    const ended = new Promise<void>((r) => res.stream().on("end", r).resume());
    const started = Date.now();
    await own.close();
    await ended;
    expect(Date.now() - started).toBeLessThan(5000);
  });
});
