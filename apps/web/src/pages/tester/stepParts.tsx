import { useState } from "react";
import { tester } from "../../api/endpoints";
import { errorMessage } from "../../api/errors";
import { attestationHash } from "../../lib/evidence";
import { occurrenceLabel } from "../../lib/format";
import { Field } from "../../ui/Field";
import { Icon } from "../../ui/Icon";
import { MockTag } from "../../ui/Status";
import { Banner } from "../../ui/States";

/** daily_open: today's Play Integrity attestation (demo mode in this release). */
export function AttestEvidence({ claimId, appUrl, occurrence, onToken, token }: { claimId: string; appUrl: string; occurrence: string; onToken: (t: { attestation: string; evidenceSha256: string }) => void; token: string | null }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function run() {
    setBusy(true);
    setError(null);
    try {
      const r = await tester.attest(claimId);
      onToken({ attestation: r.token, evidenceSha256: await attestationHash(r.token) });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="stack stack-4">
      <div>
        <MockTag kind="simulated" text="Play check in demo mode" />
      </div>
      <p className="small ink-2">
        Open the closed-test app on your phone for {occurrenceLabel(occurrence).toLowerCase()}. On a phone, Google Play Integrity attests the open; this release runs the check in demo mode.
      </p>
      {token ? (
        <div className="uploaded-line" role="status">
          <Icon name="checkCircle" size={18} />
          Today's open is attested.
        </div>
      ) : (
        <>
          {error ? <Banner tone="danger">{error}</Banner> : null}
          <div className="row row-3">
            <a className="btn" href={appUrl} target="_blank" rel="noreferrer">
              <Icon name="external" size={16} />
              Open the app
            </a>
            <button type="button" className="btn btn-primary" onClick={() => void run()} disabled={busy}>
              {busy ? <span className="spinner" aria-hidden="true" /> : <Icon name="shield" size={18} />}
              Run today's check
            </button>
          </div>
        </>
      )}
    </div>
  );
}

export interface BugFields {
  title: string;
  steps: string;
  expected: string;
  actual: string;
  device: string;
  severity: "low" | "medium" | "high" | "critical";
}

export function emptyBug(): BugFields {
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  const browser = /Edg\//.test(ua) ? "Edge" : /Chrome\//.test(ua) ? "Chrome" : /Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : "Browser";
  const os = /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iOS" : /Mac OS X/.test(ua) ? "macOS" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "";
  return { title: "", steps: "", expected: "", actual: "", device: [browser, os].filter(Boolean).join(" on "), severity: "medium" };
}

export function validateBug(b: BugFields): Partial<Record<keyof BugFields, string>> {
  const e: Partial<Record<keyof BugFields, string>> = {};
  if (b.title.trim().length < 3) e.title = "Give the bug a short title (3 characters or more).";
  if (b.steps.trim().length < 3) e.steps = "List the steps so someone else can reproduce it.";
  if (!b.expected.trim()) e.expected = "Say what you expected to happen.";
  if (!b.actual.trim()) e.actual = "Say what actually happened.";
  if (!b.device.trim()) e.device = "Name your device and browser.";
  return e;
}

export function BugForm({ value, onChange, errors }: { value: BugFields; onChange: (v: BugFields) => void; errors: Partial<Record<keyof BugFields, string>> }) {
  const set = (k: keyof BugFields) => (e: { target: { value: string } }) => onChange({ ...value, [k]: e.target.value });
  return (
    <div className="stack stack-4">
      <Field label="Title" error={errors.title}>
        <input className="input" value={value.title} onChange={set("title")} maxLength={120} placeholder="Checkout button does nothing after a failed payment" />
      </Field>
      <Field label="Steps to reproduce" hint="One per line, from a fresh start." error={errors.steps}>
        <textarea className="textarea" rows={4} value={value.steps} onChange={set("steps")} maxLength={3000} placeholder={"1. Open the app\n2. ..."} />
      </Field>
      <div className="grid-2 tight">
        <Field label="Expected result" error={errors.expected}>
          <textarea className="textarea" rows={2} value={value.expected} onChange={set("expected")} maxLength={1000} />
        </Field>
        <Field label="Actual result" error={errors.actual}>
          <textarea className="textarea" rows={2} value={value.actual} onChange={set("actual")} maxLength={1000} />
        </Field>
      </div>
      <div className="grid-2 tight">
        <Field label="Device and browser" error={errors.device}>
          <input className="input" value={value.device} onChange={set("device")} maxLength={200} />
        </Field>
        <Field label="Severity">
          <select className="select" value={value.severity} onChange={set("severity")}>
            <option value="low">Low</option>
            <option value="medium">Medium</option>
            <option value="high">High</option>
            <option value="critical">Critical</option>
          </select>
        </Field>
      </div>
    </div>
  );
}

export function ReproForm({ reproduced, notes, onChange, error }: { reproduced: boolean | null; notes: string; onChange: (v: { reproduced: boolean | null; notes: string }) => void; error?: string }) {
  return (
    <div className="stack stack-4">
      <fieldset className="fieldset">
        <legend className="field-label">Did the bug happen for you?</legend>
        <div className="choice-grid two">
          <label className="choice">
            <input type="radio" name="repro" checked={reproduced === true} onChange={() => onChange({ reproduced: true, notes })} />
            <span className="choice-title">Yes, it reproduces</span>
          </label>
          <label className="choice">
            <input type="radio" name="repro" checked={reproduced === false} onChange={() => onChange({ reproduced: false, notes })} />
            <span className="choice-title">No, it does not</span>
          </label>
        </div>
        {error ? (
          <div className="field-error" role="alert">
            <Icon name="alertCircle" size={15} />
            <span>{error}</span>
          </div>
        ) : null}
      </fieldset>
      <Field label="Notes" optional>
        <textarea className="textarea" rows={2} value={notes} onChange={(e) => onChange({ reproduced, notes: e.target.value })} maxLength={1000} />
      </Field>
    </div>
  );
}
