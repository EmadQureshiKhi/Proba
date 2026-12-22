/**
 * A builder is never stuck on a campaign: before publishing, the budget can be changed (every hold is cancelled and
 * the campaign is a draft again) or the campaign deleted; after publishing, its wording can still be corrected.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { BuilderCampaignDto, TrancheDto } from "@proba/shared";
import { call, createDraft, errorCode, liveCampaign, ALL_ROUTES, type User } from "./fixtures.js";
import { createHarness, type Harness } from "./harness.js";
import { fundingRoutes } from "../src/http/routes/funding.js";
import { TrancheService } from "../src/services/tranches.js";
import { SecretBox } from "../src/services/secrets.js";
import { verifyLedger } from "../src/services/ledger.js";
import { RpcTransportError } from "../src/fiber/rpc.js";
import type { Ctx } from "../src/context.js";

let h: Harness;
let builder: User;
let other: User;

beforeAll(async () => {
  const box = new SecretBox(randomBytes(32));
  const withTranches = (app: FastifyInstance, ctx: Ctx) => fundingRoutes(new TrancheService(ctx.db, ctx.hub, ctx.bus, box, ctx.payouts))(app, ctx);
  h = await createHarness({ routes: [...ALL_ROUTES, withTranches] });
  builder = await h.login("builder");
  other = await h.login("builder");
});
afterAll(async () => h.close());

const request = (id: string, count: number) => call<{ tranches: TrancheDto[] }>(h, "POST", `/api/campaigns/${id}/tranches`, { user: builder, body: { count } });
const rows = (id: string) => h.db.selectFrom("tranche").selectAll().where("campaign_id", "=", id).orderBy("idx").execute();
const ledgerTypes = async (id: string) => (await h.db.selectFrom("ledger_event").select("type").where("campaign_id", "=", id).orderBy("seq").execute()).map((e) => e.type);

/** The builder's wallet pays the first `n` requested holds. */
async function receive(id: string, n: number) {
  for (const t of (await rows(id)).filter((r) => r.status === "requested").slice(0, n)) {
    h.hub.receiveHold(t.payment_hash);
    await h.db.updateTable("tranche").set({ status: "received", received_at: new Date() }).where("id", "=", t.id).execute();
  }
}

describe("changing the budget before publishing", () => {
  it("reproduces the stuck page: once holds exist, the steps and places cannot be edited", async () => {
    const draft = await createDraft(h, builder);
    expect((await request(draft.id, 5)).status).toBe(200);
    const patch = await call(h, "PATCH", `/api/campaigns/${draft.id}`, { user: builder, body: { testers: 4 } });
    expect(patch.status).toBe(409);
    expect(errorCode(patch)).toBe("funding");
  });

  it("cancels every hold, paid or not, and makes the campaign a draft again with its steps kept", async () => {
    const draft = await createDraft(h, builder);
    await request(draft.id, 5);
    await receive(draft.id, 2);
    const res = await call<BuilderCampaignDto>(h, "POST", `/api/campaigns/${draft.id}/unfund`, { user: builder });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("draft");
    expect(res.body.steps).toHaveLength(draft.steps.length);
    const after = await rows(draft.id);
    expect(after.map((t) => t.status)).toEqual(["cancelled", "cancelled", "cancelled", "cancelled", "cancelled"]);
    for (const t of after) expect(await h.hub.getInvoiceStatus(t.payment_hash)).toBe("Cancelled");
    expect(await ledgerTypes(draft.id)).toContain("campaign.unfunded");
    expect(await verifyLedger(h.db, draft.id)).toBeNull();

    // Editable again, then funded with a different number of tranches at a new size, numbered on from the old ones.
    expect((await call(h, "PATCH", `/api/campaigns/${draft.id}`, { user: builder, body: { testers: 3 } })).status).toBe(200);
    const again = await request(draft.id, 2);
    expect(again.status).toBe(200);
    expect(again.body.tranches.map((t) => t.idx)).toEqual([6, 7]);
    expect(again.body.tranches[0]!.amountShannons).not.toBe(after[0]!.amount_shannons.toString());
    const c = await h.db.selectFrom("campaign").select(["status", "tranche_count"]).where("id", "=", draft.id).executeTakeFirstOrThrow();
    expect(c).toEqual({ status: "funding", tranche_count: 2 });
  });

  it("changes nothing when the hub does not answer a cancel, so the builder can simply try again", async () => {
    const draft = await createDraft(h, builder);
    await request(draft.id, 3);
    await receive(draft.id, 3);
    const real = h.hub.cancelInvoice.bind(h.hub);
    let calls = 0;
    h.hub.cancelInvoice = async (hash: string) => {
      if (calls++ === 1) throw new RpcTransportError("cancel_invoice", "timeout", "timed out");
      return real(hash);
    };
    try {
      const res = await call(h, "POST", `/api/campaigns/${draft.id}/unfund`, { user: builder });
      expect(res.status).toBe(409);
      expect(errorCode(res)).toBe("holds_pending");
      const c = await h.db.selectFrom("campaign").select("status").where("id", "=", draft.id).executeTakeFirstOrThrow();
      expect(c.status).toBe("funding");
    } finally {
      h.hub.cancelInvoice = real;
    }
    const retry = await call<BuilderCampaignDto>(h, "POST", `/api/campaigns/${draft.id}/unfund`, { user: builder });
    expect(retry.status).toBe(200);
    expect((await rows(draft.id)).every((t) => t.status === "cancelled")).toBe(true);
  });

  it("is refused once published, and to anyone but the builder", async () => {
    const live = await liveCampaign(h, builder);
    const res = await call(h, "POST", `/api/campaigns/${live.id}/unfund`, { user: builder });
    expect(errorCode(res)).toBe("published");
    const draft = await createDraft(h, builder);
    expect((await call(h, "POST", `/api/campaigns/${draft.id}/unfund`, { user: other })).status).toBe(403);
  });
});

