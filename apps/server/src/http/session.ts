import type { FastifyRequest } from "fastify";
import type { Ctx } from "../context.js";
import type { Account, AccountRole } from "../db/types.js";
import { sessionAccount } from "../services/auth.js";
import { forbidden, unauthorized } from "./errors.js";

export async function requireAccount(ctx: Ctx, req: FastifyRequest, role?: AccountRole | AccountRole[]): Promise<Account> {
  const account = await sessionAccount(ctx.db, req);
  if (!account) throw unauthorized();
  if (role) {
    const roles = Array.isArray(role) ? role : [role];
    if (!roles.includes(account.role) && account.role !== "operator") throw forbidden();
  }
  return account;
}
