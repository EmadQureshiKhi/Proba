import type { PaymentCheckDto } from "@proba/shared";
import { useEffect, useRef, useState } from "react";
import { tester, type PaymentInvoiceDto } from "../../api/endpoints";
import { errorCode, errorMessage } from "../../api/errors";
import type { PaidInvoice } from "../../lib/claimDraft";
import { invoiceNetwork, paymentProofHash } from "../../lib/evidence";
import { fmtDateTime } from "../../lib/format";
import { NET, NETWORK } from "../../lib/network";
import { payFailure } from "../../lib/pay-failure";
import type { PayResult } from "../../wallet/controller";
import { useWallet } from "../../wallet/WalletProvider";
import { Hash } from "../../ui/Copy";
import { Field } from "../../ui/Field";
import { Icon } from "../../ui/Icon";
import { Money } from "../../ui/Money";
import { MockTag, OLD_CHANNEL_CLOSING } from "../../ui/Status";
import { Banner } from "../../ui/States";
import { WalletGate } from "../builder/parts";


interface Props {
  claimId: string;
  rate: number;
  proof: PaidInvoice | null;
  onProof: (p: PaidInvoice) => void;
  /** The one-time code the app has to put in its invoice, when the step asks for it. */
  code?: string | null;
  minCkb?: number;
}

/**
 * A payment made to the app under test. Proba's sample shop hands its invoice to the step; an app with its own node
 * shows the invoice itself, so the tester pastes it, and the preimage too when they paid inside the app.
 */
export function PaymentEvidence({ sample, ...props }: Props & { sample: boolean }) {
  if (props.proof) return <Paid proof={props.proof} />;
  return sample ? <SamplePayment {...props} /> : <AppPayment {...props} />;
}

