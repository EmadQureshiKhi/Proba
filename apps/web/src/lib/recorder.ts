/**
 * Evidence capture. Desktop records the shared window or screen directly with MediaRecorder
 * (never through a canvas: Proba's tab is hidden while the tester works and hidden tabs stop drawing).
 * Phones cannot share their screen from Chrome, so they upload a file from the phone's own recorder.
 */

import { lengthProblem } from "@proba/shared";

export interface DurationRule {
  minS: number;
  maxS: number;
}

export type DurationCheck =
  | { ok: true; /** This browser cannot play the file, so Proba reads its length after the upload. */ unread?: true }
  | { ok: false; code: "too_short" | "too_long"; message: string };

/** The server's own check, so the tester learns before uploading. Not every browser plays an iPhone's recording. */
export function checkDuration(durationS: number | null | undefined, rule: DurationRule | null | undefined): DurationCheck {
  if (!rule) return { ok: true };
  if (durationS === null || durationS === undefined || !Number.isFinite(durationS)) return { ok: true, unread: true };
  const message = lengthProblem(durationS, rule);
  return message ? { ok: false, code: durationS < rule.minS ? "too_short" : "too_long", message } : { ok: true };
}

export type GuardState = "too_short" | "ok" | "near_max" | "at_max";

/** Live guard shown under the recording timer. */
export function recordingGuard(elapsedS: number, rule: DurationRule): { state: GuardState; toMinS: number; toMaxS: number } {
  const toMinS = Math.max(0, Math.ceil(rule.minS - elapsedS));
  const toMaxS = Math.max(0, Math.floor(rule.maxS - elapsedS));
  let state: GuardState = "ok";
  if (elapsedS < rule.minS) state = "too_short";
  else if (elapsedS >= rule.maxS) state = "at_max";
  else if (rule.maxS - elapsedS <= Math.min(15, rule.maxS * 0.15)) state = "near_max";
  return { state, toMinS, toMaxS };
}

const MIME_CANDIDATES = [
  "video/webm;codecs=vp9,opus",
  "video/webm;codecs=vp8,opus",
  "video/webm;codecs=vp9",
  "video/webm;codecs=vp8",
  "video/webm",
  "video/mp4;codecs=avc1,mp4a",
  "video/mp4",
];

export function pickMimeType(isSupported: (t: string) => boolean = defaultSupport): string | null {
  for (const t of MIME_CANDIDATES) {
    try {
      if (isSupported(t)) return t;
    } catch {
      // keep looking
    }
  }
  return null;
}

function defaultSupport(t: string): boolean {
  return typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(t);
}

