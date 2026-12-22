/**
 * Evidence files: streamed upload (hashed while written, never buffered whole) or upload in parts that survives a lost
 * connection, and private playback with HTTP Range support for the campaign's builder, the submitting tester and operators.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { Readable } from "node:stream";
import { StartUploadBody, UPLOAD_PART_BYTES } from "@proba/shared";
import type { Ctx } from "../../context.js";
import type { RouteModule } from "../app.js";
import { ownedClaim } from "../../services/claims.js";
import { UploadTooLarge, copyPath, parseRange, uploadDir, uploadPath, writeUpload } from "../../services/evidence.js";
import { addPart, assertOpenClaim, assertRoom, finishUpload, needsParts, removeUnstored, startUpload, takeIn, tooLarge, uploadTarget, withdrawUpload, type UploadTarget } from "../../services/uploads.js";
import { ApiError, badRequest, forbidden, notFound } from "../errors.js";
import { requireAccount } from "../session.js";
import { issueUploadTicket, verifyUploadTicket } from "../../services/upload-ticket.js";
import type { Account } from "../../db/types.js";
import { idParam } from "./params.js";

/** The bytes decide what a file is; this only turns away what does not even claim to be a video or a picture. */
const TAKEN = /^(video|image)\/[a-z0-9.+-]+$/;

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

