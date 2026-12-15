import { useState } from "react";
import { tester, type PaymentInvoiceDto } from "../../api/endpoints";
import { errorCode, errorMessage } from "../../api/errors";
import { attestationHash, invoiceNetwork, paymentProofHash } from "../../lib/evidence";
import { occurrenceLabel } from "../../lib/format";
import { useWallet } from "../../wallet/WalletProvider";
import { Hash } from "../../ui/Copy";
import { Field } from "../../ui/Field";
import { Icon } from "../../ui/Icon";
import { Money } from "../../ui/Money";
import { MockTag } from "../../ui/Status";
import { Banner } from "../../ui/States";
import { WalletGate } from "../builder/parts";
import { NET, NETWORK } from "../../lib/network";

export interface PaymentProof {
  invoice: string;
  preimage: string;
  paymentHash: string;
  evidenceSha256: string;
}

/** make_payment: fetch the app's invoice, pay it from the tester's wallet, keep the preimage as proof. */
export function PaymentEvidence({ claimId, rate, onProof, proof }: { claimId: string; rate: number; onProof: (p: PaymentProof) => void; proof: PaymentProof | null }) {
  const { controller } = useWallet();
  const [inv, setInv] = useState<PaymentInvoiceDto | null>(null);
  const [busy, setBusy] = useState<"fetch" | "pay" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [wrongNetwork, setWrongNetwork] = useState(false);

  async function fetchInvoice() {
    setBusy("fetch");
    setError(null);
    try {
      const r = await tester.paymentInvoice(claimId);
      setInv(r);
      setWrongNetwork(invoiceNetwork(r.invoice) !== NETWORK);
    } catch (err) {
      if (errorCode(err) === "wrong_network") setWrongNetwork(true);
      else setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  async function pay() {
    if (!inv) return;
    setBusy("pay");
    setError(null);
    try {
      const r = await controller.payInvoice(inv.invoice, { timeoutMs: 60_000 });
      if (r.status === "Success" && r.preimage) {
        const evidenceSha256 = await paymentProofHash({ invoice: inv.invoice, preimage: r.preimage });
        onProof({ invoice: inv.invoice, preimage: r.preimage, paymentHash: r.paymentHash, evidenceSha256 });
      } else if (r.status === "Failed") {
        setError(r.failedError ? `The payment failed: ${r.failedError}` : "The payment failed. Nothing left your wallet.");
      } else {
        setError("The payment is still in flight. Wait a moment and try again; it will not be paid twice.");
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  if (proof) {
    return (
      <div className="stack stack-3">
        <div className="uploaded-line" role="status">
          <Icon name="checkCircle" size={18} />
          Paid. The preimage proves it, so this step verifies itself.
        </div>
        <dl className="dl">
          <dt>Payment hash</dt>
          <dd>
            <Hash value={proof.paymentHash} label="payment hash" />
          </dd>
          <dt>Preimage</dt>
          <dd>
            <Hash value={proof.preimage} label="preimage" />
          </dd>
        </dl>
      </div>
    );
  }

  return (
    <div className="stack stack-4">
      {!inv ? (
        <>
          <p className="small ink-2">The app gives you a small invoice. Paying it from your Proba wallet returns a preimage, which proves the payment happened.</p>
          {error ? <Banner tone="danger">{error}</Banner> : null}
          {wrongNetwork ? <WrongNetwork /> : null}
          <div>
            <button type="button" className="btn" onClick={() => void fetchInvoice()} disabled={busy !== null}>
              {busy === "fetch" ? <span className="spinner" aria-hidden="true" /> : <Icon name="receipt" size={18} />}
              Get the app's invoice
            </button>
          </div>
        </>
      ) : (
        <>
          <div className="invoice-card">
            <div className="row row-between">
              <div className="stack stack-1">
                <span className="xsmall muted">Pay to</span>
                <span className="row strong">
                  {inv.payeeName ?? "The app"}
                  {inv.sampleMerchant ? <MockTag kind="sampleMerchant" /> : null}
                </span>
              </div>
              <Money shannons={inv.amountShannons} rate={rate} />
            </div>
            <div className="stack stack-1">
              <span className="xsmall muted">Invoice</span>
              <Hash value={inv.invoice} label="invoice" keep={14} />
            </div>
          </div>
          {wrongNetwork ? (
            <WrongNetwork />
          ) : (
            <WalletGate action="Paying">
              {error ? <Banner tone="danger">{error}</Banner> : null}
              <div>
                <button type="button" className="btn btn-primary" onClick={() => void pay()} disabled={busy !== null}>
                  {busy === "pay" ? <span className="spinner" aria-hidden="true" /> : <Icon name="zap" size={18} />}
                  {busy === "pay" ? "Paying" : "Pay with my wallet"}
                </button>
              </div>
            </WalletGate>
          )}
        </>
      )}
    </div>
  );
}

function WrongNetwork() {
  return (
    <Banner tone="danger" title="This invoice is for another network">
      This Proba runs on Fiber {NET.label.toLowerCase()}, and this invoice is not a {NET.label.toLowerCase()} ({NET.invoiceCurrency}) invoice, so your wallet will not pay it. Tell the builder; nothing was paid.
    </Banner>
  );
}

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