/** Content type to send with the upload: the container without codec parameters. */
export function uploadContentType(blobType: string | null | undefined, fileName?: string): string {
  const base = (blobType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (base.startsWith("video/")) return base;
  const ext = fileName?.split(".").pop()?.toLowerCase();
  if (ext === "mp4" || ext === "m4v") return "video/mp4";
  if (ext === "mov") return "video/quicktime";
  if (ext === "webm") return "video/webm";
  if (ext === "3gp") return "video/3gpp";
  if (ext === "mkv") return "video/x-matroska";
  return "application/octet-stream";
}

export function isMobileDevice(): boolean {
  if (typeof navigator === "undefined") return false;
  const uaData = (navigator as Navigator & { userAgentData?: { mobile?: boolean } }).userAgentData;
  if (uaData && typeof uaData.mobile === "boolean") return uaData.mobile;
  return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
}

/** iPhones and iPads; an iPad says it is a Mac, and no Mac has a touch screen. */
export function isAppleMobile(): boolean {
  const ua = typeof navigator === "undefined" ? "" : navigator.userAgent;
  return /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
}

/** What a step for phones or computers only counts this device as. Tablets run phone apps, so they count as phones. */
export function deviceKind(): "phone" | "desktop" {
  if (isMobileDevice()) return "phone";
  return /Android/i.test(typeof navigator === "undefined" ? "" : navigator.userAgent) || isAppleMobile() ? "phone" : "desktop";
}

/** Desktop browsers with getDisplayMedia and MediaRecorder can record here; phones upload instead. */
export function canRecordScreen(): boolean {
  if (typeof navigator === "undefined" || isMobileDevice()) return false;
  return typeof navigator.mediaDevices?.getDisplayMedia === "function" && typeof MediaRecorder !== "undefined" && pickMimeType() !== null;
}

/**
 * Reads a video's duration with a hidden video element. MediaRecorder WebM files report Infinity
 * until the element seeks to the end, so seek far ahead once when that happens.
 */
export function readVideoDuration(file: Blob, timeoutMs = 15_000): Promise<number | null> {
  return new Promise((resolve) => {
    const video = document.createElement("video");
    const url = URL.createObjectURL(file);
    let done = false;
    const finish = (v: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      video.removeAttribute("src");
      video.load();
      URL.revokeObjectURL(url);
      resolve(v !== null && Number.isFinite(v) && v > 0 ? v : null);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    video.preload = "metadata";
    video.muted = true;
    video.playsInline = true;
    video.onloadedmetadata = () => {
      if (Number.isFinite(video.duration)) return finish(video.duration);
      video.ontimeupdate = () => {
        video.ontimeupdate = null;
        finish(Number.isFinite(video.duration) ? video.duration : null);
      };
      video.currentTime = Number.MAX_SAFE_INTEGER;
    };
    video.onerror = () => finish(null);
    video.src = url;
  });
}

export interface RecordedClip {
  blob: Blob;
  mimeType: string;
  durationS: number;
}

export interface ScreenRecording {
  stream: MediaStream;
  /** "monitor", "window" or "browser" (a single tab). A tab hides the URL bar, so the UI asks again. */
  surface: string | null;
  startedAt: number;
  stop(): Promise<RecordedClip>;
  cancel(): void;
}

export class RecorderError extends Error {
  constructor(readonly code: "denied" | "unsupported" | "no_audio" | "failed", message: string) {
    super(message);
    this.name = "RecorderError";
  }
}

/**
 * Ask the tester to share a window or screen and start recording that stream directly.
 * withMic adds the microphone for think-aloud steps (screen audio is not needed).
 */
export async function startScreenRecording(opts: { withMic: boolean; onEnded?: () => void }): Promise<ScreenRecording> {
  const mimeType = pickMimeType();
  if (!mimeType || !navigator.mediaDevices?.getDisplayMedia) {
    throw new RecorderError("unsupported", "This browser cannot record the screen. Upload a recording instead.");
  }
  let display: MediaStream;
  try {
    display = await navigator.mediaDevices.getDisplayMedia({
      video: { displaySurface: "window", frameRate: { ideal: 15, max: 30 } },
      audio: false,
      // Chrome hints: offer windows and screens, keep the current tab out of the way.
      selfBrowserSurface: "exclude",
      surfaceSwitching: "exclude",
      monitorTypeSurfaces: "include",
    } as DisplayMediaStreamOptions);
  } catch (err) {
    const name = (err as DOMException)?.name;
    if (name === "NotAllowedError" || name === "AbortError") {
      throw new RecorderError("denied", "Screen sharing was cancelled. Start again and choose your whole window or screen.");
    }
    throw new RecorderError("failed", "Screen sharing did not start. Try again.");
  }

  const tracks: MediaStreamTrack[] = [...display.getVideoTracks()];
  let mic: MediaStream | null = null;
  if (opts.withMic) {
    try {
      mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
      tracks.push(...mic.getAudioTracks());
    } catch {
      display.getTracks().forEach((t) => t.stop());
      throw new RecorderError("no_audio", "Think-aloud steps need your microphone. Allow it and start again.");
    }
  }
  const stream = new MediaStream(tracks);
  const video = display.getVideoTracks()[0];
  const surface = (video?.getSettings() as MediaTrackSettings & { displaySurface?: string }).displaySurface ?? null;

  const recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 1_000_000 });
  const chunks: Blob[] = [];
  recorder.ondataavailable = (e) => {
    if (e.data.size > 0) chunks.push(e.data);
  };
  const stopAll = () => {
    display.getTracks().forEach((t) => t.stop());
    mic?.getTracks().forEach((t) => t.stop());
  };
  if (video && opts.onEnded) video.addEventListener("ended", opts.onEnded, { once: true });

  const startedAt = performance.now();
  recorder.start(1000);

  return {
    stream,
    surface,
    startedAt,
    stop: () =>
      new Promise<RecordedClip>((resolve, reject) => {
        const durationS = (performance.now() - startedAt) / 1000;
        if (recorder.state === "inactive") {
          stopAll();
          resolve({ blob: new Blob(chunks, { type: mimeType }), mimeType, durationS });
          return;
        }
        recorder.onstop = () => {
          stopAll();
          resolve({ blob: new Blob(chunks, { type: mimeType }), mimeType, durationS });
        };
        recorder.onerror = () => {
          stopAll();
          reject(new RecorderError("failed", "Recording stopped unexpectedly. Record again."));
        };
        recorder.stop();
      }),
    cancel: () => {
      try {
        if (recorder.state !== "inactive") recorder.stop();
      } finally {
        stopAll();
      }
    },
  };
}
