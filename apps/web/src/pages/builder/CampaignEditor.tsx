import { DEMO_KINDS, PLAY_DAYS, PLAY_TESTERS, REFERENCE_CKB_USD_RATE, type BuilderCampaignDto, STEP_KINDS, STEP_RULES, TEMPLATES, TEMPLATE_IDS, isPlayRun, optInFromStoreLink, stepTerms, type StepKind, type TemplateId } from "@proba/shared";
import { useEffect, useMemo, useReducer, useRef, useState, type FormEvent } from "react";
import { Link, Navigate, useNavigate, useParams } from "react-router";
import { campaigns as api } from "../../api/endpoints";
import { errorMessage } from "../../api/errors";
import { useResource } from "../../api/useResource";
import { useTitle } from "../../app/guards";
import { STEP_ICON, draftBudget, draftFromCampaign, draftFromTemplate, draftReducer, draftTerms, draftToBody, hasPolicyErrors, isPolicyError, listingChange, maxDays, needsAppNode, validateDraft, type Draft, type DraftStep } from "../../lib/campaignDraft";
import { proofConfigs, toCustomStep, type DraftCustom } from "../../lib/customDraft";
import { ckbForUsd, fmtUsd } from "../../lib/format";
import { afterPress } from "../../lib/press";
import { stepFacts, stepSummary } from "../../lib/step-facts";
import { Field } from "../../ui/Field";
import { Icon } from "../../ui/Icon";
import { PageHead } from "../../ui/PageHead";
import { ErrorState, PageLoading } from "../../ui/States";
import { RULES, UNIT, UNIT_CAP } from "../../lib/network";
import { Banner } from "../../ui/States";
import { AppNodeNote } from "./AppNodeNote";
import { CustomStepEditor, PaymentCode } from "./CustomStepEditor";
import { ListingFields, withTyped } from "./Listing";
import { ChangeBudgetDialog, DeleteCampaign, holdsOf } from "./CampaignActions";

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
  const c = state.data;
  if (c.status === "closing" || c.status === "closed") return <Navigate to={`/build/${id}`} replace />;
  return <Editor key={c.status} initial={draftFromCampaign(c)} campaign={c} />;
}

/**
 * The campaign form. `campaign` is set when editing an existing one:
 * - draft: everything can change;
 * - funding: everything can change, but saving a change first cancels the locked holds (after a confirmation), since
 *   the budget they lock no longer matches; leaving without changes keeps them;
 * - live: only the wording (title, step titles and instructions); prices, steps and places stay as testers joined.
 */
