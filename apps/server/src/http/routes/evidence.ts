/**
 * Evidence recordings: streamed upload (hashed while written, never buffered whole) and private playback
 * with HTTP Range support for the campaign's builder, the submitting tester and operators.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { createReadStream } from "node:fs";
import { stat, unlink } from "node:fs/promises";
import { Readable } from "node:stream";
import { STEP_RULES, type EvidenceUploadDto } from "@proba/shared";
import type { Ctx } from "../../context.js";
import type { RouteModule } from "../app.js";
import { ownedClaim } from "../../services/claims.js";
import {
  EVIDENCE_MIME_TYPES,
  MAX_UPLOAD_BYTES,
  MAX_UPLOADS_PER_PROOF,
  UploadTooLarge,
  parseRange,
  uploadDir,
  uploadPath,
  writeUpload,
} from "../../services/evidence.js";
import { ApiError, badRequest, conflict, forbidden, notFound } from "../errors.js";
import { requireAccount } from "../session.js";
import { stepProof } from "../../services/proofs.js";
import { issueUploadTicket, verifyUploadTicket } from "../../services/upload-ticket.js";
import type { Account, StepDef } from "../../db/types.js";
import { idParam } from "./params.js";

const ALLOWED = new Set<string>(EVIDENCE_MIME_TYPES);

function mimeOf(req: FastifyRequest): string {
  return String(req.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
}

function declaredDuration(req: FastifyRequest): number | null {
  const raw = req.headers["x-proba-duration-s"];
  if (raw === undefined) return null;
  const v = Number(Array.isArray(raw) ? raw[0] : raw);
  if (!Number.isFinite(v) || v < 0 || v > 3600) throw badRequest("bad_duration", "The recording length is not valid.");
  return Math.round(v * 100) / 100;
}

/** Which proof of the step this recording answers (`?proof=p1` on custom steps); null for a built-in step's one recording. */
function recordingProof(req: FastifyRequest, step: StepDef): string | null {
  if (step.kind !== "custom") {
    if (!STEP_RULES[step.kind].recording) throw badRequest("no_recording", "This step takes no recording.");
    return null;
  }
  const id = String((req.query as { proof?: unknown }).proof ?? "");
  const proof = stepProof(step, id);
  if (proof?.type !== "recording") throw badRequest("no_recording", "This step takes no recording here.");
  return proof.id;
}

