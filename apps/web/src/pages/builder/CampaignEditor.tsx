import { REFERENCE_CKB_USD_RATE, STEP_KINDS, STEP_RULES, TEMPLATES, TEMPLATE_IDS, type StepKind, type TemplateId } from "@proba/shared";
import { useEffect, useMemo, useReducer, useRef, useState, type FormEvent } from "react";
import { Link, Navigate, useNavigate, useParams } from "react-router";
import { campaigns as api } from "../../api/endpoints";
import { errorCode, errorMessage } from "../../api/errors";
import { useResource } from "../../api/useResource";
import { useTitle } from "../../app/guards";
import { STEP_ICON, draftBudget, draftFromCampaign, draftFromTemplate, draftReducer, draftToBody, hasPolicyErrors, needsAppNode, validateDraft, type Draft, type DraftStep } from "../../lib/campaignDraft";
import { ckbForUsd, fmtUsd } from "../../lib/format";
import { Field } from "../../ui/Field";
import { Icon } from "../../ui/Icon";
import { PageHead } from "../../ui/PageHead";
import { ErrorState, PageLoading } from "../../ui/States";
import { UNIT, UNIT_CAP } from "../../lib/network";

export function CampaignEditor() {
  const { template, id } = useParams();
  if (id) return <EditExisting id={id} />;
  if (!template || !(TEMPLATE_IDS as readonly string[]).includes(template)) return <Navigate to="/build/new" replace />;
  return <Editor key={template} initial={draftFromTemplate(template as TemplateId)} />;
}

function EditExisting({ id }: { id: string }) {
  const res = useResource(`campaign:${id}`, () => api.get(id));
  const { state } = res;
  if (state.status === "loading") {
    return (
      <div className="page">
        <PageLoading />
      </div>
    );
  }
  if (state.status === "error") {
    return (
      <div className="page page-narrow">
        <ErrorState error={state.error} onRetry={() => void res.reload()} />
      </div>
    );
  }
  if (state.data.status !== "draft") return <Navigate to={state.data.status === "funding" ? `/build/${id}/fund` : `/build/${id}`} replace />;
  return <Editor initial={draftFromCampaign(state.data)} campaignId={id} />;
}

