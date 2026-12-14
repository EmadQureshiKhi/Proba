/**
 * UI state for capturing one piece of video evidence, desktop recording or phone upload.
 * Pure reducer so the transitions are unit-tested; side effects live in the component.
 */
import type { DurationCheck } from "./recorder";

export type CaptureMode = "record" | "upload";

export interface Clip {
  blob: Blob;
  url: string;
  durationS: number | null;
  sha256: string;
  check: DurationCheck;
  fileName: string | null;
  contentType: string;
}

export interface Uploaded {
  uploadId: string;
  sha256: string;
  bytes: number;
  durationS: number | null;
}

export type CaptureState =
  | { kind: "idle"; mode: CaptureMode; error: string | null }
  | { kind: "requesting"; mode: "record" }
  | { kind: "recording"; mode: "record"; startedAt: number }
  | { kind: "processing"; mode: CaptureMode }
  | { kind: "review"; mode: CaptureMode; clip: Clip; error: string | null }
  | { kind: "uploading"; mode: CaptureMode; clip: Clip; progress: number }
  | { kind: "uploaded"; mode: CaptureMode; clip: Clip; result: Uploaded };

export type CaptureAction =
  | { type: "mode"; mode: CaptureMode }
  | { type: "request" }
  | { type: "started"; at: number }
  | { type: "stopping" }
  | { type: "processing" }
  | { type: "clip"; clip: Clip }
  | { type: "upload" }
  | { type: "progress"; fraction: number }
  | { type: "uploaded"; result: Uploaded }
  | { type: "fail"; message: string }
  | { type: "reset" };

export function initialCapture(mode: CaptureMode): CaptureState {
  return { kind: "idle", mode, error: null };
}

export function captureReducer(s: CaptureState, a: CaptureAction): CaptureState {
  switch (a.type) {
    case "mode":
      return s.kind === "idle" ? { kind: "idle", mode: a.mode, error: null } : s;
    case "request":
      return s.kind === "idle" ? { kind: "requesting", mode: "record" } : s;
    case "started":
      return s.kind === "requesting" ? { kind: "recording", mode: "record", startedAt: a.at } : s;
    case "stopping":
    case "processing":
      return s.kind === "recording" || s.kind === "idle" ? { kind: "processing", mode: s.mode } : s;
    case "clip":
      return s.kind === "processing" ? { kind: "review", mode: s.mode, clip: a.clip, error: null } : s;
    case "upload":
      if (s.kind !== "review" || !s.clip.check.ok) return s;
      return { kind: "uploading", mode: s.mode, clip: s.clip, progress: 0 };
    case "progress":
      return s.kind === "uploading" ? { ...s, progress: Math.max(s.progress, Math.min(1, a.fraction)) } : s;
    case "uploaded":
      return s.kind === "uploading" ? { kind: "uploaded", mode: s.mode, clip: s.clip, result: a.result } : s;
    case "fail":
      if (s.kind === "uploading" || s.kind === "review") return { kind: "review", mode: s.mode, clip: s.clip, error: a.message };
      return { kind: "idle", mode: s.mode, error: a.message };
    case "reset":
      return { kind: "idle", mode: s.mode, error: null };
  }
}
