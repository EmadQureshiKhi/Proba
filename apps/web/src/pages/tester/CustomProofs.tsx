import {
  PROOF_LABELS,
  answerProblem,
  customEvidenceSha256,
  linkProblem,
  maskExample,
  normalisePaymentProof,
  proofSummary,
  type ClaimDto,
  type EvidencePart,
  type ProofConfig,
  type ProofOf,
  type PublicCampaignDto,
  type SubmittedProof,
} from "@proba/shared";
import { useState } from "react";
import type { ProofValue, ProofValues } from "../../lib/claimDraft";
import { CopyButton } from "../../ui/Copy";
import { Field } from "../../ui/Field";
import { Icon } from "../../ui/Icon";
import { Capture } from "./Capture";
import { PaymentEvidence } from "./PaymentEvidence";
import { Screenshots } from "./Screenshots";

/** Whether this proof is there and has the right form; what only the server can check comes back after submitting. */
export function proofReady(p: ProofConfig, v: ProofValue | undefined): boolean {
  switch (p.type) {
    case "recording":
      return Boolean(v?.upload);
    case "screenshot":
      return (v?.pictures?.length ?? 0) >= p.min;
    case "payment":
      return Boolean(v?.payment);
    case "text":
      return answerProblem(p, v?.text ?? "") === null;
    case "link":
      return linkProblem(p, v?.text ?? "") === null;
  }
}

/** The proofs in the form the server reads them, with the hash that binds them to this claim. */
export async function handIn(claimId: string, proofs: ProofConfig[], values: ProofValues): Promise<{ proofs: SubmittedProof[]; evidenceSha256: string }> {
  const parts: EvidencePart[] = [];
  const out: SubmittedProof[] = [];
  for (const p of proofs) {
    const v = values[p.id] ?? {};
    if (p.type === "recording") {
      parts.push({ id: p.id, type: "recording", sha256: [v.upload!.sha256] });
      out.push({ id: p.id, uploadIds: [v.upload!.uploadId] });
    } else if (p.type === "screenshot") {
      parts.push({ id: p.id, type: "screenshot", sha256: v.pictures!.map((u) => u.sha256) });
      out.push({ id: p.id, uploadIds: v.pictures!.map((u) => u.uploadId) });
    } else if (p.type === "payment") {
      const paid = normalisePaymentProof(v.payment!);
      parts.push({ id: p.id, type: "payment", ...paid });
      out.push({ id: p.id, payment: paid });
    } else {
      const value = (v.text ?? "").trim();
      parts.push({ id: p.id, type: p.type, value });
      out.push({ id: p.id, text: value });
    }
  }
  return { proofs: out, evidenceSha256: await customEvidenceSha256(claimId, parts) };
}

/** The tester's one-time code, and where it has to show up. */
export function CodeCard({ code, proofs }: { code: string; proofs: ProofConfig[] }) {
  const recorded = proofs.some((p) => p.type === "recording");
  const pictured = proofs.some((p) => p.type === "screenshot" && p.showCode);
  const invoiced = proofs.some((p) => p.type === "payment" && p.requireCode);
  const show = recorded && pictured ? "Show it at the start of your recording and in a picture" : recorded ? "Show it at the start of your recording" : pictured ? "It has to be visible in your pictures" : null;
  return (
    <section className="card card-pad code-strip" aria-label="Your one-time code">
      <div className="stack stack-1">
        <span className="section-title">Your one-time code</span>
        <span className="row row-nowrap">
          <span className="session-code">{code}</span>
          <CopyButton value={code} label="code" />
        </span>
      </div>
      <p className="small ink-2">
        {show && invoiced
          ? `${show}. The app gets it when you open it from here, and puts it in the invoice.`
          : show
            ? `${show}, so the reviewer knows it is yours and new.`
            : invoiced
              ? "The app gets it when you open it from here, and puts it in the invoice you pay."
              : "The app gets it when you open it from here. If the app asks for a Proba code, this is it."}
      </p>
    </section>
  );
}

