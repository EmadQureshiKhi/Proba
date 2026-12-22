/**
 * Evidence upload with progress. fetch() has no upload progress, so this uses XMLHttpRequest.
 * The body is the raw file; the server re-hashes it and checks the duration header.
 */
import type { EvidenceUploadDto } from "@proba/shared";
import { ApiCallError } from "./client";
import { tester } from "./endpoints";

export interface UploadHandle {
  promise: Promise<EvidenceUploadDto>;
  abort(): void;
}

interface UploadTicket {
  url: string;
  token: string;
}

/**
 * Large recordings go straight to the API host with a short-lived upload ticket, so they never pass through the
 * frontend host's proxy (which may cap request bodies). Without a ticket (older server, mock mode) the upload
 * uses the same-origin path and the session cookie.
 */
async function ticketFor(claimId: string): Promise<UploadTicket | null> {
  try {
    const res = await fetch(`/api/claims/${encodeURIComponent(claimId)}/upload-ticket`, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: "{}" });
    if (!res.ok) return null;
    return (await res.json()) as UploadTicket;
  } catch {
    return null;
  }
}

export function uploadEvidence(
  claimId: string,
  file: Blob,
  opts: { contentType: string; durationS: number | null; proofId?: string; onProgress?: (fraction: number) => void },
): UploadHandle {
  const xhr = new XMLHttpRequest();
  let aborted = false;
  const promise = ticketFor(claimId).then(
    (ticket) =>
      new Promise<EvidenceUploadDto>((resolve, reject) => {
        if (aborted) return reject(new ApiCallError(0, "aborted", "Upload cancelled."));
        const url = ticket?.url ?? tester.evidencePath(claimId);
        // Custom steps take several files; the server has to know which proof this one is for.
        xhr.open("POST", opts.proofId ? `${url}${url.includes("?") ? "&" : "?"}proof=${encodeURIComponent(opts.proofId)}` : url);
        if (ticket) xhr.setRequestHeader("authorization", `Bearer ${ticket.token}`);
        else xhr.withCredentials = true;
        xhr.setRequestHeader("content-type", opts.contentType);
        if (opts.durationS !== null) xhr.setRequestHeader("x-proba-duration-s", opts.durationS.toFixed(2));
        xhr.upload.onprogress = (e) => {
          if (e.lengthComputable && e.total > 0) opts.onProgress?.(Math.min(1, e.loaded / e.total));
        };
        xhr.onload = () => {
          let data: unknown;
          try {
            data = xhr.responseText ? JSON.parse(xhr.responseText) : {};
          } catch {
            data = {};
          }
          if (xhr.status >= 200 && xhr.status < 300) {
            opts.onProgress?.(1);
            resolve(data as EvidenceUploadDto);
            return;
          }
          const e = (data as { error?: { code?: string; message?: string; details?: unknown } }).error ?? {};
          reject(new ApiCallError(xhr.status, e.code ?? "http_error", e.message ?? `Upload failed (HTTP ${xhr.status}).`, e.details));
        };
        xhr.onerror = () => reject(new ApiCallError(0, "network", "The upload stopped because the connection dropped. Try again."));
        xhr.onabort = () => reject(new ApiCallError(0, "aborted", "Upload cancelled."));
        xhr.send(file);
      }),
  );
  return {
    promise,
    abort: () => {
      aborted = true;
      xhr.abort();
    },
  };
}