describe("deleting a campaign", () => {
  it("deletes a draft: gone from the list and from every read", async () => {
    const draft = await createDraft(h, builder, { title: "Delete me" });
    const res = await call(h, "DELETE", `/api/campaigns/${draft.id}`, { user: builder });
    expect(res.status).toBe(200);
    const list = await call<{ campaigns: BuilderCampaignDto[] }>(h, "GET", "/api/campaigns", { user: builder });
    expect(list.body.campaigns.map((c) => c.id)).not.toContain(draft.id);
    expect((await call(h, "GET", `/api/campaigns/${draft.id}`, { user: builder })).status).toBe(404);
    expect((await call(h, "GET", `/c/${draft.slug}`)).status).not.toBe(200);
    expect((await request(draft.id, 1)).status).toBe(404);
    expect((await call(h, "DELETE", `/api/campaigns/${draft.id}`, { user: builder })).status).toBe(404);
  });

  it("deletes a campaign being funded after cancelling its holds, and leaves nothing that blocks wallet recovery", async () => {
    const draft = await createDraft(h, builder);
    await request(draft.id, 3);
    await receive(draft.id, 1);
    expect((await call(h, "DELETE", `/api/campaigns/${draft.id}`, { user: builder })).status).toBe(200);
    expect((await rows(draft.id)).every((t) => t.status === "cancelled")).toBe(true);
    const c = await h.db.selectFrom("campaign").select(["status", "deleted_at"]).where("id", "=", draft.id).executeTakeFirstOrThrow();
    expect(c.status).toBe("draft");
    expect(c.deleted_at).not.toBeNull();
    expect(await ledgerTypes(draft.id)).toContain("campaign.deleted");
  });

  it("refuses a published campaign (testers joined it; close it instead) and another builder's campaign", async () => {
    const live = await liveCampaign(h, builder);
    const res = await call(h, "DELETE", `/api/campaigns/${live.id}`, { user: builder });
    expect(res.status).toBe(409);
    expect(errorCode(res)).toBe("published");
    const draft = await createDraft(h, builder);
    expect((await call(h, "DELETE", `/api/campaigns/${draft.id}`, { user: other })).status).toBe(403);
  });
});

