/**
 * Video evidence capture: record the shared window or screen on desktop, or upload a phone recording.
 * The recording opens on Proba's full-screen session code, then the tester switches to the app tab.
 */
import { useEffect, useReducer, useRef, useState } from "react";
import { MAX_RECORDING_BYTES, span } from "@proba/shared";
import { uploadEvidence, type UploadHandle } from "../../api/upload";
import { tester } from "../../api/endpoints";
import { errorMessage } from "../../api/errors";
import { sha256OfBlob } from "../../lib/evidence";
import { fmtTimer, shortHash } from "../../lib/format";
import { RecorderError, canRecordScreen, checkDuration, isAppleMobile, readVideoDuration, recordingGuard, startScreenRecording, uploadContentType, type DurationRule, type ScreenRecording } from "../../lib/recorder";
import { captureReducer, initialCapture, type Uploaded } from "../../lib/recorderMachine";
import { Icon } from "../../ui/Icon";
import { Banner } from "../../ui/States";

export function Capture({
  claimId,
  proofId,
  initial = null,
  sessionCode,
  rule,
  withMic,
  appUrl,
  onUploaded,
  onCleared,
}: {
  claimId: string;
  /** Which proof of a custom step this recording is. */
  proofId?: string;
  /** Uploaded before this page was opened again. */
  initial?: Uploaded | null;
  sessionCode: string;
  rule: DurationRule;
  withMic: boolean;
  appUrl: string;
  onUploaded: (r: Uploaded) => void;
  onCleared: () => void;
}) {
  const desktop = canRecordScreen();
  const [s, dispatch] = useReducer(captureReducer, initialCapture(desktop ? "record" : "upload"));
  const [earlier, setEarlier] = useState(initial);
  const rec = useRef<ScreenRecording | null>(null);
  const upload = useRef<UploadHandle | null>(null);
  const [overlay, setOverlay] = useState<"off" | "choose" | "hold" | "go">("off");
  const [now, setNow] = useState(() => performance.now());
  const [surfaceWarning, setSurfaceWarning] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  // Tick the timer while recording.
  useEffect(() => {
    if (s.kind !== "recording") return;
    const t = setInterval(() => setNow(performance.now()), 250);
    return () => clearInterval(t);
  }, [s.kind]);
  const elapsed = s.kind === "recording" ? (now - s.startedAt) / 1000 : 0;
  const guard = recordingGuard(elapsed, rule);

  // Hold on the code for 3 seconds, then offer the app.
  useEffect(() => {
    if (overlay !== "hold") return;
    const t = setTimeout(() => setOverlay("go"), 3000);
    return () => clearTimeout(t);
  }, [overlay]);

  // Auto-stop at the step's maximum length.
  useEffect(() => {
    if (s.kind === "recording" && guard.state === "at_max") void stop();
  }, [s.kind, guard.state]);

  // Release object URLs and devices when leaving.
  useEffect(
    () => () => {
      rec.current?.cancel();
      upload.current?.abort();
    },
    [],
  );
  const clipUrl = s.kind === "review" || s.kind === "uploading" || s.kind === "uploaded" ? s.clip.url : null;
  useEffect(() => () => {
    if (clipUrl) URL.revokeObjectURL(clipUrl);
  }, [clipUrl]);

  async function start() {
    setSurfaceWarning(false);
    dispatch({ type: "request" });
    setOverlay("choose");
    try {
      const r = await startScreenRecording({ withMic, onEnded: () => void stop() });
      if (r.surface === "browser") {
        r.cancel();
        setOverlay("off");
        setSurfaceWarning(true);
        dispatch({ type: "fail", message: "You shared a single tab, which hides the URL bar. Start again and choose Window or Entire screen." });
        return;
      }
      rec.current = r;
      dispatch({ type: "started", at: r.startedAt });
      setNow(performance.now());
      setOverlay("hold");
    } catch (err) {
      setOverlay("off");
      dispatch({ type: "fail", message: err instanceof RecorderError ? err.message : "Recording did not start. Try again." });
    }
  }

  async function stop() {
    const r = rec.current;
    if (!r) return;
    rec.current = null;
    setOverlay("off");
    dispatch({ type: "stopping" });
    try {
      const clip = await r.stop();
      const sha256 = await sha256OfBlob(clip.blob);
      const durationS = Math.round(clip.durationS * 100) / 100;
      dispatch({
        type: "clip",
        clip: { blob: clip.blob, url: URL.createObjectURL(clip.blob), durationS, sha256, check: checkDuration(durationS, rule), fileName: null, contentType: uploadContentType(clip.mimeType) },
      });
    } catch (err) {
      dispatch({ type: "fail", message: errorMessage(err) });
    }
  }

  function cancelRecording() {
    rec.current?.cancel();
    rec.current = null;
    setOverlay("off");
    dispatch({ type: "fail", message: "Recording cancelled." });
    dispatch({ type: "reset" });
  }

  async function onFile(file: File | undefined) {
    if (!file) return;
    // Before anything is read: hashing a file that cannot be sent only drains the phone.
    if (file.size > MAX_RECORDING_BYTES) {
      dispatch({ type: "fail", message: `This file is ${megabytes(file.size)}. Recordings are limited to ${megabytes(MAX_RECORDING_BYTES)}: trim it, or record again at a lower quality.` });
      if (fileInput.current) fileInput.current.value = "";
      return;
    }
    dispatch({ type: "processing" });
    try {
      const [durationS, sha256] = await Promise.all([readVideoDuration(file), sha256OfBlob(file)]);
      const rounded = durationS === null ? null : Math.round(durationS * 100) / 100;
      dispatch({
        type: "clip",
        clip: { blob: file, url: URL.createObjectURL(file), durationS: rounded, sha256, check: checkDuration(rounded, rule), fileName: file.name, contentType: uploadContentType(file.type, file.name) },
      });
    } catch {
      dispatch({ type: "fail", message: "We could not read that file. Choose a video from your screen recorder." });
    }
  }

  async function doUpload() {
    if (s.kind !== "review" || !s.clip.check.ok) return;
    const clip = s.clip;
    dispatch({ type: "upload" });
    setWaiting(false);
    const h = uploadEvidence(claimId, clip.blob, { contentType: clip.contentType, sha256: clip.sha256, durationS: clip.durationS, proofId, onWaiting: setWaiting, onProgress: (f) => dispatch({ type: "progress", fraction: f }) });
    upload.current = h;
    try {
      const res = await h.promise;
      upload.current = null;
      if (res.sha256 && res.sha256 !== clip.sha256) {
        dispatch({ type: "fail", message: "The upload did not arrive intact (hash mismatch). Upload again." });
        return;
      }
      const result = { uploadId: res.uploadId, sha256: clip.sha256, bytes: res.bytes, durationS: res.durationS ?? clip.durationS };
      dispatch({ type: "uploaded", result });
      onUploaded(result);
    } catch (err) {
      upload.current = null;
      dispatch({ type: "fail", message: errorMessage(err) });
    }
  }

  /** Replaced before it was submitted, so nobody needs the uploaded file any more. */
  const withdraw = (u: Uploaded) => void tester.withdrawFile(u.uploadId).catch(() => undefined);

  function redo() {
    if (s.kind === "uploaded") withdraw(s.result);
    onCleared();
    dispatch({ type: "reset" });
    if (fileInput.current) fileInput.current.value = "";
  }

  const openApp = () => {
    window.open(appUrl, "_blank", "noopener");
    setOverlay("off");
  };

  if (earlier) {
    return (
      <div className="stack stack-3">
        <div className="uploaded-line" role="status">
          <Icon name="checkCircle" size={18} />
          Your recording{earlier.durationS !== null ? ` of ${fmtTimer(earlier.durationS)}` : ""} is uploaded.
        </div>
        <div>
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => {
              withdraw(earlier);
              setEarlier(null);
              onCleared();
            }}
          >
            {desktop ? "Record again" : "Choose another file"}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="capture">
      {overlay !== "off" ? <CodeOverlay code={sessionCode} phase={overlay} withMic={withMic} onOpenApp={openApp} onClose={() => setOverlay("off")} /> : null}

      {s.kind === "idle" ? (
        <div className="stack stack-4">
          {s.mode === "record" ? (
            <>
              <ul className="capture-rules">
                <li>
                  <Icon name="monitor" size={18} />
                  <span>
                    <strong>Share your whole window or screen, not a tab,</strong> so the URL bar shows in the recording.
                  </span>
                </li>
                <li>
                  <Icon name="video" size={18} />
                  <span>
                    The recording opens on your session code <span className="session-code">{sessionCode}</span>. Then switch to the app.
                  </span>
                </li>
                <li>
                  <Icon name="clock" size={18} />
                  <span>
                    Record {rule.minS < 60 ? `${rule.minS} s` : fmtTimer(rule.minS)} to {fmtTimer(rule.maxS)}.{withMic ? " Your microphone records too, so say what you think." : ""}
                  </span>
                </li>
                <li>
                  <Icon name="eye" size={18} />
                  <span>
                    <strong>The builder sees everything on the screen.</strong> Close messages, email and other tabs first, and turn off notifications.
                  </span>
                </li>
              </ul>
              {s.error ? <Banner tone={surfaceWarning ? "warn" : "danger"}>{s.error}</Banner> : null}
              <div className="row row-3">
                <button type="button" className="btn btn-primary btn-lg" onClick={() => void start()}>
                  <Icon name="record" size={16} />
                  Start recording
                </button>
                <button type="button" className="link-btn small" onClick={() => dispatch({ type: "mode", mode: "upload" })}>
                  Upload a recording instead
                </button>
              </div>
              <p className="xsmall muted">Your recording is shared only with the builder and kept for 30 days after the campaign closes. Only its hash is public.</p>
            </>
          ) : (
            <UploadPath code={sessionCode} rule={rule} withMic={withMic} desktop={desktop} error={s.error} fileInput={fileInput} onFile={(f) => void onFile(f)} onRecordInstead={() => dispatch({ type: "mode", mode: "record" })} />
          )}
        </div>
      ) : null}

      {s.kind === "requesting" ? (
        <div className="capture-status">
          <span className="spinner" aria-hidden="true" />
          Choose Window or Entire screen in your browser's dialog.
        </div>
      ) : null}

      {s.kind === "recording" ? (
        <div className="recording-panel" role="group" aria-label="Recording">
          <div className="row row-between">
            <span className="rec-indicator">
              <span className="rec-dot" aria-hidden="true" />
              Recording
            </span>
            <span className="rec-timer num" aria-live="off">
              {fmtTimer(elapsed)}
            </span>
          </div>
          <div className="progress rec-progress" aria-hidden="true">
            <span style={{ width: `${Math.min(100, (elapsed / rule.maxS) * 100)}%` }} />
            <i style={{ left: `${(rule.minS / rule.maxS) * 100}%` }} />
          </div>
          <p className={`rec-guard ${guard.state}`} aria-live="polite">
            {guard.state === "too_short"
              ? `Keep going: at least ${fmtTimer(rule.minS)} (${guard.toMinS} s more).`
              : guard.state === "near_max"
                ? `Stop soon: the limit is ${fmtTimer(rule.maxS)}.`
                : `Long enough. Stop any time before ${fmtTimer(rule.maxS)}.`}
          </p>
          <div className="row row-3">
            <button type="button" className="btn btn-primary" onClick={() => void stop()} disabled={guard.state === "too_short"}>
              <Icon name="stop" size={14} />
              Stop recording
            </button>
            <button type="button" className="btn" onClick={openApp}>
              <Icon name="external" size={16} />
              Open the app
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => setOverlay("hold")}>
              Show code
            </button>
            <button type="button" className="link-btn small" onClick={cancelRecording}>
              Cancel
            </button>
          </div>
        </div>
      ) : null}

      {s.kind === "processing" ? (
        <div className="capture-status">
          <span className="spinner" aria-hidden="true" />
          Reading the video and computing its SHA-256 hash in your browser.
        </div>
      ) : null}

      {s.kind === "review" || s.kind === "uploading" || s.kind === "uploaded" ? (
        <div className="stack stack-4">
          <div className="video-frame preview-frame">
            {s.clip.check.ok && s.clip.check.unread ? (
              <span className="small preview-none">This browser cannot play this file. Proba reads it once it is uploaded, and makes a copy the builder can watch.</span>
            ) : (
              // The time makes phones draw the first frame instead of a black box.
              <video src={`${s.clip.url}#t=0.1`} controls playsInline preload="metadata" aria-label="Your recording" />
            )}
          </div>
          <dl className="clip-facts">
            <div>
              <dt>Length</dt>
              <dd className="num">{s.clip.durationS !== null ? fmtTimer(s.clip.durationS) : "Read after upload"}</dd>
            </div>
            <div>
              <dt>Size</dt>
              <dd className="num">{(s.clip.blob.size / 1_000_000).toFixed(1)} MB</dd>
            </div>
            <div>
              <dt>SHA-256</dt>
              <dd className="mono" title={s.clip.sha256}>
                {shortHash(s.clip.sha256, 8)}
              </dd>
            </div>
          </dl>
          {!s.clip.check.ok ? (
            <Banner tone="danger" title={s.clip.check.code === "too_short" ? "Too short for this step" : "Too long for this step"}>
              {s.clip.check.message}
            </Banner>
          ) : null}
          {s.kind === "review" && s.error ? <Banner tone="danger">{s.error}</Banner> : null}
          {s.kind === "uploading" ? (
            <div className="stack stack-2" role="status" aria-live="polite">
              <div className="row row-between small">
                <span>{s.progress >= 1 ? "Checking your recording" : waiting ? "Waiting for your connection" : "Uploading"}</span>
                <span className="num">{Math.round(s.progress * 100)}%</span>
              </div>
              <div className="progress">
                <span style={{ width: `${s.progress * 100}%` }} />
              </div>
              <p className="xsmall muted">{waiting ? "Nothing is lost: it goes on from where it stopped as soon as you are back online." : "Keep this page open. If the connection drops, the upload goes on from where it stopped."}</p>
            </div>
          ) : null}
          {s.kind === "uploaded" ? (
            <div className="uploaded-line" role="status">
              <Icon name="checkCircle" size={18} />
              Uploaded and checked{s.result.durationS !== null ? `: ${fmtTimer(s.result.durationS)} long` : ""}.
            </div>
          ) : null}
          <div className="row row-3">
            {s.kind === "review" ? (
              <button type="button" className="btn btn-primary" onClick={() => void doUpload()} disabled={!s.clip.check.ok}>
                <Icon name="upload" size={18} />
                Upload recording
              </button>
            ) : null}
            {s.kind === "uploading" ? (
              <button type="button" className="btn" onClick={() => upload.current?.abort()}>
                Cancel upload
              </button>
            ) : (
              <button type="button" className="btn btn-ghost" onClick={redo}>
                {s.mode === "record" ? "Record again" : "Choose another file"}
              </button>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}

const megabytes = (bytes: number) => `${Math.round(bytes / 1024 / 1024)} MB`;

function UploadPath({
  code,
  rule,
  withMic,
  desktop,
  error,
  fileInput,
  onFile,
  onRecordInstead,
}: {
  code: string;
  rule: DurationRule;
  withMic: boolean;
  desktop: boolean;
  error: string | null;
  fileInput: React.RefObject<HTMLInputElement | null>;
  onFile: (f: File | undefined) => void;
  onRecordInstead: () => void;
}) {
  const apple = isAppleMobile();
  return (
    <div className="stack stack-4">
      <div className="code-card">
        <span className="small">Your session code</span>
        <span className="session-code code-big">{code}</span>
        <span className="xsmall">Show it at the start of your recording</span>
      </div>
      <ol className="upload-steps small">
        <li>Turn on Do Not Disturb: the builder sees everything on the screen, messages too.</li>
        <li>
          Start your phone's screen recorder.{" "}
          {apple ? "Swipe down from the top right corner and tap the round record button. If it is missing, add Screen Recording to Control Center in Settings." : "Swipe down twice from the top and tap Screen record."}
          {withMic ? (apple ? " Press and hold it first to turn on the microphone." : " Choose to record the microphone.") : ""}
        </li>
        <li>Show this code for 3 seconds.</li>
        <li>Open the app and do the step. Keep the address bar visible if it is a website.</li>
        <li>
          Stop after {span(rule.minS)} to {span(rule.maxS)}, come back here and choose the file.
        </li>
      </ol>
      {error ? <Banner tone="danger">{error}</Banner> : null}
      <label className="dropzone">
        <input ref={fileInput} type="file" accept="video/*" onChange={(e) => onFile(e.target.files?.[0])} />
        <Icon name="upload" size={22} />
        <span className="strong">Choose a recording</span>
        <span className="xsmall muted">MP4, MOV or WebM, up to {megabytes(MAX_RECORDING_BYTES)}</span>
      </label>
      {desktop ? (
        <button type="button" className="link-btn small" onClick={onRecordInstead}>
          Record this screen instead
        </button>
      ) : null}
    </div>
  );
}

function CodeOverlay({ code, phase, withMic, onOpenApp, onClose }: { code: string; phase: "choose" | "hold" | "go"; withMic: boolean; onOpenApp: () => void; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="code-overlay" role="dialog" aria-modal="true" aria-label="Session code" tabIndex={-1} ref={ref}>
      <div className="code-overlay-top">
        {phase === "choose" ? (
          <span className="overlay-hint">In the dialog, choose Window or Entire screen. Not a tab.</span>
        ) : (
          <span className="rec-indicator on-dark">
            <span className="rec-dot" aria-hidden="true" />
            Recording{withMic ? " with microphone" : ""}
          </span>
        )}
      </div>
      <div className="code-overlay-center">
        <span className="overlay-label">Proba session code</span>
        <span className="session-code overlay-code">{code}</span>
      </div>
      <div className="code-overlay-bottom">
        {phase === "choose" ? <span className="overlay-hint">The recording starts on this code.</span> : null}
        {phase === "hold" ? <span className="overlay-hint">Hold on this code for 3 seconds.</span> : null}
        {phase === "go" ? (
          <div className="row row-3" style={{ justifyContent: "center" }}>
            <button type="button" className="btn btn-primary btn-lg" onClick={onOpenApp}>
              Open the app
              <Icon name="external" size={18} />
            </button>
            <button type="button" className="btn btn-lg overlay-secondary" onClick={onClose}>
              Back to Proba
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