function sizeLabel(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

export function evidenceRoutesWith(opts: { maxBytes?: number } = {}): RouteModule {
  const maxBytes = opts.maxBytes ?? MAX_UPLOAD_BYTES;
  return (app: FastifyInstance, ctx: Ctx) => {
    // The sites allowed to upload straight to this host: a comma-separated list, so a new domain and the old one both work.
    const uploadOrigins = (ctx.env.PROBA_UPLOAD_ORIGIN ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    const cors = (reply: { header: (k: string, v: string) => unknown }, origin: string | undefined) => {
      if (!uploadOrigins.length) return;
      reply.header("access-control-allow-origin", origin && uploadOrigins.includes(origin) ? origin : uploadOrigins[0]!);
      reply.header("access-control-allow-methods", "POST, OPTIONS");
      reply.header("access-control-allow-headers", "content-type, x-proba-duration-s, authorization");
      reply.header("access-control-max-age", "600");
      reply.header("vary", "origin");
    };

    /** A short-lived ticket to upload this claim's recording straight to the API host. */
    app.post("/api/claims/:id/upload-ticket", async (req) => {
      const account = await requireAccount(ctx, req, "tester");
      const { claim } = await ownedClaim(ctx.db, account.id, idParam(req, "Claim not found"));
      const { token, expiresAt } = issueUploadTicket(account.id, claim.id);
      const base = ctx.env.PROBA_UPLOAD_BASE_URL ?? "";
      return { url: `${base}/api/claims/${claim.id}/evidence`, token, expiresAt: expiresAt.toISOString() };
    });

    app.options("/api/claims/:id/evidence", async (req, reply) => {
      cors(reply, req.headers.origin);
      return reply.status(204).send();
    });

    /** The tester behind this upload: their session cookie, or an upload ticket for this claim. */
    const uploader = async (req: FastifyRequest): Promise<Account> => {
      const auth = String(req.headers.authorization ?? "");
      if (auth.startsWith("Bearer ")) {
        const accountId = verifyUploadTicket(auth.slice(7), idParam(req, "Claim not found"));
        if (!accountId) throw new ApiError(401, "bad_ticket", "This upload link expired. Try the upload again.");
        const acct = await ctx.db.selectFrom("account").selectAll().where("id", "=", accountId).executeTakeFirst();
        if (!acct) throw new ApiError(401, "bad_ticket", "This upload link expired. Try the upload again.");
        return acct;
      }
      return requireAccount(ctx, req, "tester");
    };

    void app.register(async (scope) => {
      // Video bodies reach the handler as the raw stream; nothing buffers them in memory.
      scope.addContentTypeParser([...EVIDENCE_MIME_TYPES], (_req, payload, done) => done(null, payload));

      scope.post(
        "/api/claims/:id/evidence",
        {
          onRequest: async (req, reply) => {
            cors(reply, req.headers.origin);
            const mime = mimeOf(req);
            if (!ALLOWED.has(mime)) throw new ApiError(415, "unsupported_type", "Upload a WebM, MP4, MOV or MKV video.");
            // MediaRecorder sends types like `video/webm;codecs=vp9,opus`, which is not valid header syntax
            // (unquoted comma) and which Fastify would refuse before parsing. Keep the media type only.
            req.headers["content-type"] = mime;
            const len = Number(req.headers["content-length"] ?? 0);
            if (len > maxBytes) throw new ApiError(413, "too_large", `Recordings are limited to ${sizeLabel(maxBytes)}.`);
          },
        },
        async (req, reply) => {
          const account = await uploader(req);
          const now = new Date();
          const { claim, step } = await ownedClaim(ctx.db, account.id, idParam(req, "Claim not found"));
          const proofId = recordingProof(req, step);
          if (claim.status !== "active" || claim.expires_at.getTime() <= now.getTime()) {
            throw conflict("claim_not_active", "This claim is no longer open. Start the step again.");
          }
          const n = await ctx.db
            .selectFrom("evidence_upload")
            .select((eb) => eb.fn.countAll<string>().as("n"))
            .where("claim_id", "=", claim.id)
            .where("proof_id", "is not distinct from", proofId)
            .where("deleted_at", "is", null)
            .executeTakeFirstOrThrow();
          if (Number(n.n) >= MAX_UPLOADS_PER_PROOF) throw conflict("too_many_uploads", "Too many uploads for this step.");
          const durationS = declaredDuration(req);
          if (!(req.body instanceof Readable)) throw badRequest("no_body", "Send the recording as the request body.");
          const dir = uploadDir(ctx);
          let stored;
          try {
            stored = await writeUpload(req.body, dir, maxBytes);
          } catch (err) {
            if (err instanceof UploadTooLarge) {
              // The rest of the body is never read; close the connection after answering.
              reply.header("connection", "close");
              throw new ApiError(413, "too_large", `Recordings are limited to ${sizeLabel(maxBytes)}.`);
            }
            throw err;
          }
          if (stored.bytes === 0) throw badRequest("empty_upload", "The recording is empty.");
          try {
            await ctx.db
              .insertInto("evidence_upload")
              .values({ id: stored.id, claim_id: claim.id, sha256: stored.sha256, object_key: stored.id, bytes: stored.bytes, mime: mimeOf(req), duration_s: durationS, proof_id: proofId })
              .execute();
          } catch (err) {
            await unlink(uploadPath(dir, stored.id)).catch(() => undefined);
            throw err;
          }
          reply.status(201);
          const dto: EvidenceUploadDto = { uploadId: stored.id, sha256: stored.sha256, bytes: stored.bytes, durationS };
          return dto;
        },
      );
    });

    app.get("/api/evidence/:id", async (req, reply) => {
      const account = await requireAccount(ctx, req);
      const id = idParam(req, "Recording not found");
      const row = await ctx.db
        .selectFrom("evidence_upload as u")
        .innerJoin("claim as c", "c.id", "u.claim_id")
        .innerJoin("enrollment as e", "e.id", "c.enrollment_id")
        .innerJoin("campaign as k", "k.id", "e.campaign_id")
        .select(["u.id", "u.object_key", "u.mime", "u.deleted_at", "e.tester_id", "k.builder_id"])
        .where("u.id", "=", id)
        .executeTakeFirst();
      if (!row) throw notFound("Recording not found");
      if (account.role !== "operator" && account.id !== row.tester_id && account.id !== row.builder_id) throw forbidden("Only the builder and the tester can view this recording.");
      if (row.deleted_at || !row.object_key) throw new ApiError(410, "evidence_deleted", "This recording was deleted. Its hash is kept.");
      const file = uploadPath(uploadDir(ctx), row.object_key);
      const st = await stat(file).catch(() => null);
      if (!st) throw new ApiError(410, "evidence_deleted", "This recording is no longer stored. Its hash is kept.");
      reply
        .header("accept-ranges", "bytes")
        .header("content-type", row.mime)
        .header("cache-control", "private, no-store")
        .header("content-disposition", "inline");
      const range = parseRange(req.headers.range, st.size);
      if (range === "invalid") {
        return reply
          .status(416)
          .header("content-range", `bytes */${st.size}`)
          .header("content-type", "application/json; charset=utf-8")
          .send({ error: { code: "range_not_satisfiable", message: "The requested range is not available." } });
      }
      if (range) {
        reply.status(206).header("content-range", `bytes ${range.start}-${range.end}/${st.size}`).header("content-length", range.end - range.start + 1);
        return reply.send(createReadStream(file, { start: range.start, end: range.end }));
      }
      reply.header("content-length", st.size);
      return reply.send(createReadStream(file));
    });
  };
}

export const evidenceRoutes: RouteModule = evidenceRoutesWith();