function Editor({ initial, campaign }: { initial: Draft; campaign?: BuilderCampaignDto }) {
  const campaignId = campaign?.id;
  const live = campaign?.status === "live";
  const funded = campaign?.status === "funding";
  const t = TEMPLATES[initial.template];
  useTitle(campaignId ? "Edit campaign" : `New ${t.name}`);
  const [releasing, setReleasing] = useState(false);
  const navigate = useNavigate();
  const [draft, dispatch] = useReducer(draftReducer, initial);
  const [touched, setTouched] = useState<Record<string, boolean>>({});
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  // Known once the app node note has looked the key up; the server checks again either way.
  const [sampleShop, setSampleShop] = useState(false);
  const errors = useMemo(() => validateDraft(draft, { sampleShop }), [draft, sampleShop]);
  const budget = useMemo(() => draftBudget(draft), [draft]);
  const summaryRef = useRef<HTMLDivElement>(null);
  const rate = REFERENCE_CKB_USD_RATE;

  // Policy errors show as you type; the rest after a field is left or on submit.
  const shown = (key: string): string | undefined => {
    const m = errors[key];
    if (!m) return undefined;
    if (isPolicyError(m)) return m;
    return submitted || touched[key] ? m : undefined;
  };
  const touch = (key: string) => () => afterPress(() => setTouched((x) => ({ ...x, [key]: true })));
  const errorCount = Object.keys(errors).length;

  useEffect(() => {
    if (submitted && errorCount > 0) summaryRef.current?.focus();
  }, [submitted, errorCount]);

  const playRun = isPlayRun({ template: draft.template, demo: draft.demoClock });
  const storeLink = optInFromStoreLink(draft.appUrl);

  const typedTag = useRef("");
  const termsChanged = draftTerms(draft) !== draftTerms(initial);
  const changed = termsChanged || listingChange(initial, draft) !== null;

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setSubmitted(true);
    setServerError(null);
    if (errorCount > 0) return;
    const { tags, problem } = withTyped(draft.tags, typedTag.current);
    setServerError(problem);
    if (problem) return;
    // Unchanged: nothing to save, and a funded campaign keeps its holds.
    if (campaignId && !termsChanged && !listingChange(initial, { ...draft, tags })) {
      navigate(live ? `/build/${campaignId}` : `/build/${campaignId}/fund`);
      return;
    }
    if (funded && termsChanged) {
      setReleasing(true);
      return;
    }
    await save();
  }

  async function save() {
    setBusy(true);
    try {
      const { tags } = withTyped(draft.tags, typedTag.current);
      const { listed, tags: _tags, minApproved, ...terms } = draftToBody(draft);
      // Only what this page changed: who can find it may have changed elsewhere since, and does not touch a locked budget.
      const listing = listingChange(initial, { ...draft, tags });
      const patch = { ...(funded && !termsChanged ? {} : terms), ...listing, template: undefined };
      const saved = campaignId ? await api.update(campaignId, patch as never) : await api.create({ ...terms, listed, tags, minApproved });
      navigate(live ? `/build/${saved.id}?saved=1` : `/build/${saved.id}/fund`);
    } catch (err) {
      setServerError(errorMessage(err));
      setBusy(false);
    }
  }

  const missingKinds = STEP_KINDS.filter((k) => (k !== "reproduction" || draft.template === "bug_bash") && !(RULES === "mainnet" && DEMO_KINDS.includes(k)));

  return (
    <div className="page builder">
      <PageHead
        title={campaignId ? "Edit your campaign" : `Set up your ${t.name.toLowerCase().startsWith("play") ? t.name : t.name.toLowerCase()}`}
        eyebrow={live ? "Live" : funded ? "Being funded" : campaignId ? "Draft" : undefined}
        actions={
          live ? (
            <Link to={`/build/${campaignId}`} className="btn btn-ghost">
              <Icon name="arrowLeft" size={16} />
              Back to the campaign
            </Link>
          ) : funded ? (
            <Link to={`/build/${campaignId}/fund`} className="btn btn-ghost">
              <Icon name="arrowLeft" size={16} />
              Back to the budget
            </Link>
          ) : campaignId ? (
            <Link to="/build" className="btn btn-ghost">
              <Icon name="arrowLeft" size={16} />
              All campaigns
            </Link>
          ) : (
            <Link to="/build/new" className="btn btn-ghost">
              <Icon name="arrowLeft" size={16} />
              Change template
            </Link>
          )
        }
      >
        <p>{live ? "Testers already see this campaign. You can reword the title and the steps, and change who can find and join it; prices, steps and places stay as testers joined them." : "Point it at your app, check the steps and prices, then lock the budget on the next screen."}</p>
      </PageHead>

      <form className="split split-wide" onSubmit={onSubmit} noValidate>
        <div className="stack stack-5">
          {live ? (
            <Banner tone="info" icon="lock" title="Prices, steps and places are locked while the campaign is live">
              Testers joined on these terms and your budget is locked for them. To change them, close this campaign from its overview and start a new one.
            </Banner>
          ) : funded && campaign ? (
            <Banner tone="info" icon="lock" title={`Your budget is locked in ${holdsOf(campaign).open === 1 ? "a hold" : `${holdsOf(campaign).open} holds`}`}>
              Change a step, a price or a place and save, and Proba cancels those holds first; {holdsOf(campaign).onChain ? "their channel closed, so the money comes back to your wallet on chain when they run out" : "the money goes straight back to your wallet"}. Then you lock the new budget on the next screen. Who can find and join the campaign can change without that.
            </Banner>
          ) : null}
          {submitted && errorCount > 0 ? (
            <div className="banner banner-danger" tabIndex={-1} ref={summaryRef} role="alert">
              <Icon name="alert" size={18} />
              <div className="banner-body">
                <div className="banner-title">{hasPolicyErrors(errors) ? "A step is not allowed on Proba" : `Fix ${errorCount === 1 ? "one field" : `${errorCount} fields`} to continue`}</div>
                <div>{hasPolicyErrors(errors) ? "No step may reward a rating, a review, a follow or a public install, or ask for a password or key. The fields are marked below." : errorCount === 1 ? "It is marked below." : "The fields are marked below."}</div>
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
              <Field label={playRun ? "Your closed test's web link" : "App address"} hint={playRun ? "In Play Console: Testing, Closed testing, your track, Testers, then \"Copy link\". It appears once Google has published the test." : "Testers open it in a new tab. Use the build you want tested."} error={shown("appUrl")}>
                <input className="input" type="url" inputMode="url" disabled={live} value={draft.appUrl} onChange={(e) => dispatch({ type: "field", field: "appUrl", value: e.target.value })} onBlur={touch("appUrl")} placeholder={playRun ? "https://play.google.com/apps/testing/..." : "https://"} autoComplete="url" />
              </Field>
              {playRun && storeLink ? (
                <button type="button" className="btn btn-sm fit" onClick={() => dispatch({ type: "field", field: "appUrl", value: storeLink })}>
                  <Icon name="link" size={15} />
                  Use this app's test link
                </button>
              ) : null}
              {needsAppNode(draft) ? (
                <Field label="App's Fiber node public key" hint="Testers pay an invoice from this node, and the preimage proves they paid it." error={shown("appNodePubkey")}>
                  <input className="input mono-input" disabled={live} value={draft.appNodePubkey} onChange={(e) => dispatch({ type: "field", field: "appNodePubkey", value: e.target.value })} onBlur={touch("appNodePubkey")} spellCheck={false} autoCapitalize="off" placeholder="02 or 03, then 64 hex characters" />
                </Field>
              ) : null}
              {needsAppNode(draft) ? <AppNodeNote pubkey={draft.appNodePubkey} onSampleShop={setSampleShop} /> : null}
            </div>
          </section>

          <section className="card" aria-labelledby="testers-h">
            <div className="panel-head">
              <h2 id="testers-h" className="panel-label">
                Testers
              </h2>
            </div>
            <div className="panel-body stack stack-4">
              <Field label="How many testers" hint={draft.template === "play_pass" ? `Google asks for at least ${PLAY_TESTERS} who stay in the test for ${PLAY_DAYS} days in a row. 14 leaves room for drop-outs, and a place that comes free goes to a new tester.` : "Each tester can do each step up to the times you set below."} error={shown("testers")}>
                <input className="input input-short" type="number" inputMode="numeric" min={1} max={500} disabled={live} value={draft.testers} onChange={(e) => dispatch({ type: "field", field: "testers", value: e.target.value })} onBlur={touch("testers")} />
              </Field>
              {draft.template === "custom" ? (
                <Field label="How many days it runs" hint={`Up to ${maxDays(draft)} with the review times you set below.`} error={shown("durationDays")}>
                  <input className="input input-short" type="number" inputMode="numeric" min={1} max={maxDays(draft)} disabled={live} value={draft.durationDays} onChange={(e) => dispatch({ type: "field", field: "durationDays", value: e.target.value })} onBlur={touch("durationDays")} />
                </Field>
              ) : null}
              <label className="switch">
                <input type="checkbox" role="switch" disabled={live} checked={draft.demoClock} onChange={(e) => dispatch({ type: "demoClock", value: e.target.checked })} aria-describedby="demo-clock-hint" />
                <span className="stack stack-1">
                  <span className="strong">Demo clock: 1 s = 1 h</span>
                  <span className="small ink-2" id="demo-clock-hint">
                    Review timeouts run 3,600 times faster so a demo fits in minutes. Every screen that shows this campaign says so.{draft.template === "play_pass" ? " A demo has steps of its own and does not count for Google." : ""}
                  </span>
                  {errors.demoClock ? (
                    <span className="field-error" role="alert">
                      {errors.demoClock}
                    </span>
                  ) : null}
                </span>
              </label>
            </div>
          </section>

          <section className="card" aria-labelledby="listing-h">
            <div className="panel-head">
              <h2 id="listing-h" className="panel-label">
                Who can find and join it
              </h2>
            </div>
            <div className="panel-body">
              <ListingFields value={draft} typed={typedTag} onChange={(patch) => dispatch({ type: "listing", patch })} />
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
                wordingOnly={live}
                sampleShop={sampleShop}
                testers={Number(draft.testers) || 1}
                canCustomize={s.kind !== "custom" && s.kind !== "reproduction" && !(s.kind === "bug_report" && draft.steps.some((x) => x.kind === "reproduction"))}
                onCustomize={() => dispatch({ type: "customize", key: s.key })}
                error={(f) => shown(`steps.${s.key}.${f}`)}
                onTouch={(f) => touch(`steps.${s.key}.${f}`)()}
                onChange={(patch) => dispatch({ type: "step", key: s.key, patch })}
                onChangeCustom={(patch) => dispatch({ type: "custom", key: s.key, patch })}
                onRemove={() => dispatch({ type: "removeStep", key: s.key })}
                onMove={(dir) => dispatch({ type: "moveStep", key: s.key, dir })}
              />
            ))}
            {draft.steps.length < 12 && !live ? <AddStep kinds={missingKinds} onAdd={(kind) => dispatch({ type: "addStep", kind })} /> : null}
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
              {live ? (
                <p className="small ink-2">This budget was locked when you published. If it runs low, add a tranche from Budget and tranches.</p>
              ) : (
              <p className="small ink-2">
                  You lock {fmtUsd(budget.payoutsUsd)} ({ckbForUsd(budget.payoutsUsd, rate)} {UNIT}) in your own channel next. Steps that do not pass are never paid, and unused tranches return to you.
                </p>
              )}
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
                {busy ? "Saving" : live ? (changed ? "Save changes" : "Back to the campaign") : funded && !changed ? "Back to the budget" : funded && !termsChanged ? "Save" : "Save and fund"}
                {!busy && !live ? <Icon name="arrowRight" size={18} /> : null}
              </button>
            </div>
          </section>
          {campaign ? <DeleteCampaign c={campaign} className="btn btn-ghost btn-danger btn-block" /> : null}
        </aside>
      </form>
      {campaign && funded ? (
        <ChangeBudgetDialog
          c={campaign}
          open={releasing}
          onClose={() => setReleasing(false)}
          title="Save changes and release the budget?"
          saving
          then={() => {
            setReleasing(false);
            void save();
          }}
        />
      ) : null}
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
  onChangeCustom,
  onRemove,
  onMove,
  onCustomize,
  sampleShop,
  testers,
  canCustomize,
  wordingOnly = false,
}: {
  step: DraftStep;
  index: number;
  count: number;
  rate: number;
  wordingOnly?: boolean;
  sampleShop: boolean;
  testers: number;
  canCustomize: boolean;
  onCustomize: () => void;
  error: (field: string) => string | undefined;
  onTouch: (field: string) => void;
  onChange: (patch: Partial<DraftStep>) => void;
  onChangeCustom: (patch: Partial<DraftCustom>) => void;
  onRemove: () => void;
  onMove: (dir: -1 | 1) => void;
}) {
  const rule = STEP_RULES[step.kind];
  const price = Number(step.priceUsd);
  // Testers see the builder's title, so the card is headed by it too; the type is a small tag beside it.
  const name = step.title.trim() || rule.label;
  const c = step.custom;
  const daily = step.kind === "daily_open" || c?.daily;
  // While a custom step is half written its proofs cannot be described yet.
  const proofs = c ? proofConfigs(c) : null;
  const terms = !c || proofs ? { kind: step.kind, ...stepTerms({ kind: step.kind, custom: c && toCustomStep(c), paymentCode: step.paymentCode }, { sampleShop }) } : null;
  return (
    <article className="card step-card" aria-label={`Step ${index + 1}: ${name}`}>
      <div className="card-head">
        <div className="row row-nowrap step-head-title">
          <span className="step-icon" aria-hidden="true">
            <Icon name={STEP_ICON[step.kind]} size={16} />
          </span>
          <div className="step-head-name">
            <span className="strong truncate">
              {index + 1}. {name}
            </span>
            {rule.label !== name ? <span className="badge badge-neutral step-type">{rule.label}</span> : null}
            {step.kind === "daily_open" ? <span className="mock-tag">Demo mode</span> : null}
          </div>
        </div>
        {wordingOnly ? null : (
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
        )}
      </div>
      <div className="card-body stack stack-4">
        <Field label="Step title" error={error("title")}>
          <input className="input" value={step.title} onChange={(e) => onChange({ title: e.target.value })} onBlur={() => onTouch("title")} maxLength={80} placeholder={c ? "Finish one game" : undefined} />
        </Field>
        <Field label="Instructions for testers" error={error("instructions")}>
          <textarea className="textarea" rows={3} value={step.instructions} onChange={(e) => onChange({ instructions: e.target.value })} onBlur={() => onTouch("instructions")} maxLength={2000} placeholder={c ? "Open the app, play one game to the end and stay on the score screen." : undefined} />
        </Field>
        {c ? (
          <CustomStepEditor
            custom={c}
            sampleShop={sampleShop}
            wordingOnly={wordingOnly}
            codesNeeded={testers * (Number(step.maxPerTester) || 1)}
            error={(f) => error(`custom.${f}`)}
            onTouch={(f) => onTouch(`custom.${f}`)}
            onChange={onChangeCustom}
          />
        ) : step.kind === "make_payment" && !sampleShop ? (
          <PaymentCode checked={step.paymentCode} disabled={wordingOnly} onChange={(paymentCode) => onChange({ paymentCode })} />
        ) : null}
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
            <input className="input" type="number" inputMode="decimal" step="0.01" min={0.01} max={100} disabled={wordingOnly} value={step.priceUsd} onChange={(e) => onChange({ priceUsd: e.target.value })} onBlur={() => onTouch("priceUsd")} />
          </Field>
          <Field label="Times per tester" error={error("maxPerTester")} hint={daily ? "One per day" : "Usually once"}>
            <input className="input" type="number" inputMode="numeric" min={1} max={60} disabled={wordingOnly} value={step.maxPerTester} onChange={(e) => onChange({ maxPerTester: e.target.value })} onBlur={() => onTouch("maxPerTester")} />
          </Field>
        </div>
        <details className="rule-details">
          <summary>How this step is checked</summary>
          {terms ? (
            <div className="stack stack-3">
              <p className="small ink-2">{stepSummary(terms)}</p>
              {c ? (
                <dl className="step-facts">
                  {stepFacts(terms, 1).map((f) => (
                    <div key={f.label}>
                      <dt>{f.label}</dt>
                      <dd>{f.value}</dd>
                    </div>
                  ))}
                </dl>
              ) : null}
            </div>
          ) : (
            <p className="small ink-2">Finish the proofs above to see what testers will read.</p>
          )}
        </details>
        {canCustomize && !wordingOnly ? (
          <button type="button" className="btn btn-ghost btn-sm self-start" onClick={onCustomize}>
            <Icon name="edit" size={16} />
            Change the proof or who checks it
          </button>
        ) : null}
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