describe("editing a live campaign", () => {
  it("lets the builder correct the title and step wording, and records the old text in the ledger", async () => {
    const live = await liveCampaign(h, builder);
    const steps = live.steps.map((s, i) => ({ kind: s.kind, title: i === 0 ? "Sign up and send your first payment" : s.title, instructions: i === 0 ? "Clearer instructions." : s.instructions, priceUsd: Number(s.priceUsd), maxPerTester: s.maxPerTester }));
    const res = await call<BuilderCampaignDto>(h, "PATCH", `/api/campaigns/${live.id}`, { user: builder, body: { title: "Acme wallet beta, round 2", steps } });
    expect(res.status).toBe(200);
    expect(res.body.title).toBe("Acme wallet beta, round 2");
    expect(res.body.steps[0]!.title).toBe("Sign up and send your first payment");
    expect(res.body.steps[0]!.id).toBe(live.steps[0]!.id);
    expect(res.body.status).toBe("live");
    expect(await ledgerTypes(live.id)).toContain("campaign.reworded");
    expect(await verifyLedger(h.db, live.id)).toBeNull();
  });

  it("refuses changes to prices, steps or places once testers can join", async () => {
    const live = await liveCampaign(h, builder);
    const base = live.steps.map((s) => ({ kind: s.kind, title: s.title, instructions: s.instructions, priceUsd: Number(s.priceUsd), maxPerTester: s.maxPerTester }));
    const pricier = base.map((s, i) => (i === 0 ? { ...s, priceUsd: s.priceUsd + 1 } : s));
    for (const body of [{ steps: pricier }, { steps: base.slice(1) }, { testers: live.testerCap + 5 }, { appUrl: "https://other.example" }]) {
      const res = await call(h, "PATCH", `/api/campaigns/${live.id}`, { user: builder, body });
      expect(res.status).toBe(409);
      expect(errorCode(res)).toBe("live_locked");
    }
  });
});

describe("editing a live campaign with a payment step", () => {
  it("takes new wording when the smallest payment is written as none or as zero", async () => {
    for (const minCkb of [undefined, 0]) {
      const pay = { kind: "custom" as const, title: "Buy a coin", instructions: "Pay for one play.", priceUsd: 0.5, maxPerTester: 1, custom: { doneRule: "The coin is paid.", proofs: [{ id: "p1", type: "payment" as const, label: "Pay for one play", requireCode: true, ...(minCkb === undefined ? {} : { minCkb }) }], review: "builder" as const, claimWindowS: 7200, reviewWindowS: 86_400, device: "any" as const, daily: false } };
      const live = await liveCampaign(h, builder, { template: "custom", appNodePubkey: `02${"d".repeat(64)}`, steps: [pay] });
      for (const again of [undefined, 0]) {
        const proofs = [{ ...pay.custom.proofs[0]!, minCkb: again }];
        const res = await call<BuilderCampaignDto>(h, "PATCH", `/api/campaigns/${live.id}`, { user: builder, body: { steps: [{ ...pay, title: "Buy one coin", custom: { ...pay.custom, proofs } }] } });
        expect([res.status, res.body.steps?.[0]?.title]).toEqual([200, "Buy one coin"]);
      }
      const dearer = await call(h, "PATCH", `/api/campaigns/${live.id}`, { user: builder, body: { steps: [{ ...pay, custom: { ...pay.custom, proofs: [{ ...pay.custom.proofs[0]!, minCkb: 5 }] } }] } });
      expect(errorCode(dearer)).toBe("live_locked");
    }
  });
});

describe("budget after a change", () => {
  it("counts only holds that locked money as returned, never invoices the wallet did not pay", async () => {
    const draft = await createDraft(h, builder);
    await request(draft.id, 4);
    await receive(draft.id, 1);
    const paid = (await rows(draft.id)).find((t) => t.status === "received")!;
    const res = await call<BuilderCampaignDto>(h, "POST", `/api/campaigns/${draft.id}/unfund`, { user: builder });
    expect(res.body.budget.returnedShannons).toBe(paid.amount_shannons.toString());
  });
});

describe("concurrent funding changes", () => {
  it("refuses a second change while one runs, without waiting on the connection pool", async () => {
    const draft = await createDraft(h, builder);
    // More requests than the test pool has connections (5): a queued lock would starve the pool and hang.
    const started = Date.now();
    const results = await Promise.all(Array.from({ length: 7 }, () => request(draft.id, 2)));
    expect(Date.now() - started).toBeLessThan(10_000);
    const codes = results.map((r) => r.status);
    expect(codes.every((c) => c === 200 || c === 409)).toBe(true);
    expect(results.filter((r) => r.status === 409).every((r) => errorCode(r) === "funding_busy")).toBe(true);
    const ok = codes.filter((c) => c === 200).length;
    expect(ok).toBeGreaterThanOrEqual(1);
    // Every request that succeeded added exactly its 2 tranches; none was half done.
    expect((await rows(draft.id)).length).toBe(ok * 2);
  });
});
