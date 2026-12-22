/**
 * Evidence upload with progress. fetch() has no upload progress, so this uses XMLHttpRequest.
 * Small files go in one request. Large ones go in parts: when the connection drops, the upload waits for it and goes on
 * from the last part the server has, also after the page was closed and the same file is chosen again.
 */
import { UPLOAD_PART_BYTES, type EvidenceUploadDto, type UploadPartsDto } from "@proba/shared";
import { ApiCallError } from "./client";
import { tester } from "./endpoints";

export interface UploadHandle {
  promise: Promise<EvidenceUploadDto>;
  abort(): void;
}

export interface UploadOptions {
  contentType: string;
  /** Of the file's bytes: how the server finds an unfinished upload of the same file. */
  sha256: string;
  durationS: number | null;
  /** Custom steps take several files; the server has to know which proof this one is for. */
  proofId?: string;
  onProgress?: (fraction: number) => void;
  /** True while the connection is down and the upload waits to go on. */
  onWaiting?: (waiting: boolean) => void;
}

interface Ticket {
  url: string;
  partsUrl?: string;
  token: string;
}

/**
 * Large recordings go straight to the API host with a short-lived upload ticket, so they never pass through the
 * frontend host's proxy (which may cap request bodies). Without a ticket the upload uses the same-origin path and the
 * session cookie.
 */
async function ticketFor(claimId: string): Promise<Ticket | null> {
  try {
    const res = await fetch(`/api/claims/${encodeURIComponent(claimId)}/upload-ticket`, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: "{}" });
    if (!res.ok) return null;
    return (await res.json()) as Ticket;
  } catch {
    return null;
  }
}

/** Waits between tries, in seconds; after the last one the tester decides whether to go on. */
const WAITS_S = [1, 2, 4, 8, 15, 15, 30, 30, 60];
/** No answer, a proxy whose server is restarting, or too many requests: the same request can work in a moment. */
const worthRetrying = (err: unknown): err is ApiCallError => err instanceof ApiCallError && err.code !== "aborted" && (err.status === 0 || err.status === 429 || (err.status >= 502 && err.status <= 504)) && err.code !== "upload_limit";

