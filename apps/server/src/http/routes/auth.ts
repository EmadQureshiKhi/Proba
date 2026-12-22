import type { FastifyInstance } from "fastify";
import { LoginOptionsBody, LoginVerifyBody, RegisterOptionsBody, RegisterVerifyBody } from "@proba/shared";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import type { Ctx } from "../../context.js";
import { browserOf, rememberBrowser } from "../../services/devices.js";
import { createSession, destroySession, sessionAccount } from "../../services/auth.js";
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
    await rememberBrowser(ctx.db, account.id, browserOf(req, reply, secure), new Date());
    return { accountId: account.id };
  });

  app.post("/api/auth/login/options", limited, async (req) => {
    const { unlock } = LoginOptionsBody.parse(req.body ?? {});
    const account = unlock ? await sessionAccount(ctx.db, req) : null;
    return { options: await authenticationOptions(ctx.db, ctx.env, req.headers.origin, account?.id) };
  });

  app.post("/api/auth/login/verify", limited, async (req, reply) => {
    const { response } = LoginVerifyBody.parse(req.body);
    const account = await verifyAuthentication(ctx.db, ctx.env, response as unknown as AuthenticationResponseJSON);
    await createSession(ctx.db, reply, account.id, secure);
    await rememberBrowser(ctx.db, account.id, browserOf(req, reply, secure), new Date());
    return { accountId: account.id };
  });

  app.post("/api/auth/logout", async (req, reply) => {
    await destroySession(ctx.db, req, reply);
    return { ok: true };
  });
}
