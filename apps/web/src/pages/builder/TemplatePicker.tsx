import { PLAY_DAYS, REFERENCE_CKB_USD_RATE, STEP_RULES, TEMPLATES, TEMPLATE_IDS, templateBudgetUsd, templateStepsFor, type TemplateId } from "@proba/shared";
import { Link } from "react-router";
import { useTitle } from "../../app/guards";
import { STEP_ICON } from "../../lib/campaignDraft";
import { fmtUsd } from "../../lib/format";
import { Icon } from "../../ui/Icon";
import { PageHead } from "../../ui/PageHead";
import { UsdPrice } from "../../ui/Money";
import { RULES, UNIT } from "../../lib/network";

const AUDIENCE: Record<TemplateId, string> = { validation_pack: "Grant milestones, hackathon validation", bug_bash: "Before a release", play_pass: "New Play developer accounts", custom: "Anything else you need tested" };

export function TemplatePicker() {
  useTitle("New campaign");
  return (
    <div className="page builder">
      <PageHead
        title="Pick a template"
        actions={
          <Link to="/build" className="btn btn-ghost">
            <Icon name="arrowLeft" size={16} />
            All campaigns
          </Link>
        }
      >
        <p>You can change every step, price and tester count on the next screen. You only pay for steps that pass.</p>
      </PageHead>
      <div className="template-grid">
        {TEMPLATE_IDS.filter((id) => TEMPLATES[id].steps.length > 0).map((id) => (
          <TemplateCard key={id} id={id} />
        ))}
      </div>
      <FromScratch />
      <p className="list-foot">
        Prices are in dollars, paid as {UNIT} at a rate frozen when the campaign is created (now ${REFERENCE_CKB_USD_RATE} per CKB). The total includes Proba's 20% fee, minimum $5.
      </p>
    </div>
  );
}

/** The template without steps: everything about it is the builder's own. */
function FromScratch() {
  const t = TEMPLATES.custom;
  return (
    <article className="card scratch-card" aria-labelledby="scratch-h">
      <div className="stack stack-2">
        <span className="panel-label">{AUDIENCE.custom}</span>
        <h2 id="scratch-h">Start from scratch</h2>
        <p className="ink-2 small-body">{t.pitch}</p>
      </div>
      <ul className="scratch-points small ink-2">
        <li>
          <Icon name="edit" size={15} /> Your own steps, instructions and prices
        </li>
        <li>
          <Icon name="video" size={15} /> Recordings, answers, codes, links or payments as proof
        </li>
        <li>
          <Icon name="shield" size={15} /> Checked by you, by Proba, or both
        </li>
      </ul>
      <Link to="/build/new/custom" className="btn btn-primary">
        Start from scratch
      </Link>
    </article>
  );
}

function TemplateCard({ id }: { id: TemplateId }) {
  const t = TEMPLATES[id];
  const steps = templateStepsFor(id, RULES);
  const b = templateBudgetUsd(t);
  return (
    <article className="card template-card">
      <div className="template-body">
        <div className="stack stack-2">
          <span className="panel-label">{AUDIENCE[id]}</span>
          <h2>{t.name}</h2>
          <p className="ink-2 small-body">{t.pitch}</p>
        </div>
        <ul className="template-steps" aria-label="Steps and pay per approved step">
          {steps.map((s) => (
            <li key={s.title}>
              <span className="step-icon" aria-hidden="true">
                <Icon name={STEP_ICON[s.kind]} size={16} />
              </span>
              <span className="grow">
                {s.title}
                {t.fiberAppOnly?.includes(s.kind) ? <span className="muted small"> (Fiber apps)</span> : null}
                {s.maxPerTester > 1 ? <span className="muted small"> x{s.maxPerTester}</span> : null}
              </span>
              <span className="num">{fmtUsd(s.priceUsd)}</span>
            </li>
          ))}
          {t.completionBonusUsd ? (
            <li>
              <span className="step-icon" aria-hidden="true">
                <Icon name="sparkle" size={16} />
              </span>
              <span className="grow">Day-14 bonus</span>
              <span className="num">{fmtUsd(t.completionBonusUsd)}</span>
            </li>
          ) : null}
        </ul>
        <div className="template-meta small ink-2">
          <span>
            <Icon name="users" size={15} /> {t.testers} testers
          </span>
          <span>
            <Icon name="calendar" size={15} /> {id === "play_pass" ? `${PLAY_DAYS} days each` : `${t.durationDays} days`}
          </span>
          <span title={steps.map((s) => STEP_RULES[s.kind].label).join(", ")}>
            <Icon name="shield" size={15} /> {steps.some((s) => STEP_RULES[s.kind].reviewer === "automatic") ? "Some steps verify themselves" : "You review each step"}
          </span>
        </div>
        <dl className="template-budget small">
          <div>
            <dt>To testers, at most</dt>
            <dd>
              <UsdPrice usd={b.payoutsUsd} />
            </dd>
          </div>
          <div>
            <dt>Proba fee</dt>
            <dd>{fmtUsd(b.feeUsd)}</dd>
          </div>
        </dl>
      </div>
      <div className="template-foot">
        <div className="money">
          <span className="money-usd template-total">{fmtUsd(b.totalUsd)}</span>
          <span className="money-ckb">Most you pay, {t.testers} testers</span>
        </div>
        <Link to={`/build/new/${id}`} className="btn btn-primary">
          Use template
        </Link>
      </div>
    </article>
  );
}