function Editor({ initial, campaignId }: { initial: Draft; campaignId?: string }) {
  const t = TEMPLATES[initial.template];
  useTitle(campaignId ? "Edit campaign" : `New ${t.name}`);
  const navigate = useNavigate();
  const [draft, dispatch] = useReducer(draftReducer, initial);
  const [touched, setTouched] = useState<Record<string, boolean>>({});
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const errors = useMemo(() => validateDraft(draft), [draft]);
  const budget = useMemo(() => draftBudget(draft), [draft]);
  const summaryRef = useRef<HTMLDivElement>(null);
  const rate = REFERENCE_CKB_USD_RATE;

  // Policy errors show as you type; the rest after a field is left or on submit.
  const shown = (key: string): string | undefined => {
    const m = errors[key];
    if (!m) return undefined;
    if (m.startsWith("This step is not allowed on Proba")) return m;
    return submitted || touched[key] ? m : undefined;
  };
  const touch = (key: string) => () => setTouched((x) => ({ ...x, [key]: true }));
  const errorCount = Object.keys(errors).length;

  useEffect(() => {
    if (submitted && errorCount > 0) summaryRef.current?.focus();
  }, [submitted, errorCount]);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setSubmitted(true);
    setServerError(null);
    if (Object.keys(validateDraft(draft)).length) return;
    setBusy(true);
    try {
      const body = draftToBody(draft);
      const saved = campaignId ? await api.update(campaignId, { ...body, template: undefined } as never) : await api.create(body);
      navigate(`/build/${saved.id}/fund`);
    } catch (err) {
      setServerError(errorCode(err) === "policy_breach" ? "One of the steps is not allowed on Proba. Remove anything that rewards a rating, a review or a public install." : errorMessage(err));
      setBusy(false);
    }
  }

  const missingKinds = STEP_KINDS.filter((k) => k !== "reproduction" || draft.template === "bug_bash");

  return (
    <div className="page builder">
      <PageHead
        title={campaignId ? "Edit your campaign" : `Set up your ${t.name.toLowerCase().startsWith("play") ? t.name : t.name.toLowerCase()}`}
        eyebrow={campaignId ? "Draft" : undefined}
        actions={
          campaignId ? undefined : (
            <Link to="/build/new" className="btn btn-ghost">
              <Icon name="arrowLeft" size={16} />
              Change template
            </Link>
          )
        }
      >
        <p>Point it at your app, check the steps and prices, then lock the budget on the next screen.</p>
      </PageHead>

      <form className="split split-wide" onSubmit={onSubmit} noValidate>
        <div className="stack stack-5">
          {submitted && errorCount > 0 ? (
            <div className="banner banner-danger" tabIndex={-1} ref={summaryRef} role="alert">
              <Icon name="alert" size={18} />
              <div className="banner-body">
                <div className="banner-title">{hasPolicyErrors(errors) ? "A step is not allowed on Proba" : `Fix ${errorCount === 1 ? "one field" : `${errorCount} fields`} to continue`}</div>
                <div>{hasPolicyErrors(errors) ? "No step may reward a rating, a review or a public install. The fields are marked below." : "The fields are marked below."}</div>
              </div>
            </div>
          ) : null}

          <section className="card" aria-labelledby="app-h">
            <div className="panel-head">
              <h2 id="app-h" className="panel-label">
                Your app
              </h2>
            </div>
            <div className="panel-body stack stack-4">
              <Field label="Campaign title" hint="Testers see this on the campaign card." error={shown("title")}>
                <input className="input" value={draft.title} onChange={(e) => dispatch({ type: "field", field: "title", value: e.target.value })} onBlur={touch("title")} maxLength={100} placeholder="Harbor Pay: first run and checkout" />
              </Field>
              <Field label="App address" hint="Testers open it in a new tab. Use the build you want tested." error={shown("appUrl")}>
                <input className="input" type="url" inputMode="url" value={draft.appUrl} onChange={(e) => dispatch({ type: "field", field: "appUrl", value: e.target.value })} onBlur={touch("appUrl")} placeholder="https://" autoComplete="url" />
              </Field>
              {needsAppNode(draft) ? (
                <Field label="App's Fiber node public key" hint="The payment step pays an invoice from this node, and the preimage proves the tester paid it." error={shown("appNodePubkey")}>
                  <input className="input mono-input" value={draft.appNodePubkey} onChange={(e) => dispatch({ type: "field", field: "appNodePubkey", value: e.target.value })} onBlur={touch("appNodePubkey")} spellCheck={false} autoCapitalize="off" placeholder="02 or 03, then 64 hex characters" />
                </Field>
              ) : null}
            </div>
          </section>

          <section className="card" aria-labelledby="testers-h">
            <div className="panel-head">
              <h2 id="testers-h" className="panel-label">
                Testers
              </h2>
            </div>
            <div className="panel-body stack stack-4">
              <Field label="How many testers" hint={draft.template === "play_pass" ? "Google Play asks for at least 12 opted in continuously for 14 days. 14 leaves room for drop-outs." : "Each tester can do each step up to the times you set below."} error={shown("testers")}>
                <input className="input input-short" type="number" inputMode="numeric" min={1} max={500} value={draft.testers} onChange={(e) => dispatch({ type: "field", field: "testers", value: e.target.value })} onBlur={touch("testers")} />
              </Field>
              <label className="switch">
                <input type="checkbox" role="switch" checked={draft.demoClock} onChange={(e) => dispatch({ type: "demoClock", value: e.target.checked })} aria-describedby="demo-clock-hint" />
                <span className="stack stack-1">
                  <span className="strong">Demo clock: 1 s = 1 h</span>
                  <span className="small ink-2" id="demo-clock-hint">
                    Review timeouts run 3,600 times faster so a demo fits in minutes. Every screen that shows this campaign says so.
                  </span>
                </span>
              </label>
            </div>
          </section>

          <section className="stack stack-3" aria-labelledby="steps-h">
            <div className="row row-between section-head">
              <h2 id="steps-h" className="panel-label">
                Steps
              </h2>
              <span className="small muted">{draft.steps.length} of 12</span>
            </div>
            {errors.steps && submitted ? <div className="form-error">{errors.steps}</div> : null}
            {draft.steps.map((s, i) => (
              <StepEditor
                key={s.key}
                step={s}
                index={i}
                count={draft.steps.length}
                rate={rate}
                error={(f) => shown(`steps.${s.key}.${f}`)}
                onTouch={(f) => touch(`steps.${s.key}.${f}`)()}
                onChange={(patch) => dispatch({ type: "step", key: s.key, patch })}
                onRemove={() => dispatch({ type: "removeStep", key: s.key })}
                onMove={(dir) => dispatch({ type: "moveStep", key: s.key, dir })}
              />
            ))}
            {draft.steps.length < 12 ? <AddStep kinds={missingKinds} onAdd={(kind) => dispatch({ type: "addStep", kind })} /> : null}
          </section>
        </div>

        <aside className="sticky-side">
          <section className="card" aria-labelledby="budget-h">
            <div className="panel-head">
              <h2 id="budget-h" className="panel-label">
                Budget
              </h2>
            </div>
            <div className="panel-body stack stack-3">
              <dl className="budget-lines">
                <div>
                  <dt>Per tester, all steps</dt>
                  <dd className="num">{fmtUsd(budget.perTesterUsd)}</dd>
                </div>
                <div>
                  <dt>Testers</dt>
                  <dd className="num">x {Number(draft.testers) || 0}</dd>
                </div>
                <div>
                  <dt>To testers, if every step passes</dt>
                  <dd className="num">{fmtUsd(budget.payoutsUsd)}</dd>
                </div>
                <div>
                  <dt>Proba fee (20%, min $5)</dt>
                  <dd className="num">{fmtUsd(budget.feeUsd)}</dd>
                </div>
                <div className="total">
                  <dt>Most you can pay</dt>
                  <dd>
                    <span className="money">
                      <span className="money-usd">{fmtUsd(budget.totalUsd)}</span>
                    </span>
                  </dd>
                </div>
              </dl>
              <p className="small ink-2">
                You lock {fmtUsd(budget.payoutsUsd)} ({ckbForUsd(budget.payoutsUsd, rate)} {UNIT}) in your own channel next. Steps that do not pass are never paid, and unused tranches return to you.
              </p>
              <p className="xsmall muted">
                Frozen rate ${rate} per CKB. {UNIT_CAP}, shown in dollars.
              </p>
            </div>
            <div className="card-foot stack stack-2">
              {serverError ? (
                <div className="form-error" role="alert">
                  {serverError}
                </div>
              ) : null}
              <button type="submit" className="btn btn-primary btn-lg btn-block" disabled={busy}>
                {busy ? <span className="spinner" aria-hidden="true" /> : null}
                {busy ? "Saving" : "Save and fund"}
                {!busy ? <Icon name="arrowRight" size={18} /> : null}
              </button>
            </div>
          </section>
        </aside>
      </form>
    </div>
  );
}

