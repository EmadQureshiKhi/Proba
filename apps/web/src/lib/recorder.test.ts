import { describe, expect, it } from "vitest";
import { attestationHash, canonicalJson, invoiceNetwork, paymentProofHash, preimageMatches, sha256OfBlob, sha256OfText } from "./evidence";
import { checkDuration, pickMimeType, recordingGuard, uploadContentType } from "./recorder";
import { captureReducer, initialCapture, type Clip } from "./recorderMachine";

const FIRST_RUN = { minS: 60, maxS: 120 };

describe("duration checks", () => {
  it("accepts recordings inside the step's range, with a second of slack", () => {
    expect(checkDuration(60, FIRST_RUN)).toEqual({ ok: true });
    expect(checkDuration(59.6, FIRST_RUN)).toEqual({ ok: true });
    expect(checkDuration(120.4, FIRST_RUN)).toEqual({ ok: true });
  });

  it("rejects short and long recordings with a reason", () => {
    expect(checkDuration(45, FIRST_RUN)).toMatchObject({ ok: false, code: "too_short" });
    expect(checkDuration(122, FIRST_RUN)).toMatchObject({ ok: false, code: "too_long" });
  });

  it("leaves a length this browser cannot read to the server", () => {
    expect(checkDuration(null, FIRST_RUN)).toEqual({ ok: true, unread: true });
    expect(checkDuration(Number.POSITIVE_INFINITY, FIRST_RUN)).toEqual({ ok: true, unread: true });
  });

  it("has no limit for steps without a recording rule", () => {
    expect(checkDuration(null, undefined)).toEqual({ ok: true });
  });

  it("guards the live timer", () => {
    expect(recordingGuard(10, FIRST_RUN)).toMatchObject({ state: "too_short", toMinS: 50 });
    expect(recordingGuard(80, FIRST_RUN).state).toBe("ok");
    expect(recordingGuard(110, FIRST_RUN).state).toBe("near_max");
    expect(recordingGuard(120, FIRST_RUN)).toMatchObject({ state: "at_max", toMaxS: 0 });
  });
});

describe("media helpers", () => {
  it("picks the first supported recorder type", () => {
    expect(pickMimeType((t) => t === "video/webm")).toBe("video/webm");
    expect(pickMimeType((t) => t.startsWith("video/webm;codecs=vp9"))).toBe("video/webm;codecs=vp9,opus");
    expect(pickMimeType(() => false)).toBeNull();
  });

  it("derives the upload content type from the blob or the file name", () => {
    expect(uploadContentType("video/webm;codecs=vp9,opus")).toBe("video/webm");
    expect(uploadContentType("", "screen.MP4")).toBe("video/mp4");
    expect(uploadContentType("", "clip.mov")).toBe("video/quicktime");
    expect(uploadContentType(null, "x.bin")).toBe("application/octet-stream");
  });
});

describe("evidence hashes", () => {
  it("hashes blobs and text with SHA-256", async () => {
    const empty = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    expect(await sha256OfBlob(new Blob([]))).toBe(empty);
    expect(await sha256OfText("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(await sha256OfBlob(new Blob(["a", "bc"]))).toBe(await sha256OfText("abc"));
  });

  it("serialises canonical JSON with sorted keys and no undefined values", () => {
    expect(canonicalJson({ b: 1, a: [2, { d: null, c: "x" }], u: undefined })).toBe('{"a":[2,{"c":"x","d":null}],"b":1}');
  });

  it("hashes payment proofs and attestations with the server's formulas", async () => {
    const a = await paymentProofHash({ invoice: "fibt1abc", preimage: "0x01" });
    expect(a).toBe(await sha256OfText('{"invoice":"fibt1abc","preimage":"0x01"}'));
    expect(await attestationHash("tok")).toBe(await sha256OfText("tok"));
  });

  it("checks a preimage against its payment hash", async () => {
    const preimage = `0x${"11".repeat(32)}`;
    const bytes = new Uint8Array(32).fill(0x11);
    const digest = Buffer.from(await crypto.subtle.digest("SHA-256", bytes)).toString("hex");
    expect(await preimageMatches(preimage, `0x${digest}`)).toBe(true);
    expect(await preimageMatches(preimage, `0x${"00".repeat(32)}`)).toBe(false);
    expect(await preimageMatches("0xzz", `0x${digest}`)).toBe(false);
  });

  it("tells testnet invoices from other networks", () => {
    expect(invoiceNetwork("fibt1qq")).toBe("testnet");
    expect(invoiceNetwork("FIBB1qq")).toBe("mainnet");
    expect(invoiceNetwork("lnbc1")).toBe("unknown");
  });
});

describe("capture reducer", () => {
  const clip = (ok: boolean): Clip => ({
    blob: new Blob(["x"]),
    url: "blob:x",
    durationS: ok ? 90 : 30,
    sha256: "ab",
    check: ok ? { ok: true } : { ok: false, code: "too_short", message: "short" },
    fileName: null,
    contentType: "video/webm",
  });

  it("runs the desktop path from idle to uploaded", () => {
    let s = initialCapture("record");
    s = captureReducer(s, { type: "request" });
    expect(s.kind).toBe("requesting");
    s = captureReducer(s, { type: "started", at: 5 });
    expect(s).toMatchObject({ kind: "recording", startedAt: 5 });
    s = captureReducer(s, { type: "stopping" });
    expect(s.kind).toBe("processing");
    s = captureReducer(s, { type: "clip", clip: clip(true) });
    expect(s.kind).toBe("review");
    s = captureReducer(s, { type: "upload" });
    expect(s).toMatchObject({ kind: "uploading", progress: 0 });
    s = captureReducer(s, { type: "progress", fraction: 0.4 });
    s = captureReducer(s, { type: "progress", fraction: 0.2 });
    expect(s).toMatchObject({ progress: 0.4 });
    s = captureReducer(s, { type: "uploaded", result: { uploadId: "u", sha256: "ab", bytes: 1, durationS: 90 } });
    expect(s.kind).toBe("uploaded");
  });

  it("will not upload a clip that fails the duration check", () => {
    let s = captureReducer(initialCapture("upload"), { type: "processing" });
    s = captureReducer(s, { type: "clip", clip: clip(false) });
    expect(captureReducer(s, { type: "upload" }).kind).toBe("review");
  });

  it("returns to review with the error when an upload fails, and to idle when recording fails", () => {
    let s = captureReducer(initialCapture("upload"), { type: "processing" });
    s = captureReducer(s, { type: "clip", clip: clip(true) });
    s = captureReducer(s, { type: "upload" });
    s = captureReducer(s, { type: "fail", message: "dropped" });
    expect(s).toMatchObject({ kind: "review", error: "dropped" });
    const r = captureReducer(captureReducer(initialCapture("record"), { type: "request" }), { type: "fail", message: "denied" });
    expect(r).toMatchObject({ kind: "idle", mode: "record", error: "denied" });
  });

  it("switches mode only while idle", () => {
    expect(captureReducer(initialCapture("record"), { type: "mode", mode: "upload" })).toMatchObject({ kind: "idle", mode: "upload" });
    const rec = captureReducer(initialCapture("record"), { type: "request" });
    expect(captureReducer(rec, { type: "mode", mode: "upload" })).toBe(rec);
  });
});
