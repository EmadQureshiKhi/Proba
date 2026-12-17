import type { FastifyInstance } from "fastify";
import { LoginVerifyBody, RegisterOptionsBody, RegisterVerifyBody } from "@proba/shared";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import type { Ctx } from "../../context.js";
import { createSession, destroySession } from "../../services/auth.js";
import { authenticationOptions, registrationOptions, verifyAuthentication, verifyRegistration } from "../../services/webauthn.js";

export function authRoutes(app: FastifyInstance, ctx: Ctx): void {
  const secure = ctx.env.PUBLIC_ORIGIN.startsWith("https://");
  const limited = { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } };

  app.post("/api/auth/register/options", limited, async (req) => {
    const body = RegisterOptionsBody.parse(req.body);
    return { options: await registrationOptions(ctx.db, ctx.env, body, req.headers.origin) };
  });

  app.post("/api/auth/register/verify", limited, async (req, reply) => {
    const { response } = RegisterVerifyBody.parse(req.body);
    const account = await verifyRegistration(ctx.db, ctx.env, response as unknown as RegistrationResponseJSON);
    await createSession(ctx.db, reply, account.id, secure);
    return { accountId: account.id };
  });

  app.post("/api/auth/login/options", limited, async (req) => ({ options: await authenticationOptions(ctx.db, ctx.env, req.headers.origin) }));

  app.post("/api/auth/login/verify", limited, async (req, reply) => {
    const { response } = LoginVerifyBody.parse(req.body);
    const account = await verifyAuthentication(ctx.db, ctx.env, response as unknown as AuthenticationResponseJSON);
    await createSession(ctx.db, reply, account.id, secure);
    return { accountId: account.id };
  });

  app.post("/api/auth/logout", async (req, reply) => {
    await destroySession(ctx.db, req, reply);
    return { ok: true };
  });
}