function Paid({ proof }: { proof: PaidInvoice }) {
  return (
    <div className="stack stack-3">
      <div className="uploaded-line" role="status">
        <Icon name="checkCircle" size={18} />
        Paid. The preimage proves the payment.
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

function usePay(onProof: Props["onProof"]) {
  const { controller } = useWallet();
  const [paying, setPaying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function pay(invoice: string) {
    setPaying(true);
    setError(null);
    try {
      const r: PayResult = await controller.payInvoice(invoice, { timeoutMs: 60_000 });
      if (r.status === "Success" && r.preimage) {
        onProof({ invoice, preimage: r.preimage, paymentHash: r.paymentHash, evidenceSha256: await paymentProofHash({ invoice, preimage: r.preimage }) });
      } else if (r.status === "Failed") {
        setError(payFailure(r.failedError));
      } else {
        setError("The payment is still on its way. Wait a moment and press Pay again: the same invoice is never paid twice.");
      }
    } catch (err) {
      setError(payFailure(errorMessage(err)));
    } finally {
      setPaying(false);
    }
  }
  return { pay, paying, error, setError };
}

function PayButton({ paying, onPay, disabled }: { paying: boolean; onPay: () => void; disabled?: boolean }) {
  const { state } = useWallet();
  return (
    <>
      <button type="button" className="btn btn-primary" onClick={onPay} disabled={paying || disabled}>
        {paying ? <span className="spinner" aria-hidden="true" /> : <Icon name="zap" size={18} />}
        {paying ? "Paying" : "Pay with my wallet"}
      </button>
      {paying && state.oldChannelClosing ? (
        <span className="small ink-2" role="status">
          {OLD_CHANNEL_CLOSING}
        </span>
      ) : null}
    </>
  );
}

function SamplePayment({ claimId, rate, onProof }: Props) {
  const [inv, setInv] = useState<PaymentInvoiceDto | null>(null);
  const [fetching, setFetching] = useState(false);
  const [wrongNetwork, setWrongNetwork] = useState(false);
  const { pay, paying, error, setError } = usePay(onProof);

  async function fetchInvoice() {
    setFetching(true);
    setError(null);
    try {
      const r = await tester.paymentInvoice(claimId);
      setInv(r);
      setWrongNetwork(invoiceNetwork(r.invoice) !== NETWORK);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setFetching(false);
    }
  }

  if (!inv) {
    return (
      <div className="stack stack-4">
        <p className="small ink-2">The app gives you a small invoice. Paying it from your Proba wallet returns a preimage, which proves the payment happened.</p>
        {error ? <Banner tone="danger">{error}</Banner> : null}
        <div>
          <button type="button" className="btn" onClick={() => void fetchInvoice()} disabled={fetching}>
            {fetching ? <span className="spinner" aria-hidden="true" /> : <Icon name="receipt" size={18} />}
            Get the app's invoice
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="stack stack-4">
      <InvoiceCard payee={inv.payeeName ?? "The app"} sample={inv.sampleMerchant} amountShannons={inv.amountShannons} rate={rate} invoice={inv.invoice} />
      {wrongNetwork ? (
        <Banner tone="danger" title="This invoice is for another network">
          This Proba runs on Fiber {NET.label.toLowerCase()}, and this invoice is not a {NET.label.toLowerCase()} ({NET.invoiceCurrency}) invoice, so your wallet will not pay it. Tell the builder; nothing was paid.
        </Banner>
      ) : (
        <WalletGate action="Paying">
          {error ? <Banner tone="danger">{error}</Banner> : null}
          <div className="row">
            <PayButton paying={paying} onPay={() => void pay(inv.invoice)} />
          </div>
        </WalletGate>
      )}
    </div>
  );
}

function InvoiceCard({ payee, sample, amountShannons, rate, invoice }: { payee: string; sample?: boolean; amountShannons: string | null; rate: number; invoice: string }) {
  return (
    <div className="invoice-card">
      <div className="row row-between">
        <div className="stack stack-1">
          <span className="xsmall muted">Pay to</span>
          <span className="row strong">
            {payee}
            {sample ? <MockTag kind="sampleMerchant" /> : null}
          </span>
        </div>
        {amountShannons !== null ? <Money shannons={amountShannons} rate={rate} /> : <span className="small ink-2">Any amount</span>}
      </div>
      <div className="stack stack-1">
        <span className="xsmall muted">Invoice</span>
        <Hash value={invoice} label="invoice" keep={14} />
      </div>
    </div>
  );
}

/** The app issues its own invoices: paste one, then pay it here or paste the preimage of a payment made in the app. */
function AppPayment({ claimId, rate, onProof, code, minCkb }: Props) {
  const [text, setText] = useState("");
  const [preimage, setPreimage] = useState("");
  const [checked, setChecked] = useState<{ invoice: string; dto: PaymentCheckDto } | null>(null);
  const [checking, setChecking] = useState<"invoice" | "preimage" | null>(null);
  const [invoiceError, setInvoiceError] = useState<string | null>(null);
  const [preimageError, setPreimageError] = useState<string | null>(null);
  const { pay, paying, error, setError } = usePay(onProof);
  const asked = useRef("");

  const invoice = text.replace(/\s+/g, "");
  // Check as soon as something is pasted; typing by hand settles for half a second first.
  useEffect(() => {
    if (!invoice || asked.current === invoice) return;
    const t = setTimeout(() => void checkInvoice(invoice), 500);
    return () => clearTimeout(t);
  });

  async function checkInvoice(value: string) {
    asked.current = value;
    setChecked(null);
    setInvoiceError(null);
    setError(null);
    setChecking("invoice");
    try {
      const dto = await tester.paymentCheck(claimId, value);
      if (asked.current === value) setChecked({ invoice: value, dto });
    } catch (err) {
      if (asked.current !== value) return;
      setInvoiceError(errorMessage(err));
      // The check itself did not run (offline, busy): the same text may be checked again.
      if (errorCode(err) !== "payment_not_verified") asked.current = "";
    } finally {
      if (asked.current === value || !asked.current) setChecking(null);
    }
  }

  async function checkPreimage() {
    if (!checked) return;
    setPreimageError(null);
    if (!preimage.trim()) {
      setPreimageError("Paste the preimage the app shows once the payment went through.");
      return;
    }
    setChecking("preimage");
    try {
      const dto = await tester.paymentCheck(claimId, checked.invoice, preimage.trim());
      const proof = { invoice: checked.invoice, preimage: preimage.trim() };
      onProof({ ...proof, paymentHash: dto.paymentHash, evidenceSha256: await paymentProofHash(proof) });
    } catch (err) {
      setPreimageError(errorMessage(err));
    } finally {
      setChecking(null);
    }
  }

  return (
    <div className="stack stack-4">
      <p className="small ink-2">
        This app shows its own invoice. Open the app, start the payment, and copy the invoice here before you pay. The preimage of the payment proves it happened.
        {minCkb ? ` It has to be ${minCkb} CKB or more.` : ""}
      </p>
      {code ? (
        <p className="small ink-2">
          The invoice has to carry your code <span className="session-code">{code}</span>. Open the app from the button above and it knows the code; if it asks for one, type it in.
        </p>
      ) : null}
      <Field label="The app's invoice" hint={`A long text that starts with "${NET.invoiceCurrency.toLowerCase()}".`} error={invoiceError}>
        <textarea
          className="textarea mono-input"
          rows={3}
          value={text}
          spellCheck={false}
          autoCapitalize="off"
          autoComplete="off"
          onChange={(e) => {
            setText(e.target.value);
            setInvoiceError(null);
            if (e.target.value.replace(/\s+/g, "") !== asked.current) {
              asked.current = "";
              setChecked(null);
              setChecking(null);
            }
          }}
        />
      </Field>
      {checking === "invoice" ? (
        <div className="capture-status" role="status">
          <span className="spinner" aria-hidden="true" />
          Checking the invoice
        </div>
      ) : null}
      {invoiceError && !asked.current ? (
        <div>
          <button type="button" className="btn btn-sm" onClick={() => void checkInvoice(invoice)}>
            Check again
          </button>
        </div>
      ) : null}
      {checked ? (
        <>
          <InvoiceCard payee="The app under test" amountShannons={checked.dto.amountShannons} rate={rate} invoice={checked.invoice} />
          {checked.dto.expired ? (
            <Banner tone="warn" icon="clock" title={`This invoice expired${checked.dto.expiresAt ? ` at ${fmtDateTime(checked.dto.expiresAt)}` : ""}`}>
              If you paid it before then, paste the preimage below. Otherwise get a new invoice from the app and paste that one.
            </Banner>
          ) : (
            <section className="stack stack-3" aria-label="Pay it here">
              <h3 className="h-card">Pay it from your Proba wallet</h3>
              <WalletGate action="Paying">
                {error ? <Banner tone="danger">{error}</Banner> : null}
                <div className="row">
                  <PayButton paying={paying} onPay={() => void pay(checked.invoice)} disabled={checking !== null} />
                </div>
              </WalletGate>
            </section>
          )}
          <section className="stack stack-3 or-section" aria-label="Paid in the app">
            <h3 className="h-card">{checked.dto.expired ? "You already paid it" : "Or you paid inside the app"}</h3>
            <Field label="Preimage" hint="The app shows it in the payment's receipt or details: 64 characters, digits and the letters a to f." error={preimageError}>
              <input className="input mono-input" value={preimage} spellCheck={false} autoCapitalize="off" autoComplete="off" onChange={(e) => (setPreimage(e.target.value), setPreimageError(null))} />
            </Field>
            <div>
              <button type="button" className="btn" onClick={() => void checkPreimage()} disabled={checking !== null || paying}>
                {checking === "preimage" ? <span className="spinner" aria-hidden="true" /> : <Icon name="check" size={18} />}
                Check the payment
              </button>
            </div>
          </section>
        </>
      ) : null}
    </div>
  );
}
