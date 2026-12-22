/**
 * Screenshots or photos for one proof: choose, drop or paste them. Each is cleaned and uploaded as soon as it is added,
 * and removing one deletes it.
 */
import type { ProofOf } from "@proba/shared";
import { useEffect, useRef, useState } from "react";
import { tester } from "../../api/endpoints";
import { errorMessage } from "../../api/errors";
import { uploadEvidence, type UploadHandle } from "../../api/upload";
import { readPicture, type Picture } from "../../lib/pictures";
import { isMobileDevice } from "../../lib/recorder";
import type { Uploaded } from "../../lib/recorderMachine";
import { Icon } from "../../ui/Icon";
import { Banner } from "../../ui/States";

interface Item {
  key: number;
  /** A picture chosen on this page, or one uploaded before it was opened again. */
  src: string;
  picture: Picture | null;
  progress: number;
  error: string | null;
  uploaded: Uploaded | null;
}

const plural = (n: number) => `${n} ${n === 1 ? "picture" : "pictures"}`;

export function Screenshots({ claimId, proof, code, initial, onChange }: { claimId: string; proof: ProofOf<"screenshot">; code: string; initial: Uploaded[]; onChange: (v: Uploaded[]) => void }) {
  const keys = useRef(0);
  const [items, setItems] = useState<Item[]>(() => initial.map((u) => ({ key: keys.current++, src: `/api/evidence/${u.uploadId}`, picture: null, progress: 1, error: null, uploaded: u })));
  // Uploads finish in any order while others are added or removed, so they all work on the latest list.
  const latest = useRef(items);
  const running = useRef(new Map<number, UploadHandle>());
  const [reading, setReading] = useState(0);
  const [problem, setProblem] = useState<string | null>(null);
  const phone = isMobileDevice();

  function update(next: Item[]) {
    const before = latest.current.filter((i) => i.uploaded).length;
    latest.current = next;
    setItems(next);
    const done = next.flatMap((i) => (i.uploaded ? [i.uploaded] : []));
    if (done.length !== before) onChange(done);
  }
  const patch = (key: number, p: Partial<Item>) => update(latest.current.map((i) => (i.key === key ? { ...i, ...p } : i)));

  useEffect(() => {
    const uploads = running.current;
    return () => {
      for (const h of uploads.values()) h.abort();
      for (const i of latest.current) if (i.picture) URL.revokeObjectURL(i.src);
    };
  }, []);

  async function send(key: number, p: Picture) {
    patch(key, { error: null, progress: 0 });
    const h = uploadEvidence(claimId, p.blob, { contentType: p.contentType, sha256: p.sha256, durationS: null, proofId: proof.id, onProgress: (progress) => patch(key, { progress }) });
    running.current.set(key, h);
    try {
      const r = await h.promise;
      if (latest.current.some((i) => i.key === key)) patch(key, { uploaded: { uploadId: r.uploadId, sha256: r.sha256, bytes: r.bytes, durationS: null }, progress: 1 });
      else void tester.withdrawFile(r.uploadId).catch(() => undefined);
    } catch (err) {
      patch(key, { error: errorMessage(err) });
    } finally {
      running.current.delete(key);
    }
  }

  async function add(files: File[]) {
    setProblem(null);
    if (!files.length) return;
    setReading((n) => n + 1);
    for (const f of files) {
      if (latest.current.length >= proof.max) {
        setProblem(`This step takes ${plural(proof.max)} at most, so not every file was added.`);
        break;
      }
      try {
        const p = await readPicture(f);
        if (latest.current.some((i) => (i.picture ?? i.uploaded)?.sha256 === p.sha256)) {
          setProblem("You already added this picture.");
          continue;
        }
        const key = keys.current++;
        update([...latest.current, { key, src: URL.createObjectURL(p.blob), picture: p, progress: 0, error: null, uploaded: null }]);
        void send(key, p);
      } catch (err) {
        setProblem(errorMessage(err));
      }
    }
    setReading((n) => n - 1);
  }

  function remove(item: Item) {
    setProblem(null);
    running.current.get(item.key)?.abort();
    if (item.picture) URL.revokeObjectURL(item.src);
    update(latest.current.filter((i) => i.key !== item.key));
    // Not submitted, so nobody needs it any more.
    if (item.uploaded) void tester.withdrawFile(item.uploaded.uploadId).catch(() => undefined);
  }

  // A screenshot often sits in the clipboard. With two such proofs on the page, the first with room takes it.
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const files = [...(e.clipboardData?.files ?? [])].filter((f) => f.type.startsWith("image/"));
      if (e.defaultPrevented || !files.length || latest.current.length >= proof.max) return;
      e.preventDefault();
      void add(files);
    };
    document.addEventListener("paste", onPaste);
    return () => document.removeEventListener("paste", onPaste);
  }, [proof.max]);

  const done = items.filter((i) => i.uploaded).length;
  const full = items.length >= proof.max;
  return (
    <div className="stack stack-4">
      <ul className="capture-rules">
        {proof.showCode ? (
          <li>
            <Icon name="key" size={18} />
            <span>
              <strong>
                Your code <span className="session-code">{code}</span> has to be visible{proof.max > 1 ? " in at least one picture" : ""}.
              </strong>{" "}
              {phone ? "If the app does not show it, write it on the screenshot with your phone's markup tool." : "Keep this page beside the app and capture both."}
            </span>
          </li>
        ) : null}
        <li>
          <Icon name="eye" size={18} />
          <span>The builder sees everything in the picture, so crop out names, messages and balances you do not want to share. Proba removes the location and camera details.</span>
        </li>
      </ul>

      {items.length ? (
        <ul className="shots" aria-label="Your pictures">
          {items.map((i, n) => (
            <li key={i.key} className={`shot${i.error ? " shot-failed" : ""}`}>
              <img src={i.src} alt={`Picture ${n + 1}`} />
              {i.uploaded ? null : i.error ? (
                <div className="shot-state" role="alert">
                  <span className="xsmall">{i.error}</span>
                  <button type="button" className="btn btn-sm" onClick={() => void send(i.key, i.picture!)}>
                    Try again
                  </button>
                </div>
              ) : (
                <div className="shot-state">
                  <span className="xsmall num" role="status">
                    Uploading {Math.round(i.progress * 100)}%
                  </span>
                </div>
              )}
              <button type="button" className="shot-remove" onClick={() => remove(i)} aria-label={`Remove picture ${n + 1}`}>
                <Icon name="x" size={16} />
              </button>
            </li>
          ))}
        </ul>
      ) : null}

      {problem ? <Banner tone="warn">{problem}</Banner> : null}

      {full ? (
        <p className="xsmall muted">{proof.max === 1 ? "Remove it to choose another one." : "That is as many as this step takes. Remove one to add another."}</p>
      ) : (
        <label className="dropzone">
          <input
            type="file"
            accept="image/png,image/jpeg,image/webp"
            multiple={proof.max > 1}
            onChange={(e) => {
              const files = [...(e.target.files ?? [])];
              e.target.value = "";
              void add(files);
            }}
          />
          {reading ? <span className="spinner" aria-hidden="true" /> : <Icon name="upload" size={22} />}
          <span className="strong">{items.length ? "Add another picture" : proof.max === 1 ? "Choose a picture" : "Choose pictures"}</span>
          <span className="xsmall muted">
            PNG, JPEG or WebP, up to 15 MB{phone ? "" : ". You can also drop or paste it here"}
          </span>
        </label>
      )}
      <p className="xsmall muted" aria-live="polite">
        {proof.min === proof.max ? `${done} of ${proof.min} added.` : done < proof.min ? `${done} added, at least ${proof.min} needed.` : `${done} added, up to ${proof.max}.`}
      </p>
    </div>
  );
}