/** One card per proof, in the builder's order. */
export function ProofCards({
  claim,
  c,
  appUrl,
  proofs,
  values,
  errors,
  onChange,
}: {
  claim: ClaimDto;
  c: PublicCampaignDto;
  appUrl: string;
  proofs: ProofConfig[];
  values: ProofValues;
  /** What the server said about a proof when it was handed in. */
  errors: Record<string, string>;
  onChange: (id: string, v: ProofValue) => void;
}) {
  return (
    <>
      {proofs.map((p, i) => {
        const v = values[p.id];
        const ready = proofReady(p, v) && !errors[p.id];
        return (
          <section key={p.id} className="card" aria-label={`Proof ${i + 1}: ${p.label}`}>
            <div className="card-head">
              <div className="stack stack-1" style={{ minWidth: 0 }}>
                <h2 className="section-title">
                  {proofs.length > 1 ? `Proof ${i + 1} of ${proofs.length} · ` : ""}
                  {PROOF_LABELS[p.type]}
                </h2>
                <span className="proof-ask">{p.label}</span>
              </div>
              {ready ? (
                <span className="tp-state paid proof-ready">
                  <Icon name="checkCircle" size={16} />
                  Ready
                </span>
              ) : null}
            </div>
            <div className="card-body">
              {p.type === "recording" ? (
                <Capture
                  claimId={claim.id}
                  proofId={p.id}
                  sessionCode={claim.sessionCode}
                  rule={{ minS: p.minS, maxS: p.maxS }}
                  withMic={p.voice}
                  appUrl={appUrl}
                  initial={v?.upload ?? null}
                  onUploaded={(upload) => onChange(p.id, { upload })}
                  onCleared={() => onChange(p.id, {})}
                />
              ) : p.type === "screenshot" ? (
                <Screenshots claimId={claim.id} proof={p} code={claim.sessionCode} initial={v?.pictures ?? []} onChange={(pictures) => onChange(p.id, { pictures })} />
              ) : p.type === "payment" ? (
                <PaymentEvidence sample={c.sampleMerchant !== false} code={p.requireCode ? claim.sessionCode : null} minCkb={p.minCkb} claimId={claim.id} rate={c.ckbUsdRate} proof={v?.payment ?? null} onProof={(payment) => onChange(p.id, { payment })} />
              ) : (
                <TextAnswer p={p} value={v?.text ?? ""} serverError={errors[p.id]} triesUsed={claim.wrongAnswers ?? 0} onChange={(text) => onChange(p.id, { text })} />
              )}
            </div>
          </section>
        );
      })}
    </>
  );
}

function TextAnswer({ p, value, serverError, triesUsed, onChange }: { p: ProofOf<"text"> | ProofOf<"link">; value: string; serverError?: string; triesUsed: number; onChange: (v: string) => void }) {
  const [left, setLeft] = useState(false);
  // Say what is wrong once the field is left, not while it is being typed.
  const own = left && value.trim() ? (p.type === "link" ? linkProblem(p, value) : answerProblem(p, value)) : null;
  const props = { value, onBlur: () => setLeft(true), autoComplete: "off", maxLength: p.type === "link" ? 1000 : 2000 };
  const limited = p.type === "text" && (p.format === "list" || p.format === "codes");
  const hint =
    p.type === "link"
      ? p.host
        ? `A full address on ${p.host}, starting with https://`
        : "A full address, starting with https://"
      : p.format === "pattern" && p.mask
        ? `Looks like ${maskExample(p.mask)}`
        : p.format === "codes"
          ? "The app shows it when you finish. It works once."
          : p.format === "number"
            ? "Numbers only"
            : undefined;
  return (
    <div className="stack stack-2">
      <Field label={p.type === "link" ? "Link" : "Your answer"} hint={hint} error={own ?? serverError}>
        {p.type === "text" && p.format === "free" ? (
          <textarea className="textarea" rows={4} {...props} onChange={(e) => onChange(e.target.value)} />
        ) : (
          <input
            className={`input${p.type === "text" && (p.format === "pattern" || p.format === "codes") ? " mono-input" : ""}`}
            type={p.type === "link" ? "url" : "text"}
            inputMode={p.type === "link" ? "url" : p.type === "text" && p.format === "number" ? "decimal" : p.type === "text" && p.format === "email" ? "email" : undefined}
            autoCapitalize="off"
            spellCheck={false}
            {...props}
            onChange={(e) => onChange(e.target.value)}
          />
        )}
      </Field>
      {limited && triesUsed === 0 ? <p className="xsmall muted">Checked when you submit. You have 5 tries.</p> : null}
    </div>
  );
}

/** "Still missing: a link, a written answer." */
export function missingText(proofs: ProofConfig[], values: ProofValues): string | null {
  const names = proofs.filter((p) => !proofReady(p, values[p.id])).map((p) => proofSummary(p));
  return names.length ? `Still missing: ${names.map((n) => n.charAt(0).toLowerCase() + n.slice(1)).join(", ")}.` : null;
}