function StepEditor({
  step,
  index,
  count,
  rate,
  error,
  onTouch,
  onChange,
  onRemove,
  onMove,
}: {
  step: DraftStep;
  index: number;
  count: number;
  rate: number;
  error: (field: "title" | "instructions" | "priceUsd" | "maxPerTester") => string | undefined;
  onTouch: (field: string) => void;
  onChange: (patch: Partial<DraftStep>) => void;
  onRemove: () => void;
  onMove: (dir: -1 | 1) => void;
}) {
  const rule = STEP_RULES[step.kind];
  const price = Number(step.priceUsd);
  return (
    <article className="card step-card" aria-label={`Step ${index + 1}: ${rule.label}`}>
      <div className="card-head">
        <div className="row row-nowrap step-head-title">
          <span className="step-icon" aria-hidden="true">
            <Icon name={STEP_ICON[step.kind]} size={16} />
          </span>
          <span className="strong truncate">
            {index + 1}. {rule.label}
          </span>
          {step.kind === "daily_open" ? <span className="mock-tag">Demo mode</span> : null}
        </div>
        <div className="row row-nowrap step-tools">
          <button type="button" className="btn btn-ghost btn-sm icon-btn" onClick={() => onMove(-1)} disabled={index === 0} aria-label={`Move step ${index + 1} up`}>
            <Icon name="arrowLeft" size={16} style={{ transform: "rotate(90deg)" }} />
          </button>
          <button type="button" className="btn btn-ghost btn-sm icon-btn" onClick={() => onMove(1)} disabled={index === count - 1} aria-label={`Move step ${index + 1} down`}>
            <Icon name="arrowLeft" size={16} style={{ transform: "rotate(-90deg)" }} />
          </button>
          <button type="button" className="btn btn-ghost btn-sm icon-btn" onClick={onRemove} disabled={count <= 1} aria-label={`Remove step ${index + 1}`}>
            <Icon name="trash" size={16} />
          </button>
        </div>
      </div>
      <div className="card-body stack stack-4">
        <Field label="Step title" error={error("title")}>
          <input className="input" value={step.title} onChange={(e) => onChange({ title: e.target.value })} onBlur={() => onTouch("title")} maxLength={80} />
        </Field>
        <Field label="Instructions for testers" error={error("instructions")}>
          <textarea className="textarea" rows={3} value={step.instructions} onChange={(e) => onChange({ instructions: e.target.value })} onBlur={() => onTouch("instructions")} maxLength={2000} />
        </Field>
        <div className="step-price-row">
          <Field
            label="Pay per approved step"
            prefix="$"
            error={error("priceUsd")}
            hint={
              Number.isFinite(price) && price > 0 ? (
                <>
                  = {ckbForUsd(price, rate)} {UNIT}
                </>
              ) : (
                "In dollars"
              )
            }
          >
            <input className="input" type="number" inputMode="decimal" step="0.01" min={0.01} max={100} value={step.priceUsd} onChange={(e) => onChange({ priceUsd: e.target.value })} onBlur={() => onTouch("priceUsd")} />
          </Field>
          <Field label="Times per tester" error={error("maxPerTester")} hint={step.kind === "daily_open" ? "One per day" : "Usually once"}>
            <input className="input" type="number" inputMode="numeric" min={1} max={60} value={step.maxPerTester} onChange={(e) => onChange({ maxPerTester: e.target.value })} onBlur={() => onTouch("maxPerTester")} />
          </Field>
        </div>
        <details className="rule-details">
          <summary>How this step is checked</summary>
          <p className="small ink-2">{rule.summary}</p>
        </details>
      </div>
    </article>
  );
}

function AddStep({ kinds, onAdd }: { kinds: readonly StepKind[]; onAdd: (k: StepKind) => void }) {
  const [kind, setKind] = useState<StepKind | "">("");
  return (
    <div className="add-step">
      <label className="visually-hidden" htmlFor="add-step-kind">
        Step type to add
      </label>
      <select id="add-step-kind" className="select" value={kind} onChange={(e) => setKind(e.target.value as StepKind)}>
        <option value="">Add a step...</option>
        {kinds.map((k) => (
          <option key={k} value={k}>
            {STEP_RULES[k].label}
            {k === "daily_open" ? " (demo mode)" : ""}
          </option>
        ))}
      </select>
      <button
        type="button"
        className="btn"
        disabled={!kind}
        onClick={() => {
          if (kind) onAdd(kind);
          setKind("");
        }}
      >
        <Icon name="plus" size={16} />
        Add step
      </button>
    </div>
  );
}
