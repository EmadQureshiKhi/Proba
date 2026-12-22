import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import { inviteHash } from "../src/services/webauthn.js";
import { createHarness, type Harness } from "./harness.js";
import { fakeInvoice, newPreimage } from "../src/fiber/fake-hub.js";
import { fundingRoutes } from "../src/http/routes/funding.js";
import { TrancheService } from "../src/services/tranches.js";
import { SecretBox } from "../src/services/secrets.js";
import type { SponsorPool } from "../src/ckb/sponsor-pool.js";

const ADDR = "ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsqtvant0fv0wm288n5hepa40d46ynmv6xtsynusny";
const PK = (c: string) => `03${c.repeat(64)}`;

let h: Harness;
let tranches: TrancheService;

beforeAll(async () => {
  h = await createHarness({
    routes: [
      (app, ctx) => {
        tranches = new TrancheService(ctx.db, ctx.hub, ctx.bus, new SecretBox(randomBytes(32)), ctx.payouts);
        fundingRoutes(tranches)(app, ctx);
      },
    ],
  });
  const sent: string[] = [];
  h.ctx.sponsor = { amount: 600n * 100_000_000n, sponsor: async (a: string) => (sent.push(a), { txHash: `0x${"ab".repeat(32)}`, outPoint: "x:0" }), available: async () => 10 } as unknown as SponsorPool;
});
afterAll(async () => h.close());

const inject = (method: "GET" | "POST", url: string, cookie?: string, payload?: unknown) =>
  h.app.inject({ method, url, headers: cookie ? { cookie } : {}, ...(payload !== undefined ? { payload: payload as object } : {}) });

describe("passkey options", () => {
  const passkeyFor = (accountId: string, id: string) =>
    h.db.insertInto("passkey").values({ account_id: accountId, credential_id: id, public_key: Buffer.from("k"), sign_count: 0, transports: ["internal", "hybrid"], prf_salt: Buffer.alloc(0) }).execute();

  it("offers only the signed-in account's passkeys to unlock, and any passkey to sign in", async () => {
    const a = await h.login("tester");
    const b = await h.login("tester");
    await passkeyFor(a.accountId, "cred-a");
    await passkeyFor(b.accountId, "cred-b");
    const unlock = await inject("POST", "/api/auth/login/options", a.cookie, { unlock: true });
    expect(unlock.json().options.allowCredentials).toEqual([{ id: "cred-a", type: "public-key", transports: ["internal", "hybrid"] }]);
    const signIn = await inject("POST", "/api/auth/login/options", a.cookie, {});
    expect(signIn.json().options.allowCredentials ?? []).toEqual([]);
    const stale = await inject("POST", "/api/auth/login/options", undefined, { unlock: true });
    expect(stale.statusCode).toBe(200);
    expect(stale.json().options.allowCredentials ?? []).toEqual([]);
  });
});

describe("headers and health", () => {
  it("cross-origin isolates every response, including errors", async () => {
    for (const url of ["/api/health", "/api/me", "/api/nope"]) {
      const r = await inject("GET", url);
      expect(r.headers["cross-origin-opener-policy"]).toBe("same-origin");
      expect(r.headers["cross-origin-embedder-policy"]).toBe("require-corp");
    }
  });

  it("exposes the hub identity for browser nodes", async () => {
    const r = await inject("GET", "/api/hub");
    expect(r.json()).toMatchObject({ pubkey: h.hub.pubkey, network: "testnet", lab: false });
  });

  it("does not register lab routes outside lab mode", async () => {
    expect((await inject("POST", "/api/lab/session", undefined, {})).statusCode).toBe(404);
  });
});