export function evidenceRoutesWith(opts: { maxBytes?: number } = {}): RouteModule {
  return (app: FastifyInstance, ctx: Ctx) => {
    // The sites allowed to upload straight to this host: a comma-separated list, so a new domain and the old one both work.
    const uploadOrigins = (ctx.env.PROBA_UPLOAD_ORIGIN ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    const cors = (reply: FastifyReply, origin: string | undefined) => {
      if (!uploadOrigins.length) return;
      reply.header("access-control-allow-origin", origin && uploadOrigins.includes(origin) ? origin : uploadOrigins[0]!);
      reply.header("access-control-allow-methods", "POST, PUT, OPTIONS");
      reply.header("access-control-allow-headers", "content-type, x-proba-duration-s, authorization");
      reply.header("access-control-max-age", "600");
      reply.header("vary", "origin");
    };

    /** A short-lived ticket to upload this claim's files straight to the API host. */
    app.post("/api/claims/:id/upload-ticket", async (req) => {
      const account = await requireAccount(ctx, req, "tester");
      const { claim } = await ownedClaim(ctx.db, account.id, idParam(req, "Claim not found"));
      const { token, expiresAt } = issueUploadTicket(account.id, claim.id);
      const base = `${ctx.env.PROBA_UPLOAD_BASE_URL ?? ""}/api/claims/${claim.id}`;
      return { url: `${base}/evidence`, partsUrl: `${base}/uploads`, token, expiresAt: expiresAt.toISOString() };
    });

    for (const path of ["/api/claims/:id/evidence", "/api/claims/:id/uploads", "/api/claims/:id/uploads/:uploadId", "/api/claims/:id/uploads/:uploadId/finish"]) {
      app.options(path, async (req, reply) => {
        cors(reply, req.headers.origin);
        return reply.status(204).send();
      });
    }

    /** The tester behind this upload: their session cookie, or an upload ticket for this claim. */
    const uploader = async (req: FastifyRequest): Promise<Account> => {
      const auth = String(req.headers.authorization ?? "");
      if (auth.startsWith("Bearer ")) {
        const accountId = verifyUploadTicket(auth.slice(7), idParam(req, "Claim not found"));
        const acct = accountId ? await ctx.db.selectFrom("account").selectAll().where("id", "=", accountId).executeTakeFirst() : undefined;
        if (!acct) throw new ApiError(401, "bad_ticket", "This upload link expired. Try the upload again.");
        return acct;
      }
      return requireAccount(ctx, req, "tester");
    };
    /** The uploader's own open claim. */
    const openClaim = async (req: FastifyRequest) => {
      const account = await uploader(req);
      const { claim, step } = await ownedClaim(ctx.db, account.id, idParam(req, "Claim not found"));
      assertOpenClaim(claim, step, new Date());
      return { account, claim, step };
    };
    const uploadIdOf = (req: FastifyRequest) => idParam(req, "This upload is no longer open. Start it again.", "uploadId");

    void app.register(async (scope) => {
      // File bodies reach the handler as the raw stream; nothing buffers them in memory.
      scope.addContentTypeParser(TAKEN, (_req: FastifyRequest, payload: unknown, done: (err: null, body: unknown) => void) => done(null, payload));

      scope.post(
        "/api/claims/:id/evidence",
        {
          onRequest: async (req, reply) => {
            cors(reply, req.headers.origin);
            const mime = mimeOf(req);
            if (!TAKEN.test(mime)) throw new ApiError(415, "unsupported_type", "Upload a video (MP4, MOV or WebM) or a picture (PNG, JPEG or WebP).");
            // MediaRecorder sends types like `video/webm;codecs=vp9,opus`, which is not valid header syntax
            // (unquoted comma) and which Fastify would refuse before parsing. Keep the media type only.
            req.headers["content-type"] = mime;
          },
        },
        async (req, reply) => {
          const { account, claim, step } = await openClaim(req);
          const t: UploadTarget = uploadTarget(step, (req.query as { proof?: unknown }).proof, opts.maxBytes);
          const declaredS = declaredDuration(req);
          // One request takes small files only: larger ones come in parts, which check the disk as they grow.
          const maxBytes = Math.min(t.maxBytes, UPLOAD_PART_BYTES);
          const refuse = () => (t.maxBytes > UPLOAD_PART_BYTES ? needsParts() : tooLarge(t));
          const declared = Number(req.headers["content-length"] ?? 0);
          if (declared > maxBytes) throw refuse();
          await assertRoom(ctx, account, claim, t, declared || maxBytes);
          if (!(req.body instanceof Readable)) throw badRequest("no_body", "Send the file as the request body.");
          let stored;
          try {
            stored = await writeUpload(req.body, uploadDir(ctx), maxBytes);
          } catch (err) {
            if (!(err instanceof UploadTooLarge)) throw err;
            // The rest of the body is never read; close the connection after answering.
            reply.header("connection", "close");
            throw refuse();
          }
          if (stored.bytes === 0) throw badRequest("empty_upload", "The file is empty.");
          const { id } = stored;
          const dto = await takeIn(ctx, claim, t, { ...stored, declaredS }).catch(async (err: unknown) => {
            // The whole file comes again with the next try.
            await removeUnstored(ctx, id).catch(() => undefined);
            throw err;
          });
          return reply.status(201).send(dto);
        },
      );
    });

    // ---------- The same in parts ----------

    app.post("/api/claims/:id/uploads", { onRequest: async (req, reply) => cors(reply, req.headers.origin) }, async (req) => {
      const { account, claim, step } = await openClaim(req);
      const body = StartUploadBody.parse(req.body);
      return startUpload(ctx, account, claim, uploadTarget(step, body.proof, opts.maxBytes), body);
    });

    void app.register(async (scope) => {
      scope.addContentTypeParser("application/octet-stream", { parseAs: "buffer", bodyLimit: UPLOAD_PART_BYTES }, (_req, body, done) => done(null, body));
      const claims = new WeakMap<FastifyRequest, Awaited<ReturnType<typeof openClaim>>>();
      scope.put(
        "/api/claims/:id/uploads/:uploadId",
        {
          bodyLimit: UPLOAD_PART_BYTES,
          // A part is held in memory, so nobody sends one before they are known.
          onRequest: async (req, reply) => {
            cors(reply, req.headers.origin);
            claims.set(req, await openClaim(req));
          },
        },
        async (req) => {
          const offset = Number((req.query as { offset?: string }).offset);
          if (!Number.isSafeInteger(offset) || offset < 0) throw badRequest("bad_offset", "Say where this part starts.");
          if (!Buffer.isBuffer(req.body) || !req.body.length) throw badRequest("no_body", "Send the part as the request body.");
          return addPart(ctx, claims.get(req)!.claim, uploadIdOf(req), offset, req.body);
        },
      );
    });

    app.post("/api/claims/:id/uploads/:uploadId/finish", { onRequest: async (req, reply) => cors(reply, req.headers.origin) }, async (req) => {
      const { claim, step } = await openClaim(req);
      return finishUpload(ctx, claim, step, uploadIdOf(req));
    });

    app.delete("/api/evidence/:id", async (req, reply) => {
      const account = await requireAccount(ctx, req, "tester");
      await withdrawUpload(ctx, account.id, idParam(req, "File not found"), new Date());
      return reply.status(204).send();
    });

    app.get("/api/evidence/:id", async (req, reply) => {
      const account = await requireAccount(ctx, req);
      const id = idParam(req, "File not found");
      const row = await ctx.db
        .selectFrom("evidence_upload as u")
        .innerJoin("claim as c", "c.id", "u.claim_id")
        .innerJoin("enrollment as e", "e.id", "c.enrollment_id")
        .innerJoin("campaign as k", "k.id", "e.campaign_id")
        .select(["u.id", "u.object_key", "u.mime", "u.sha256", "u.copy_state", "u.copy_mime", "u.deleted_at", "e.tester_id", "k.builder_id"])
        .where("u.id", "=", id)
        .executeTakeFirst();
      if (!row) throw notFound("File not found");
      if (account.role !== "operator" && account.id !== row.tester_id && account.id !== row.builder_id) throw forbidden("Only the builder and the tester can see this file.");
      if (row.deleted_at || !row.object_key) throw new ApiError(410, "evidence_deleted", "This file was deleted. Its hash is kept.");
      // `original=1`: the file exactly as handed in, whose hash is the evidence.
      const original = (req.query as { original?: string }).original === "1";
      const copy = !original && row.copy_state === "ready";
      const file = copy ? copyPath(uploadDir(ctx), row.object_key) : uploadPath(uploadDir(ctx), row.object_key);
      const mime = copy ? row.copy_mime! : row.mime;
      const st = await stat(file).catch(() => null);
      if (!st) throw new ApiError(410, "evidence_deleted", "This file is no longer stored. Its hash is kept.");
      const ext = mime === "video/quicktime" ? "mov" : mime.split("/")[1]!;
      reply
        .header("accept-ranges", "bytes")
        .header("content-type", mime)
        .header("cache-control", "private, no-store")
        .header("content-disposition", original ? `attachment; filename="proba-${row.sha256.slice(0, 12)}.${ext}"` : "inline");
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