export function uploadEvidence(claimId: string, file: Blob, opts: UploadOptions): UploadHandle {
  const stop = new AbortController();
  const aborted = () => new ApiCallError(0, "aborted", "Upload cancelled.");
  let ticket: Ticket | null = null;

  function send<T>(method: string, url: string, body: Blob | string | null, headers: Record<string, string>, onSent?: (bytes: number) => void): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (stop.signal.aborted) return reject(aborted());
      const xhr = new XMLHttpRequest();
      const cancel = () => xhr.abort();
      stop.signal.addEventListener("abort", cancel, { once: true });
      xhr.open(method, url);
      if (ticket) xhr.setRequestHeader("authorization", `Bearer ${ticket.token}`);
      else xhr.withCredentials = true;
      for (const [k, v] of Object.entries(headers)) xhr.setRequestHeader(k, v);
      // Phones can leave a dead connection open for minutes without an error.
      let moved = Date.now() + (body === null ? 120_000 : 0);
      const watch = setInterval(() => {
        if (Date.now() - moved > 45_000) xhr.abort();
      }, 5000);
      xhr.upload.onprogress = (e) => {
        moved = Date.now();
        onSent?.(e.loaded);
      };
      // Everything is sent: a long file still takes a while to check.
      xhr.upload.onload = () => (moved = Date.now() + 120_000);
      xhr.onloadend = () => {
        clearInterval(watch);
        stop.signal.removeEventListener("abort", cancel);
      };
      xhr.onload = () => {
        let data: unknown;
        try {
          data = xhr.responseText ? JSON.parse(xhr.responseText) : {};
        } catch {
          data = {};
        }
        if (xhr.status >= 200 && xhr.status < 300) return resolve(data as T);
        const e = (data as { error?: { code?: string; message?: string; details?: unknown } }).error ?? {};
        reject(new ApiCallError(xhr.status, e.code ?? "http_error", e.message ?? "Proba's server did not answer. Try the upload again.", e.details));
      };
      const dropped = () => reject(stop.signal.aborted ? aborted() : new ApiCallError(0, "upload_dropped", "The connection dropped. Press Upload to go on from where it stopped."));
      xhr.onerror = dropped;
      xhr.onabort = dropped;
      xhr.send(body);
    });
  }

  /** Try until it works, waiting longer each time, and getting a new ticket when the old one ran out. */
  async function keepTrying<T>(what: () => Promise<T>): Promise<T> {
    for (let n = 0, renewed = false; ; ) {
      try {
        const r = await what();
        opts.onWaiting?.(false);
        return r;
      } catch (err) {
        if (err instanceof ApiCallError && err.code === "bad_ticket" && !renewed) {
          ticket = await ticketFor(claimId);
          renewed = true;
          continue;
        }
        if (!worthRetrying(err) || n >= WAITS_S.length) throw err;
        opts.onWaiting?.(true);
        await connection(WAITS_S[n]! * 1000, stop.signal);
        if (stop.signal.aborted) throw aborted();
        // Being offline is not a failed try: a phone may be in a tunnel for a while.
        if (navigator.onLine !== false) n++;
      }
    }
  }

  const query = opts.proofId ? `?proof=${encodeURIComponent(opts.proofId)}` : "";
  const progress = (sent: number) => opts.onProgress?.(Math.min(1, sent / file.size));

  async function whole(): Promise<EvidenceUploadDto> {
    const headers = { "content-type": opts.contentType, ...(opts.durationS !== null ? { "x-proba-duration-s": opts.durationS.toFixed(2) } : {}) };
    return keepTrying(() => send("POST", `${ticket?.url ?? tester.evidencePath(claimId)}${query}`, file, headers, progress));
  }

  async function inParts(): Promise<EvidenceUploadDto> {
    const base = () => ticket?.partsUrl ?? tester.partsPath(claimId);
    const json = { "content-type": "application/json" };
    const begin = () => keepTrying(() => send<UploadPartsDto>("POST", base(), JSON.stringify({ bytes: file.size, sha256: opts.sha256, proof: opts.proofId, durationS: opts.durationS ?? undefined }), json));
    let u = await begin();
    let restarted = false;
    for (;;) {
      try {
        while (u.received < file.size) {
          const from = u.received;
          progress(from);
          const part = file.slice(from, Math.min(file.size, from + u.partBytes));
          u = await keepTrying(() => send<UploadPartsDto>("PUT", `${base()}/${u.uploadId}?offset=${from}`, part, { "content-type": "application/octet-stream" }, (sent) => progress(from + sent)));
        }
        const id = u.uploadId;
        return await keepTrying(() => send<EvidenceUploadDto>("POST", `${base()}/${id}/finish`, null, {}));
      } catch (err) {
        // The server has more or less than this page thinks: an answer got lost, or the server restarted.
        const received = err instanceof ApiCallError && err.code === "wrong_offset" ? (err.details as { received?: number } | undefined)?.received : undefined;
        if (received !== undefined) u = { ...u, received };
        else if (err instanceof ApiCallError && err.code === "upload_gone" && !restarted) {
          restarted = true;
          u = await begin();
        } else throw err;
      }
    }
  }

  const promise = (async () => {
    ticket = await ticketFor(claimId);
    const dto = await (file.size > UPLOAD_PART_BYTES ? inParts() : whole());
    opts.onProgress?.(1);
    return dto;
  })();
  return { promise, abort: () => stop.abort() };
}

/** Wait this long, or while the device is offline until it is back. */
function connection(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(t);
      window.removeEventListener("online", done);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const t = setTimeout(() => {
      if (navigator.onLine !== false) done();
    }, ms);
    window.addEventListener("online", done);
    signal.addEventListener("abort", done);
  });
}