describe("auth routes", () => {
  it("issues registration and login options with a stored, single-use challenge", async () => {
    const r = await inject("POST", "/api/auth/register/options", undefined, { displayName: "Ada", role: "tester", country: "ke" });
    expect(r.statusCode).toBe(200);
    const { options } = r.json();
    expect(options.rp.id).toBe("localhost");
    expect(options.authenticatorSelection).toMatchObject({ residentKey: "required", userVerification: "required" });
    const stored = await h.db.selectFrom("webauthn_challenge").selectAll().where("challenge", "=", options.challenge).executeTakeFirstOrThrow();
    expect(stored.data).toMatchObject({ displayName: "Ada", role: "tester", country: "KE" });
    const l = await inject("POST", "/api/auth/login/options");
    expect(l.json().options.userVerification).toBe("required");
  });

  it("rejects a builder or tester role it does not know and an empty name", async () => {
    expect((await inject("POST", "/api/auth/register/options", undefined, { displayName: "", role: "tester" })).statusCode).toBe(400);
    expect((await inject("POST", "/api/auth/register/options", undefined, { displayName: "x", role: "operator" })).statusCode).toBe(400);
  });

  it("accepts a live operator invite at sign-up and refuses a used, expired or unknown one", async () => {
    const make = async (expiresInMs: number, used = false) => {
      const token = randomBytes(32).toString("base64url");
      await h.db
        .insertInto("operator_invite")
        .values({ token_sha256: inviteHash(token), expires_at: new Date(Date.now() + expiresInMs), used_at: used ? new Date() : null })
        .execute();
      return token;
    };
    const live = await make(3600_000);
    const ok = await inject("POST", "/api/auth/register/options", undefined, { displayName: "Ops", role: "tester", invite: live });
    expect(ok.statusCode).toBe(200);
    const stored = await h.db.selectFrom("webauthn_challenge").selectAll().where("challenge", "=", ok.json().options.challenge).executeTakeFirstOrThrow();
    expect(stored.data).toMatchObject({ invite: live });
    for (const bad of [await make(3600_000, true), await make(-1000), randomBytes(32).toString("base64url")]) {
      const r = await inject("POST", "/api/auth/register/options", undefined, { displayName: "Ops", role: "tester", invite: bad });
      expect(r.statusCode).toBe(400);
      expect(r.json().error.code).toBe("invite_invalid");
    }
    // Malformed tokens never reach the database.
    expect((await inject("POST", "/api/auth/register/options", undefined, { displayName: "Ops", role: "tester", invite: "short" })).statusCode).toBe(400);
  });

  it("refuses a response whose challenge was never issued", async () => {
    const clientDataJSON = Buffer.from(JSON.stringify({ type: "webauthn.create", challenge: "bm90LWlzc3VlZA", origin: "http://localhost:42000" })).toString("base64url");
    const r = await inject("POST", "/api/auth/register/verify", undefined, { response: { id: "x", rawId: "x", type: "public-key", response: { clientDataJSON, attestationObject: "AA" }, clientExtensionResults: {} } });
    expect(r.statusCode).toBe(400);
    expect(r.json().error.code).toBe("challenge_expired");
  });

  it("refuses sign-in with an unknown credential", async () => {
    const { options } = (await inject("POST", "/api/auth/login/options")).json();
    const clientDataJSON = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: options.challenge, origin: "http://localhost:42000" })).toString("base64url");
    const r = await inject("POST", "/api/auth/login/verify", undefined, { response: { id: "unknown", rawId: "unknown", type: "public-key", response: { clientDataJSON, authenticatorData: "AA", signature: "AA" }, clientExtensionResults: {} } });
    expect(r.statusCode).toBe(404);
    expect(r.json().error.code).toBe("unknown_passkey");
  });

  it("logs out", async () => {
    const { cookie } = await h.login("tester");
    expect((await inject("GET", "/api/me", cookie)).statusCode).toBe(200);
    expect((await inject("POST", "/api/auth/logout", cookie)).statusCode).toBe(200);
    expect((await inject("GET", "/api/me", cookie)).statusCode).toBe(401);
  });
});

