import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { loadEnv } from "../src/config/env.js";
import { buildApp } from "../src/http/app.js";
import type { Ctx } from "../src/context.js";

/** The app with only an echo route: req.ip is decided before any route or database is involved. */
async function echoApp(trustProxy?: string): Promise<FastifyInstance> {
  const env = loadEnv({ NODE_ENV: "test", PROBA_LAB: "0", PROBA_TRUST_PROXY: trustProxy });
  return buildApp({ env } as Ctx, [(app) => app.get("/test/ip", async (req) => ({ ip: req.ip }))]);
}

let app: FastifyInstance | null = null;
afterEach(async () => {
  await app?.close();
  app = null;
});

async function ipSeen(remoteAddress: string, forwardedFor?: string): Promise<string> {
  const res = await app!.inject({ method: "GET", url: "/test/ip", remoteAddress, headers: forwardedFor ? { "x-forwarded-for": forwardedFor } : {} });
  return res.json().ip;
}

describe("client address behind a reverse proxy", () => {
  it("trusts one loopback proxy by default, so a spoofed leftmost X-Forwarded-For is ignored", async () => {
    app = await echoApp();
    expect(await ipSeen("127.0.0.1", "6.6.6.6, 203.0.113.9")).toBe("203.0.113.9");
    expect(await ipSeen("127.0.0.1", "203.0.113.9")).toBe("203.0.113.9");
    expect(await ipSeen("127.0.0.1")).toBe("127.0.0.1");
  });

  it("ignores X-Forwarded-For from a client that is not the loopback proxy", async () => {
    app = await echoApp("1");
    expect(await ipSeen("198.51.100.5", "6.6.6.6")).toBe("198.51.100.5");
  });

  it("walks back as many hops as configured (Vercel, then Caddy)", async () => {
    app = await echoApp("2");
    expect(await ipSeen("127.0.0.1", "6.6.6.6, 203.0.113.9, 76.76.21.21")).toBe("203.0.113.9");
  });

  it("trusts no proxy at zero hops", async () => {
    app = await echoApp("0");
    expect(await ipSeen("127.0.0.1", "203.0.113.9")).toBe("127.0.0.1");
  });
});

describe("lab mode", () => {
  const lab = (origin: string, nodeEnv = "development") => () => loadEnv({ NODE_ENV: nodeEnv, PROBA_LAB: "1", PUBLIC_ORIGIN: origin });

  it.each(["http://localhost:42000", "http://127.0.0.1:42000", "http://[::1]:42000", "http://lab.localhost:42000", "https://LOCALHOST"])("is allowed for the loopback origin %s", (origin) => {
    expect(lab(origin)().PROBA_LAB).toBe(true);
  });

  it.each(["https://app.example.com", "http://localhost.evil.com", "http://evil-localhost", "http://127.0.0.1.nip.io", "http://10.0.0.5:42000", "not a url"])("is refused for the public origin %s", (origin) => {
    expect(lab(origin)).toThrow(/PROBA_LAB/);
  });

  it("is refused in production even on a loopback origin", () => {
    expect(lab("http://localhost:42000", "production")).toThrow(/PROBA_LAB/);
  });

  it("does not constrain the origin when lab mode is off", () => {
    expect(loadEnv({ NODE_ENV: "development", PROBA_LAB: "0", PUBLIC_ORIGIN: "https://app.example.com" }).PROBA_LAB).toBe(false);
  });
});
