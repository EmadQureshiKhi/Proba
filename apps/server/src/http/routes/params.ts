import type { FastifyRequest } from "fastify";
import { notFound } from "../errors.js";
import { isUuid } from "../../services/campaigns.js";

/** The `:id` path parameter as a UUID; anything else is a 404 rather than a database error. */
export function idParam(req: FastifyRequest, what = "Not found", name = "id"): string {
  const v = (req.params as Record<string, unknown> | undefined)?.[name];
  if (typeof v !== "string" || !isUuid(v)) throw notFound(what);
  return v.toLowerCase();
}

export function stringParam(req: FastifyRequest, name: string, what = "Not found"): string {
  const v = (req.params as Record<string, unknown> | undefined)?.[name];
  if (typeof v !== "string" || v.length === 0 || v.length > 100) throw notFound(what);
  return v;
}