describe("wallet routes", () => {
  it("requires a session", async () => {
    for (const [m, u] of [["GET", "/api/me"], ["POST", "/api/me/node"], ["POST", "/api/me/sponsor"], ["GET", "/api/me/payouts"], ["GET", "/api/me/invoice-requests"]] as const) {
      expect((await inject(m, u, undefined, m === "POST" ? {} : undefined)).statusCode).toBe(401);
    }
  });

  it("registers a node, replaces it after cleared storage, and re-requests queued payouts", async () => {
    const { accountId, cookie } = await h.login("tester");
    expect((await inject("POST", "/api/me/node", cookie, { pubkey: PK("1"), ckbAddress: ADDR })).json()).toMatchObject({ replaced: false });
    await h.db.insertInto("payout").values({ payee_account_id: accountId, payee_pubkey: PK("1"), kind: "probe", amount_shannons: 5n, status: "waiting_payee", invoice: "fake:x", payment_hash: `0x${randomBytes(32).toString("hex")}`, description: "d" }).execute();
    expect((await inject("POST", "/api/me/node", cookie, { pubkey: PK("2"), ckbAddress: ADDR })).json()).toMatchObject({ replaced: true });
    const p = await h.db.selectFrom("payout").selectAll().where("payee_account_id", "=", accountId).executeTakeFirstOrThrow();
    expect(p).toMatchObject({ status: "needs_invoice", invoice: null, payee_pubkey: PK("2") });
    const again = await inject("POST", "/api/me/node", cookie, { pubkey: PK("1"), ckbAddress: ADDR });
    expect(again.json().error.code).toBe("node_retired");
  });

  it("rejects a malformed pubkey and someone else's node", async () => {
    const a = await h.login("tester");
    const b = await h.login("tester");
    expect((await inject("POST", "/api/me/node", a.cookie, { pubkey: "02abc", ckbAddress: ADDR })).json().error.code).toBe("bad_pubkey");
    await inject("POST", "/api/me/node", a.cookie, { pubkey: PK("5"), ckbAddress: ADDR });
    expect((await inject("POST", "/api/me/node", b.cookie, { pubkey: PK("5"), ckbAddress: ADDR })).json().error.code).toBe("node_taken");
  });

  it("sponsors a registered node once", async () => {
    const { cookie } = await h.login("tester");
    expect((await inject("POST", "/api/me/sponsor", cookie)).json().error.code).toBe("no_node");
    await inject("POST", "/api/me/node", cookie, { pubkey: PK("6"), ckbAddress: ADDR });
    const first = (await inject("POST", "/api/me/sponsor", cookie)).json();
    const second = (await inject("POST", "/api/me/sponsor", cookie)).json();
    expect(first.status).toBe("sent");
    expect(second.txHash).toBe(first.txHash);
    expect(await h.db.selectFrom("sponsorship").selectAll().where("tx_hash", "=", first.txHash).execute()).toHaveLength(1);
  });

  it("lists invoice requests and attaches a valid invoice from the payee's own node", async () => {
    const { accountId, cookie } = await h.login("tester");
    await inject("POST", "/api/me/node", cookie, { pubkey: PK("7"), ckbAddress: ADDR });
    h.hub.addPayee(PK("7"));
    const description = `proba:v1:bonus:${randomUUID()}:${randomUUID()}:${"9".repeat(64)}`;
    const payout = await h.db.insertInto("payout").values({ payee_account_id: accountId, payee_pubkey: PK("7"), kind: "bonus", amount_shannons: 50n, status: "needs_invoice", description }).returning("id").executeTakeFirstOrThrow();
    const reqs = (await inject("GET", "/api/me/invoice-requests", cookie)).json().requests;
    expect(reqs).toEqual([{ payoutId: payout.id, amountShannons: "50", description, kind: "bonus" }]);
    const { paymentHash, preimage } = newPreimage();
    const wrong = fakeInvoice({ amount: 49n, paymentHash, description, payeePubkey: PK("7") });
    expect((await inject("POST", `/api/payouts/${payout.id}/invoice`, cookie, { invoice: wrong })).json().error.code).toBe("wrong_amount");
    const right = fakeInvoice({ amount: 50n, paymentHash, description, payeePubkey: PK("7"), preimage });
    expect((await inject("POST", `/api/payouts/${payout.id}/invoice`, cookie, { invoice: right })).statusCode).toBe(200);
    await h.payouts.settle();
    expect((await h.db.selectFrom("payout").select("status").where("id", "=", payout.id).executeTakeFirstOrThrow()).status).toBe("paid");
    const other = await h.login("tester");
    expect((await inject("POST", `/api/payouts/${payout.id}/invoice`, other.cookie, { invoice: right })).statusCode).toBe(404);
  });
});

describe("funding routes", () => {
  it("lets only the owning builder request tranches and returns pinned send parameters", async () => {
    const owner = await h.login("builder");
    const c = await h.db.insertInto("campaign").values({ slug: `s-${randomUUID().slice(0, 6)}`, builder_id: owner.accountId, template: "validation_pack", title: "T", app_url: "https://x.example", ckb_usd_rate: "0.00122651", tester_cap: 2 }).returning("id").executeTakeFirstOrThrow();
    await h.db.insertInto("step_def").values({ campaign_id: c.id, position: 1, kind: "first_run", title: "F", instructions: "I", builder_price_usd: "1", tester_payout_shannons: 100n * 100_000_000n, reviewer: "builder", dispute_rule: "none", max_per_tester: 1 }).execute();
    const tester = await h.login("tester");
    expect((await inject("POST", `/api/campaigns/${c.id}/tranches`, tester.cookie, { count: 2 })).statusCode).toBe(403);
    const other = await h.login("builder");
    expect((await inject("POST", `/api/campaigns/${c.id}/tranches`, other.cookie, { count: 2 })).statusCode).toBe(403);
    expect((await inject("POST", `/api/campaigns/${c.id}/tranches`, owner.cookie, { count: 11 })).statusCode).toBe(400);
    const r = (await inject("POST", `/api/campaigns/${c.id}/tranches`, owner.cookie, { count: 2 })).json();
    expect(r.tranches).toHaveLength(2);
    expect(r.tranches[0].sendParams.tlc_expiry_limit).toMatch(/^0x[0-9a-f]+$/);
    h.hub.receiveHold(r.tranches[0].paymentHash, PK("e"), 10 * 86_400_000);
    const checked = (await inject("POST", `/api/campaigns/${c.id}/tranches/check`, owner.cookie)).json();
    expect(checked.tranches.map((t: { status: string }) => t.status)).toEqual(["received", "requested"]);
    expect(checked.tranches[0].sendParams).toBeNull();
  });
});
