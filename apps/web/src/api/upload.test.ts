import { UPLOAD_PART_BYTES } from "@proba/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { uploadEvidence } from "./upload";

interface Sent {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: Blob | string | null;
}
type Answer = { status: number; json: unknown } | "dropped";

const sent: Sent[] = [];
let answer: (r: Sent, n: number) => Answer;
let tickets: number;

class FakeXhr {
  status = 0;
  responseText = "";
  withCredentials = false;
  upload: { onprogress?: (e: { loaded: number }) => void; onload?: () => void } = {};
  onload?: () => void;
  onerror?: () => void;
  onabort?: () => void;
  onloadend?: () => void;
  private r: Sent = { method: "", url: "", headers: {}, body: null };
  private over = false;
  open(method: string, url: string) {
    Object.assign(this.r, { method, url });
  }
  setRequestHeader(k: string, v: string) {
    this.r.headers[k] = v;
  }
  abort() {
    if (this.over) return;
    this.over = true;
    this.onabort?.();
    this.onloadend?.();
  }
  send(body: Blob | string | null) {
    this.r.body = body;
    sent.push(this.r);
    const a = answer(this.r, sent.length);
    void Promise.resolve().then(() => {
      if (this.over) return;
      this.over = true;
      if (a === "dropped") this.onerror?.();
      else {
        this.status = a.status;
        this.responseText = JSON.stringify(a.json);
        this.upload.onload?.();
        this.onload?.();
      }
      this.onloadend?.();
    });
  }
}

const big = new Blob([new Uint8Array(2 * UPLOAD_PART_BYTES + 10)]);
const done = { uploadId: "file", sha256: "aa", bytes: big.size, durationS: 65 };
const opts = { contentType: "video/mp4", sha256: "aa", durationS: 65, proofId: "p1" };
const error = (status: number, code: string, details?: unknown): Answer => ({ status, json: { error: { code, message: code, details } } });
const at = (received: number): Answer => ({ status: 200, json: { uploadId: "u1", received, partBytes: UPLOAD_PART_BYTES } });
const offsets = () => sent.filter((r) => r.method === "PUT").map((r) => Number(new URLSearchParams(r.url.split("?")[1]).get("offset")));

/** A server that keeps its place, like the real one. */
function server(start = 0) {
  let received = start;
  return (r: Sent): Answer => {
    if (r.url.endsWith("/finish")) return { status: 200, json: done };
    if (r.method === "PUT") received += (r.body as Blob).size;
    return at(received);
  };
}

/** Waits between tries pass at once, but still one after another. */
const every = globalThis.setInterval;
const stopEvery = globalThis.clearInterval;
let clock: ReturnType<typeof setInterval>;

