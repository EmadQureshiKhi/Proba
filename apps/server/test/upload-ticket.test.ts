import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { ALL_ROUTES, call, claim, enroll, liveCampaign, makeTester, setup, stepOf, type TestEnv, type User } from "./fixtures.js";
import { issueUploadTicket, verifyUploadTicket } from "../src/services/upload-ticket.js";

let env: TestEnv;
let builder: User;
let campaignId: string;
let firstRunStepId: string;

beforeAll(async () => {
  env = await setup({ routes: ALL_ROUTES, env: { PROBA_UPLOAD_ORIGIN: "https://app.example", PROBA_UPLOAD_BASE_URL: "https://api.example" } });
  builder = await env.h.login("builder");
  const live = await liveCampaign(env.h, builder);
  campaignId = live.id;
  firstRunStepId = stepOf(live, "first_run").id;
});
afterAll(async () => env.close());

async function openClaim() {
  const tester = await makeTester(env.h);
  await enroll(env.h, tester, campaignId);
  return { tester, c: await claim(env.h, tester, firstRunStepId) };
}

describe("upload tickets", () => {
  it("signs a ticket for one claim and refuses it for another claim or after expiry", () => {
    const { token } = issueUploadTicket("acct", "claim-1", 1_000);
    expect(verifyUploadTicket(token, "claim-1", 2_000)).toBe("acct");
    expect(verifyUploadTicket(token, "claim-2", 2_000)).toBeNull();
    expect(verifyUploadTicket(token, "claim-1", 1_000 + 16 * 60_000)).toBeNull();
    expect(verifyUploadTicket(`${token}x`, "claim-1", 2_000)).toBeNull();
  });

  it("issues a ticket URL on the API host and accepts a cookie-less upload with it", async () => {
    const { tester, c } = await openClaim();
    const t = await call<{ url: string; token: string }>(env.h, "POST", `/api/claims/${c.id}/upload-ticket`, { user: tester });
    expect(t.status).toBe(200);
    expect(t.body.url).toBe(`https://api.example/api/claims/${c.id}/evidence`);
    const res = await env.h.app.inject({
      method: "POST",
      url: `/api/claims/${c.id}/evidence`,
      headers: { authorization: `Bearer ${t.body.token}`, "content-type": "video/webm", "x-proba-duration-s": "75", origin: "https://app.example" },
      payload: randomBytes(4096),
    });
    expect(res.statusCode).toBe(201);
    expect(res.headers["access-control-allow-origin"]).toBe("https://app.example");
  });

  it("answers the CORS preflight for the upload route", async () => {
    const res = await env.h.app.inject({ method: "OPTIONS", url: "/api/claims/00000000-0000-4000-8000-000000000000/evidence", headers: { origin: "https://app.example" } });
    expect(res.statusCode).toBe(204);
    expect(res.headers["access-control-allow-headers"]).toContain("authorization");
  });

  it("refuses a ticket for someone else's claim, and a forged ticket", async () => {
    const a = await openClaim();
    const b = await openClaim();
    const t = await call<{ token: string }>(env.h, "POST", `/api/claims/${a.c.id}/upload-ticket`, { user: a.tester });
    const wrong = await env.h.app.inject({ method: "POST", url: `/api/claims/${b.c.id}/evidence`, headers: { authorization: `Bearer ${t.body.token}`, "content-type": "video/webm" }, payload: randomBytes(10) });
    expect(wrong.statusCode).toBe(401);
    const forged = await env.h.app.inject({ method: "POST", url: `/api/claims/${a.c.id}/evidence`, headers: { authorization: "Bearer abc.def", "content-type": "video/webm" }, payload: randomBytes(10) });
    expect(forged.statusCode).toBe(401);
    expect((await call(env.h, "POST", `/api/claims/${a.c.id}/upload-ticket`, { user: b.tester })).status).toBe(404);
  });
});
