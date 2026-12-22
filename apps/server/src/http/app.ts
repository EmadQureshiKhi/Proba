import Fastify, { type FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { ZodError } from "zod";
import type { Ctx } from "../context.js";
import { RpcRemoteError, RpcTransportError } from "../fiber/rpc.js";
import { ApiError } from "./errors.js";
import { hubRoutes } from "./routes/hub.js";
import { meRoutes } from "./routes/me.js";
import { labRoutes } from "./routes/lab.js";
import { streamRoutes } from "./routes/stream.js";
import { authRoutes } from "./routes/auth.js";

export type RouteModule = (app: FastifyInstance, ctx: Ctx) => void;

const isLoopbackAddress = (a: string) => a === "::1" || /^(::ffff:)?127\./.test(a);

/**
 * Which addresses in the X-Forwarded-For chain are our own proxies. Hop 0 is the socket peer and must be loopback
 * (the API listens behind Caddy on this host); hops 1..n-1 are the next proxies out. The first untrusted address
 * is req.ip, so a client cannot pick its own address by prepending entries.
 */
export function proxyTrust(hops: number): (address: string, hop: number) => boolean {
  return (address, hop) => hop < hops && (hop > 0 || isLoopbackAddress(address));
}

/** Names the first field that is wrong: "Price: Too big: expected number to be <=100". */
function invalidMessage(err: ZodError): string {
  const first = err.issues[0];
  if (!first) return "The request is not valid.";
  const field = first.path.filter((p) => typeof p === "string").at(-1);
  const name = field ? String(field).replace(/([A-Z])/g, " $1").toLowerCase() : "";
  const more = err.issues.length > 1 ? ` (and ${err.issues.length - 1} more)` : "";
  return `${name ? `${name[0]!.toUpperCase()}${name.slice(1)}: ` : ""}${first.message}${more}`;
}

/** Builds the API (and, in production, the static SPA) on one origin with cross-origin isolation. */
export async function buildApp(ctx: Ctx, extraRoutes: RouteModule[] = []): Promise<FastifyInstance> {
  const app = Fastify({
    logger: ctx.env.NODE_ENV === "test" ? false : { level: "info", redact: ["req.headers.cookie"] },
    trustProxy: proxyTrust(ctx.env.PROBA_TRUST_PROXY),
    bodyLimit: 1_048_576,
    // Shown to people when something breaks and searchable in the log, so it must not restart at 1 with the process.
    genReqId: () => randomBytes(4).toString("hex"),
  });

  app.addHook("onSend", async (_req, reply) => {
    // The browser Fiber node needs SharedArrayBuffer, so every response is cross-origin isolated.
    reply.header("Cross-Origin-Opener-Policy", "same-origin");
    reply.header("Cross-Origin-Embedder-Policy", "require-corp");
    reply.header("Cross-Origin-Resource-Policy", "same-origin");
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Referrer-Policy", "same-origin");
  });

  await app.register(cookie);
  await app.register(rateLimit, { global: true, max: 600, timeWindow: "1 minute" });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ApiError) {
      return reply.status(err.statusCode).send({ error: { code: err.code, message: err.message, details: err.details } });
    }
    if (err instanceof ZodError) {
      return reply.status(400).send({ error: { code: "invalid_request", message: invalidMessage(err), details: err.issues } });
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status === 429) {
      return reply.status(429).send({ error: { code: "rate_limited", message: "Too many requests from this connection. Wait a minute and try again." } });
    }
    if (status && status < 500) {
      return reply.status(status).send({ error: { code: "request_error", message: (err as Error).message } });
    }
    req.log.error(err);
    if (err instanceof RpcTransportError) {
      return reply.status(503).send({ error: { code: "node_unavailable", message: "Proba's Fiber node is not answering right now. Try again in a minute." } });
    }
    if (err instanceof RpcRemoteError) {
      return reply.status(502).send({ error: { code: "node_refused", message: `Proba's Fiber node refused this. Try again in a minute; if it keeps happening, tell us reference ${req.id}.` } });
    }
    return reply.status(500).send({ error: { code: "internal", message: `Proba hit a problem it did not expect. Try again; if it keeps happening, tell us reference ${req.id}.` } });
  });

  for (const routes of [hubRoutes, authRoutes, meRoutes, streamRoutes, ...extraRoutes]) routes(app, ctx);
  if (ctx.env.PROBA_LAB) labRoutes(app, ctx);

  const staticDir = ctx.env.PROBA_STATIC_DIR;
  if (staticDir && existsSync(staticDir)) {
    await app.register(fastifyStatic, { root: staticDir, wildcard: false });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith("/api/")) return reply.status(404).send({ error: { code: "not_found", message: "Not found" } });
      return reply.sendFile("index.html");
    });
  }
  return app;
}