beforeEach(() => {
  vi.useFakeTimers();
  clock = every(() => vi.advanceTimersByTime(1000), 1);
  sent.length = 0;
  tickets = 0;
  vi.stubGlobal("XMLHttpRequest", FakeXhr);
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("navigator", { onLine: true });
  vi.stubGlobal("fetch", async () => {
    tickets++;
    return new Response(JSON.stringify({ url: "https://api.test/evidence", partsUrl: "https://api.test/uploads", token: `t${tickets}` }), { status: 200 });
  });
});
afterEach(() => {
  stopEvery(clock);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("uploads", () => {
  it("sends a small file in one request, naming its proof and length", async () => {
    answer = () => ({ status: 200, json: done });
    await uploadEvidence("c1", new Blob(["x"]), opts).promise;
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ method: "POST", url: "https://api.test/evidence?proof=p1", headers: { authorization: "Bearer t1", "content-type": "video/mp4", "x-proba-duration-s": "65.00" } });
  });

  it("sends a large file in parts and then asks for it to be put together", async () => {
    answer = server();
    const seen: number[] = [];
    const r = await uploadEvidence("c1", big, { ...opts, onProgress: (f) => seen.push(f) }).promise;
    expect(r).toEqual(done);
    expect(JSON.parse(sent[0]!.body as string)).toEqual({ bytes: big.size, sha256: "aa", proof: "p1", durationS: 65 });
    expect(offsets()).toEqual([0, UPLOAD_PART_BYTES, 2 * UPLOAD_PART_BYTES]);
    expect((sent[3]!.body as Blob).size).toBe(10);
    expect(sent.at(-1)!.url).toBe("https://api.test/uploads/u1/finish");
    expect(seen.at(-1)).toBe(1);
  });

  it("goes on from what the server already has", async () => {
    answer = server(UPLOAD_PART_BYTES);
    await uploadEvidence("c1", big, opts).promise;
    expect(offsets()).toEqual([UPLOAD_PART_BYTES, 2 * UPLOAD_PART_BYTES]);
  });

  it("waits out a dropped connection and says so", async () => {
    const ok = server();
    let drops = 0;
    answer = (r) => (r.method === "PUT" && drops++ < 3 ? "dropped" : ok(r));
    const waiting: boolean[] = [];
    await uploadEvidence("c1", big, { ...opts, onWaiting: (w) => waiting.push(w) }).promise;
    expect(offsets()).toEqual([0, 0, 0, 0, UPLOAD_PART_BYTES, 2 * UPLOAD_PART_BYTES]);
    expect(waiting).toContain(true);
    expect(waiting.at(-1)).toBe(false);
  });

  it("takes the server's word for where it stopped when an answer was lost", async () => {
    const ok = server();
    let lost = false;
    answer = (r) => {
      if (r.method === "PUT" && offsets().length === 1) {
        ok(r);
        return "dropped";
      }
      if (r.method === "PUT" && !lost) {
        lost = true;
        return error(409, "wrong_offset", { received: UPLOAD_PART_BYTES });
      }
      return ok(r);
    };
    await uploadEvidence("c1", big, opts).promise;
    expect(offsets()).toEqual([0, 0, UPLOAD_PART_BYTES, 2 * UPLOAD_PART_BYTES]);
  });

  it("gets a new ticket when the old one ran out on the way", async () => {
    const ok = server();
    answer = (r) => (r.method === "PUT" && r.headers.authorization === "Bearer t1" ? error(401, "bad_ticket") : ok(r));
    await uploadEvidence("c1", big, opts).promise;
    expect(tickets).toBe(2);
  });

  it("starts again once when the server dropped the unfinished upload", async () => {
    let gone = false;
    const ok = server();
    answer = (r) => {
      if (r.method === "PUT" && !gone) {
        gone = true;
        return error(404, "upload_gone");
      }
      return ok(r);
    };
    await uploadEvidence("c1", big, opts).promise;
    expect(sent.filter((r) => r.url === "https://api.test/uploads")).toHaveLength(2);
  });

  it("shows a refusal at once, and does not repeat what will be refused again", async () => {
    answer = () => error(422, "duration_out_of_range");
    await expect(uploadEvidence("c1", new Blob(["x"]), opts).promise).rejects.toMatchObject({ code: "duration_out_of_range" });
    answer = () => error(429, "upload_limit");
    await expect(uploadEvidence("c1", new Blob(["x"]), opts).promise).rejects.toMatchObject({ code: "upload_limit" });
    expect(sent).toHaveLength(2);
  });

  it("gives up after a while, so the tester can press Upload again", async () => {
    answer = () => "dropped";
    await expect(uploadEvidence("c1", new Blob(["x"]), opts).promise).rejects.toMatchObject({ code: "upload_dropped" });
    expect(sent.length).toBe(10);
  });

  it("stops when the tester cancels, also while it waits for the connection", async () => {
    answer = () => "dropped";
    const h = uploadEvidence("c1", big, { ...opts, onWaiting: (w) => w && queueMicrotask(() => h.abort()) });
    await expect(h.promise).rejects.toMatchObject({ code: "aborted" });
    expect(sent.length).toBe(1);
  });
});
