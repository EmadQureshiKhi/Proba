import { CLAIM_WINDOWS_S, DEVICES, DEVICE_LABELS, MAX_PROOFS, MAX_SCREENSHOTS, PROOF_LABELS, PROOF_TYPES, REVIEW_WINDOWS_S, TEXT_FORMATS, TEXT_FORMAT_LABELS, maskExample, type ProofType, type ReviewMode, type StepDevice, type TextFormat } from "@proba/shared";
import { useId, useState, type ReactNode } from "react";
import { DEFAULT_LABEL, addProof, canBeAutomatic, eventName, type DraftCustom, type DraftProof } from "../../lib/customDraft";
import { hoursLabel } from "../../lib/format";
import { windowLabel } from "../../lib/step-facts";
import { Field, FieldError } from "../../ui/Field";
import { Icon } from "../../ui/Icon";

interface Props {
  custom: DraftCustom;
  sampleShop: boolean;
  /** A live campaign: only the words can change. */
  wordingOnly: boolean;
  /** How many codes this step hands out: testers times the times per tester. */
  codesNeeded: number;
  error: (field: string) => string | undefined;
  onTouch: (field: string) => void;
  onChange: (patch: Partial<DraftCustom>) => void;
}

/** The part of a step only custom steps have: what counts as done, the proofs, who checks them and the times. */
export function CustomStepEditor({ custom: c, sampleShop, wordingOnly, codesNeeded, error, onTouch, onChange }: Props) {
  const setProof = (id: string, patch: Partial<DraftProof>) => onChange({ proofs: c.proofs.map((p) => (p.id === id ? { ...p, ...patch } : p)) });
  const setProofs = (proofs: DraftProof[]) => {
    // "Automatic" only holds while a machine can check every proof.
    const review = c.review === "automatic" && !canBeAutomatic(proofs, sampleShop) ? "both" : c.review;
    onChange({ proofs, review });
  };
  return (
    <>
      <Field label="What counts as done" hint="Testers read this before they start, and it decides whether a step is approved." error={error("doneRule")}>
        <textarea className="textarea" rows={2} value={c.doneRule} onChange={(e) => onChange({ doneRule: e.target.value })} onBlur={() => onTouch("doneRule")} maxLength={500} placeholder="The recording shows a finished game and the score on screen." />
      </Field>

      <div className="stack stack-3">
        <div className="row row-between">
          <span className="field-label">What testers hand in</span>
          <span className="small muted">
            {c.proofs.length} of {MAX_PROOFS}, all required
          </span>
        </div>
        {error("proofs") ? <FieldError>{error("proofs")}</FieldError> : null}
        {c.proofs.map((p, i) => (
          <ProofEditor
            key={p.id}
            proof={p}
            index={i}
            only={c.proofs.length === 1}
            wordingOnly={wordingOnly}
            codesNeeded={codesNeeded}
            sampleShop={sampleShop}
            error={(f) => error(`proofs.${i}.${f}`)}
            onTouch={(f) => onTouch(`proofs.${i}.${f}`)}
            onChange={(patch) => setProof(p.id, patch)}
            onType={(type) =>
              // A label the builder wrote stays; the default one follows the type.
              setProofs(c.proofs.map((x) => (x.id === p.id ? { ...x, type, label: x.label.trim() === "" || x.label === DEFAULT_LABEL[x.type] ? DEFAULT_LABEL[type] : x.label } : x)))
            }
            onRemove={() => setProofs(c.proofs.filter((x) => x.id !== p.id))}
          />
        ))}
        {c.proofs.length < MAX_PROOFS && !wordingOnly ? (
          <button type="button" className="btn btn-sm self-start" onClick={() => setProofs(addProof(c, c.proofs.some((p) => p.type === "text") ? "link" : "text").proofs)}>
            <Icon name="plus" size={16} />
            Add another proof
          </button>
        ) : null}
        {c.proofs.length === MAX_PROOFS && !wordingOnly ? <p className="small ink-2">Three proofs take testers longer, and one missing proof means the step cannot be handed in. Keep only the ones you need to decide.</p> : null}
      </div>

      <ReviewChoice custom={c} sampleShop={sampleShop} disabled={wordingOnly} error={error("review")} onChange={(review) => onChange({ review })} />

      <div className="custom-row">
        {c.review !== "automatic" ? (
          <Field label="Your time to review" hint="Then it is approved and paid." error={error("reviewWindowS")}>
            <select className="select" disabled={wordingOnly} value={c.reviewWindowS} onChange={(e) => onChange({ reviewWindowS: Number(e.target.value) })}>
              {REVIEW_WINDOWS_S.map((s) => (
                <option key={s} value={s}>
                  {hoursLabel(s)}
                </option>
              ))}
            </select>
          </Field>
        ) : null}
        <Field label="Tester's time to finish" hint="Their pay stays reserved." error={error("claimWindowS")}>
          <select className="select" disabled={wordingOnly} value={c.claimWindowS} onChange={(e) => onChange({ claimWindowS: Number(e.target.value) })}>
            {CLAIM_WINDOWS_S.map((s) => (
              <option key={s} value={s}>
                {windowLabel(s)}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Device" hint="Where the step can be started." error={error("device")}>
          <select className="select" disabled={wordingOnly} value={c.device} onChange={(e) => onChange({ device: e.target.value as StepDevice })}>
            {DEVICES.map((d) => (
              <option key={d} value={d}>
                {DEVICE_LABELS[d]}
              </option>
            ))}
          </select>
        </Field>
      </div>
      <Switch checked={c.daily} disabled={wordingOnly} onChange={(daily) => onChange({ daily })} title="Once a day" hint="Testers do this step on different days, on the real clock. Times per tester then counts days." />
    </>
  );
}

function ReviewChoice({ custom: c, sampleShop, disabled, error, onChange }: { custom: DraftCustom; sampleShop: boolean; disabled: boolean; error?: string; onChange: (r: ReviewMode) => void }) {
  const name = useId();
  const automatic = canBeAutomatic(c.proofs, sampleShop);
  const options: Array<{ value: ReviewMode; title: string; desc: string; off?: boolean }> = [
    { value: "builder", title: "You", desc: "You look at each one and approve or reject it." },
    { value: "both", title: "Proba, then you", desc: "Proba turns away what fails a check, you review the rest." },
    { value: "automatic", title: "Proba alone", desc: automatic ? "Checked and paid at once, with nobody looking." : "Needs proofs a machine can check: a message from your app, a payment with the tester's code, or single-use codes.", off: !automatic },
  ];
  return (
    <fieldset className="fieldset">
      <legend className="field-label">Who checks it</legend>
      <div className="choice-grid choice-grid-3">
        {options.map((o) => (
          <label key={o.value} className="choice" data-off={o.off || undefined}>
            <input type="radio" name={name} value={o.value} checked={c.review === o.value} disabled={disabled || o.off} onChange={() => onChange(o.value)} />
            <span>
              <span className="choice-title">{o.title}</span>
              <span className="choice-desc">{o.desc}</span>
            </span>
          </label>
        ))}
      </div>
      {error ? <FieldError>{error}</FieldError> : null}
    </fieldset>
  );
}

function ProofEditor({
  proof: p,
  index,
  only,
  wordingOnly,
  codesNeeded,
  sampleShop,
  error,
  onTouch,
  onChange,
  onType,
  onRemove,
}: {
  proof: DraftProof;
  index: number;
  only: boolean;
  wordingOnly: boolean;
  codesNeeded: number;
  sampleShop: boolean;
  error: (field: string) => string | undefined;
  onTouch: (field: string) => void;
  onChange: (patch: Partial<DraftProof>) => void;
  onType: (type: ProofType) => void;
  onRemove: () => void;
}) {
  return (
    <div className="proof-edit" role="group" aria-label={`Proof ${index + 1}: ${PROOF_LABELS[p.type]}`}>
      <div className="proof-edit-top">
        <Field label={`Proof ${index + 1}`} error={error("type")}>
          <select className="select" disabled={wordingOnly} value={p.type} onChange={(e) => onType(e.target.value as ProofType)}>
            {PROOF_TYPES.map((t) => (
              <option key={t} value={t}>
                {PROOF_LABELS[t]}
              </option>
            ))}
          </select>
        </Field>
        {only || wordingOnly ? null : (
          <button type="button" className="btn btn-ghost btn-sm icon-btn" onClick={onRemove} aria-label={`Remove proof ${index + 1}`}>
            <Icon name="trash" size={16} />
          </button>
        )}
      </div>
      <Field label={p.type === "confirm" ? "What your app confirms" : "What to ask for"} hint={ASK_HINT[p.type]} error={error("label")}>
        <input className="input" value={p.label} onChange={(e) => onChange({ label: e.target.value })} onBlur={() => onTouch("label")} maxLength={120} />
      </Field>
      <ProofSettings p={p} wordingOnly={wordingOnly} codesNeeded={codesNeeded} sampleShop={sampleShop} error={error} onTouch={onTouch} onChange={onChange} />
    </div>
  );
}

const ASK_HINT: Record<ProofType, string> = {
  recording: "The tester's one-time code has to be visible in the recording.",
  screenshot: "What has to be in the picture. You look at each one.",
  text: "A question, or what to copy from your app.",
  link: "For example the tester's public result page. You open it; Proba never does.",
  payment: "A Fiber invoice from your app's node, paid by the tester.",
  confirm: "Testers read this. They hand in nothing themselves.",
};

function ProofSettings({ p, wordingOnly, codesNeeded, sampleShop, error, onTouch, onChange }: { p: DraftProof; wordingOnly: boolean; codesNeeded: number; sampleShop: boolean; error: (f: string) => string | undefined; onTouch: (f: string) => void; onChange: (patch: Partial<DraftProof>) => void }): ReactNode {
  switch (p.type) {
    case "recording":
      return (
        <>
          <div className="step-price-row">
            <Field label="Shortest, in seconds" error={error("minS")}>
              <input className="input" type="number" inputMode="numeric" min={5} max={600} disabled={wordingOnly} value={p.minS} onChange={(e) => onChange({ minS: e.target.value })} onBlur={() => onTouch("minS")} />
            </Field>
            <Field label="Longest, in seconds" error={error("maxS")}>
              <input className="input" type="number" inputMode="numeric" min={10} max={600} disabled={wordingOnly} value={p.maxS} onChange={(e) => onChange({ maxS: e.target.value })} onBlur={() => onTouch("maxS")} />
            </Field>
          </div>
          <Switch checked={p.voice} disabled={wordingOnly} onChange={(voice) => onChange({ voice })} title="Testers talk while recording" hint="Proba asks for the microphone too." />
        </>
      );
    case "screenshot":
      return (
        <>
          <div className="step-price-row">
            <Field label="At least" error={error("min")}>
              <input className="input" type="number" inputMode="numeric" min={1} max={MAX_SCREENSHOTS} disabled={wordingOnly} value={p.min} onChange={(e) => onChange({ min: e.target.value })} onBlur={() => onTouch("min")} />
            </Field>
            <Field label="At most" error={error("max")}>
              <input className="input" type="number" inputMode="numeric" min={1} max={MAX_SCREENSHOTS} disabled={wordingOnly} value={p.max} onChange={(e) => onChange({ max: e.target.value })} onBlur={() => onTouch("max")} />
            </Field>
          </div>
          <Switch
            checked={p.showCode}
            disabled={wordingOnly}
            onChange={(showCode) => onChange({ showCode })}
            title="The tester's code has to be visible"
            hint={p.showCode ? "It shows the picture is theirs and new. Testers keep it beside the app on a computer, or write it on the picture on a phone." : "Turn this off only if the picture shows something personal, such as their account name in your app. Otherwise a picture could be anyone's."}
          />
        </>
      );
    case "text":
      return (
        <>
          <Field label="Kind of answer" error={error("format")}>
            <select className="select" disabled={wordingOnly} value={p.format} onChange={(e) => onChange({ format: e.target.value as TextFormat })}>
              {TEXT_FORMATS.map((f) => (
                <option key={f} value={f}>
                  {TEXT_FORMAT_LABELS[f]}
                </option>
              ))}
            </select>
          </Field>
          {p.format === "pattern" ? (
            <Field label="Pattern" hint={p.mask.trim() ? `Fits ${maskExample(p.mask)}. A is a letter, 9 a digit, * either.` : "A is a letter, 9 a digit, * either. Everything else has to match as written."} error={error("mask")}>
              <input className="input mono-input" disabled={wordingOnly} value={p.mask} onChange={(e) => onChange({ mask: e.target.value })} onBlur={() => onTouch("mask")} maxLength={40} spellCheck={false} placeholder="AAA-9999" />
            </Field>
          ) : null}
          {p.format === "list" || p.format === "codes" ? <AnswerList p={p} wordingOnly={wordingOnly} codesNeeded={codesNeeded} error={error("answers")} onTouch={() => onTouch("answers")} onChange={(answers) => onChange({ answers })} /> : null}
        </>
      );
    case "link":
      return (
        <Field label="Site the link has to be on" optional hint="Leave it empty to accept any site." error={error("host")}>
          <input className="input" disabled={wordingOnly} value={p.host} onChange={(e) => onChange({ host: e.target.value })} onBlur={() => onTouch("host")} spellCheck={false} autoCapitalize="off" placeholder="example.com" maxLength={200} />
        </Field>
      );
    case "payment":
      return (
        <>
          {sampleShop ? null : <PaymentCode custom checked={p.requireCode} disabled={wordingOnly} onChange={(requireCode) => onChange({ requireCode })} />}
          <Field label="Smallest payment, in CKB" optional error={error("minCkb")}>
            <input className="input input-short" type="number" inputMode="decimal" min={0} disabled={wordingOnly} value={p.minCkb} onChange={(e) => onChange({ minCkb: e.target.value })} onBlur={() => onTouch("minCkb")} />
          </Field>
        </>
      );
    case "confirm":
      return (
        <div className="stack stack-2">
          <Field label="Event name" hint="What your server calls it when it tells Proba. Each step has its own." error={error("event")}>
            <input className="input mono-input" disabled={wordingOnly} value={p.event} onChange={(e) => onChange({ event: eventName(e.target.value) })} onBlur={() => onTouch("event")} maxLength={40} spellCheck={false} autoCapitalize="off" placeholder="level_3" />
          </Field>
          <p className="small ink-2 code-note">
            Proba opens your app with the tester's code at the end of the address: <code>?proba=CODE</code>. When they finish, your server sends that code and this name to Proba, signed with your key. You get the key and the code to paste after saving, and send one test before publishing. This needs an app with a server; without one, use single-use codes or a payment.
          </p>
        </div>
      );
  }
}

/** Codes are read from a file by the browser, so a list exported from the app does not have to be pasted. */
function AnswerList({ p, wordingOnly, codesNeeded, error, onTouch, onChange }: { p: DraftProof; wordingOnly: boolean; codesNeeded: number; error?: string; onTouch: () => void; onChange: (v: string) => void }) {
  const [fileError, setFileError] = useState<string | null>(null);
  const count = p.answers.split(/\r?\n/).filter((x) => x.trim()).length;
  const codes = p.format === "codes";
  return (
    <div className="stack stack-2">
      <Field
        label={codes ? "Your codes, one per line" : "Accepted answers, one per line"}
        hint={
          codes
            ? `Your app shows each tester one of these when they finish. Each works once, and you need ${codesNeeded}. You have ${count}.`
            : "Capital letters and extra spaces do not matter. Testers never see this list."
        }
        error={fileError ?? error}
      >
        <textarea className="textarea mono-input" rows={4} disabled={wordingOnly} value={p.answers} onChange={(e) => onChange(e.target.value)} onBlur={onTouch} spellCheck={false} autoCapitalize="off" />
      </Field>
      {codes && !wordingOnly ? (
        <label className="btn btn-sm self-start file-button">
          <Icon name="upload" size={16} />
          Load from a text or CSV file
          <input
            type="file"
            accept=".txt,.csv,text/plain,text/csv"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (!file) return;
              if (file.size > 1_000_000) return setFileError("That file is over 1 MB. Keep one code per line and nothing else.");
              setFileError(null);
              void file.text().then((t) =>
                // The first column of a CSV, without its quotes.
                onChange(t.split(/\r?\n/).map((l) => l.split(/[,;\t]/)[0]!.trim().replace(/^"|"$/g, "")).filter(Boolean).join("\n")),
              );
            }}
          />
        </label>
      ) : null}
    </div>
  );
}

/** The one thing an app has to do so that its payments check themselves. */
export function PaymentCode({ checked, disabled, custom = false, onChange }: { checked: boolean; disabled: boolean; custom?: boolean; onChange: (v: boolean) => void }) {
  return (
    <div className="stack stack-2">
      <Switch
        checked={checked}
        disabled={disabled}
        onChange={onChange}
        title="Your app writes the tester's code into its invoice"
        hint={
          checked
            ? custom
              ? "Proba can then tell by itself that this tester made the payment."
              : "Proba checks the payment and pays the step at once."
            : `Without the code nothing ties a payment to one tester, so you review each one${custom ? "" : " within 48 h"}.`
        }
      />
      {checked ? (
        <p className="small ink-2 code-note">
          Proba opens your app with the code at the end of the address: <code>?proba=CODE</code>. Put that code in the description of the invoice you create, for example <code>Order 12, K7MPQ4</code>. An invoice without it is not accepted.
        </p>
      ) : null}
    </div>
  );
}

function Switch({ checked, disabled, title, hint, onChange }: { checked: boolean; disabled: boolean; title: string; hint: string; onChange: (v: boolean) => void }) {
  const id = useId();
  return (
    <label className="switch">
      <input type="checkbox" role="switch" disabled={disabled} checked={checked} onChange={(e) => onChange(e.target.checked)} aria-describedby={id} />
      <span className="stack stack-1">
        <span className="strong">{title}</span>
        <span className="small ink-2" id={id}>
          {hint}
        </span>
      </span>
    </label>
  );
}
