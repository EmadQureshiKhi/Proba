import { STEP_RULES, stepPayoutDescription, type ClaimDto, type PublicCampaignDto, type ReproductionTargetDto, type StepDto, type SubmissionDto, type TaskFeedDetailDto } from "@proba/shared";
import { useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { me as meApi, tester } from "../../api/endpoints";
import { errorCode, errorMessage } from "../../api/errors";
import { useStreamEvents } from "../../api/stream";
import { useResource } from "../../api/useResource";
import { useTitle } from "../../app/guards";
import { STEP_ICON } from "../../lib/campaignDraft";
import { fmtDateTime, fmtLatency, hoursLabel, occurrenceLabel, secondsBetween, toBig } from "../../lib/format";
import type { Uploaded } from "../../lib/recorderMachine";
import { canIssueInvoices } from "../../wallet/phases";
import { useWallet } from "../../wallet/WalletProvider";
import { WalletSetup } from "../../wallet/WalletSetup";
import { HashFull } from "../../ui/Copy";
import { Icon } from "../../ui/Icon";
import { Money } from "../../ui/Money";
import { MockTag, payoutWaitText } from "../../ui/Status";
import { Banner, EmptyState, ErrorState, PageLoading } from "../../ui/States";
import { CampaignTags } from "../builder/parts";
import { Field } from "../../ui/Field";
import { PageHead } from "../../ui/PageHead";
import { stepFacts } from "../../lib/step-facts";
import { Capture } from "./Capture";
import { PaymentEvidence, type PaymentProof } from "./PaymentEvidence";
import { AttestEvidence, BugForm, ReproForm, emptyBug, validateBug, type BugFields } from "./stepParts";

type Entry = TaskFeedDetailDto["campaigns"][number];
type StepEntry = Entry["steps"][number];

export function StepRunner() {
  const { campaignId = "", stepId = "" } = useParams();
  const res = useResource(`tasks`, () => meApi.tasks());
  const { state } = res;
  const entry = state.data?.campaigns.find((c) => c.campaign.id === campaignId);
  const step = entry?.steps.find((s) => s.step.id === stepId);
  useTitle(step?.step.title ?? "Step");
  if (state.status === "loading") {
    return (
      <div className="page tp-page">
        <PageHead title="Step" />
        <PageLoading />
      </div>
    );
  }
  if (state.status === "error") {
    return (
      <div className="page page-narrow tp-page">
        <PageHead title="Step" />
        <div className="card">
          <ErrorState error={state.error} onRetry={() => void res.reload()} />
        </div>
      </div>
    );
  }
  if (!entry || !step) {
    return (
      <div className="page page-narrow tp-page">
        <PageHead title="Step" />
        <div className="card">
          <EmptyState
            icon="search"
            title="This step is not in your tasks"
            action={
              <Link to="/tasks" className="btn">
                Back to tasks
              </Link>
            }
          >
            Join the campaign from its link first, or it may have closed.
          </EmptyState>
        </div>
      </div>
    );
  }
  return <Runner key={step.step.id} c={entry.campaign} s={step} all={entry.steps} />;
}

function Runner({ c, s, all }: { c: PublicCampaignDto; s: StepEntry; all: StepEntry[] }) {
  const step = s.step;
  const rule = STEP_RULES[step.kind];
  const { controller, state: wallet } = useWallet();
  const [claim, setClaim] = useState<ClaimDto | null>(s.activeClaim);
  const [claimError, setClaimError] = useState<string | null>(null);
  const [claiming, setClaiming] = useState(false);
  const [full, setFull] = useState(s.blocked === "campaign_full" || s.blocked === "budget");
  const [upload, setUpload] = useState<Uploaded | null>(null);
  const [proof, setProof] = useState<PaymentProof | null>(null);
  const [attest, setAttest] = useState<{ attestation: string; evidenceSha256: string } | null>(null);
  const [bug, setBug] = useState<BugFields>(emptyBug);
  const [bugErrors, setBugErrors] = useState<Partial<Record<keyof BugFields, string>>>({});
  const [repro, setRepro] = useState<{ reproduced: boolean | null; notes: string }>({ reproduced: null, notes: "" });
  const [note, setNote] = useState("");
  const targets: ReproductionTargetDto[] = s.targets ?? [];
  const [targetId, setTargetId] = useState<string | null>(targets[0]?.submissionId ?? null);
  const [reproError, setReproError] = useState<string | undefined>();
  const [phase, setPhase] = useState<"idle" | "waiting_wallet" | "signing" | "submitting">("idle");
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState<SubmissionDto | null>(null);
  const pendingSubmit = useRef(false);

  const needsRecording = Boolean(rule.recording);
  const hasEvidence = step.kind === "make_payment" ? proof !== null : step.kind === "daily_open" ? attest !== null : upload !== null;

  async function startClaim() {
    setClaiming(true);
    setClaimError(null);
    try {
      // Reproductions claim the chosen bug (its submission id is the occurrence key).
      const key = step.kind === "reproduction" ? (targetId ?? undefined) : (s.nextOccurrenceKey ?? undefined);
      setClaim(await tester.claim(step.id, key));
    } catch (err) {
      const code = errorCode(err);
      if (code === "campaign_full" || code === "budget") setFull(true);
      else if (code === "no_target") setClaimError("No bug is waiting for a reproduction right now. Check back later.");
      else setClaimError(errorMessage(err));
    } finally {
      setClaiming(false);
    }
  }

  function evidence(): { sha: string; durationS?: number } | null {
    if (step.kind === "make_payment") return proof ? { sha: proof.evidenceSha256 } : null;
    if (step.kind === "daily_open") return attest ? { sha: attest.evidenceSha256 } : null;
    return upload ? { sha: upload.sha256, durationS: upload.durationS ?? undefined } : null;
  }

  async function submit() {
    if (!claim) return;
    setSubmitError(null);
    if (step.kind === "bug_report") {
      const errs = validateBug(bug);
      setBugErrors(errs);
      if (Object.keys(errs).length) return;
    }
    if (step.kind === "reproduction" && repro.reproduced === null) {
      setReproError("Say whether the bug happened for you.");
      return;
    }
    const ev = evidence();
    if (!ev) return;
    if (!canIssueInvoices(wallet.phase)) {
      // The node signs the payout invoice; wait for it to start, then continue on our own.
      pendingSubmit.current = true;
      setPhase("waiting_wallet");
      return;
    }
    pendingSubmit.current = false;
    setPhase("signing");
    try {
      const description = stepPayoutDescription(c.id, claim.id, ev.sha);
      const { invoice } = await controller.issueInvoice(toBig(step.payoutShannons), description);
      setPhase("submitting");
      const form: Record<string, unknown> =
        step.kind === "bug_report"
          ? { ...bug }
          : step.kind === "reproduction"
            ? { reproduced: repro.reproduced === true, notes: repro.notes.trim() }
            : (step.kind === "first_run" || step.kind === "think_aloud") && note.trim()
              ? { note: note.trim() }
              : {};
      const sub = await tester.submit(claim.id, {
        uploadId: upload?.uploadId,
        evidenceSha256: ev.sha,
        durationS: ev.durationS,
        form,
        payoutInvoice: invoice,
        paymentProof: proof ? { invoice: proof.invoice, preimage: proof.preimage } : undefined,
        attestation: attest?.attestation,
      });
      setSubmitted(sub);
    } catch (err) {
      setSubmitError(errorMessage(err));
    } finally {
      setPhase((p) => (p === "waiting_wallet" ? p : "idle"));
    }
  }

  useEffect(() => {
    if (phase === "waiting_wallet" && pendingSubmit.current && canIssueInvoices(wallet.phase)) void submit();
  }, [wallet.phase, phase]);

  const index = all.findIndex((x) => x.step.id === step.id);
  const next = all.slice(index + 1).find((x) => !x.blocked) ?? all.find((x) => !x.blocked && x.step.id !== step.id) ?? null;

  if (submitted) return <Submitted c={c} step={step} sub={submitted} next={next} />;

  const occurrence = s.nextOccurrenceKey && s.nextOccurrenceKey !== "once" ? occurrenceLabel(s.nextOccurrenceKey) : null;
  const facts = stepFacts(step, c.clockSpeed);

  return (
    <div className="page tp-page runner">
      <Link to="/tasks" className="tp-back">
        <Icon name="arrowLeft" size={15} />
        Tasks
      </Link>
      <PageHead
        title={
          <span className="runner-title">
            <span className="task-icon lg" aria-hidden="true">
              <Icon name={STEP_ICON[step.kind]} size={22} />
            </span>
            <span>{step.title}</span>
          </span>
        }
        actions={
          <div className="runner-pay">
            <span className="section-title">Pays when approved</span>
            <Money shannons={step.payoutShannons} rate={c.ckbUsdRate} size="lg" />
          </div>
        }
      >
        {c.title}
        {[rule.label !== step.title ? rule.label : null, occurrence].filter(Boolean).map((x) => ` · ${x}`).join("") || " · One time"}
      </PageHead>

      <div className="tp-split">
        <div className="stack stack-5 tp-split-main">
          <WalletSetup compact />

          <section className="card">
            <div className="card-head">
              <h2 className="section-title">What to do</h2>
              <a className="btn btn-sm" href={c.appUrl} target="_blank" rel="noreferrer">
                Open the app
                <Icon name="external" size={15} />
              </a>
            </div>
            <div className="card-body stack stack-3">
              <p className="runner-instructions">{step.instructions}</p>
              <details className="rule-details">
                <summary>How this step is checked</summary>
                <p className="small ink-2">{rule.summary}</p>
              </details>
            </div>
          </section>

          {!claim && (s.blocked === "done" || s.blocked === "wait_next_day" || s.blocked === "ended" || s.blocked === "not_live") ? (
            <Banner
              tone={s.blocked === "done" ? "success" : "info"}
              icon={s.blocked === "done" ? "checkCircle" : "clock"}
              title={s.blocked === "done" ? "You have done this step" : s.blocked === "wait_next_day" ? "Come back tomorrow" : s.blocked === "ended" ? "Your days for this step are over" : "This campaign is paused"}
            >
              {s.blocked === "done"
                ? "See how it went on your submissions page."
                : s.blocked === "wait_next_day"
                  ? "Today's open is done. Your next day starts within 24 hours of this one."
                  : s.blocked === "ended"
                    ? "Each day you opened the app was paid. See them on your submissions page."
                    : "The builder is not taking new steps right now."}
            </Banner>
          ) : full && !claim ? (
            <Banner tone="warn" icon="users" title="Campaign full">
              Every dollar this campaign has locked is reserved for steps in progress. Check back later; nothing you have earned is affected.
            </Banner>
          ) : !claim ? (
            <section className="card card-pad stack stack-4 start-card">
              {step.kind === "reproduction" && targets.length > 1 ? (
                <fieldset className="fieldset">
                  <legend className="field-label">Pick a bug to reproduce</legend>
                  <div className="stack stack-2">
                    {targets.map((t) => (
                      <label key={t.submissionId} className="choice">
                        <input type="radio" name="target" checked={targetId === t.submissionId} onChange={() => setTargetId(t.submissionId)} />
                        <span>
                          <span className="choice-title">{t.title}</span>
                          <span className="choice-desc">{t.decidesAppeal ? "Your result decides an appeal on this bug." : t.device}</span>
                        </span>
                      </label>
                    ))}
                  </div>
                </fieldset>
              ) : null}
              <div className="stack stack-1">
                <h2 className="h-card">Ready when you are</h2>
                <p className="small ink-2">Starting reserves this step's pay for you for 2 hours and gives you a session code to show in your evidence.</p>
              </div>
              {claimError ? <Banner tone="danger">{claimError}</Banner> : null}
              <div>
                <button type="button" className="btn btn-primary btn-lg" onClick={() => void startClaim()} disabled={claiming}>
                  {claiming ? <span className="spinner" aria-hidden="true" /> : <Icon name="play" size={14} />}
                  Start this step
                </button>
              </div>
            </section>
          ) : (
            <>
              <section className="card">
                <div className="card-head">
                  <h2 className="section-title">{step.kind === "make_payment" ? "Pay the app" : step.kind === "daily_open" ? "Today's open" : "Your recording"}</h2>
                  <span className="xsmall muted">Reserved until {fmtDateTime(claim.expiresAt).split(", ")[1] ?? fmtDateTime(claim.expiresAt)}</span>
                </div>
                <div className="card-body">
                  {needsRecording && rule.recording ? (
                    <Capture
                      claimId={claim.id}
                      sessionCode={claim.sessionCode}
                      rule={{ minS: step.minDurationS ?? rule.recording.minS, maxS: step.maxDurationS ?? rule.recording.maxS }}
                      withMic={step.kind === "think_aloud"}
                      appUrl={c.appUrl}
                      onUploaded={setUpload}
                      onCleared={() => setUpload(null)}
                    />
                  ) : step.kind === "make_payment" ? (
                    <PaymentEvidence sample={c.sampleMerchant !== false} claimId={claim.id} rate={c.ckbUsdRate} proof={proof} onProof={setProof} />
                  ) : (
                    <AttestEvidence claimId={claim.id} appUrl={c.appUrl} occurrence={claim.occurrenceKey} token={attest?.attestation ?? null} onToken={setAttest} />
                  )}
                </div>
              </section>

              {step.kind === "bug_report" ? (
                <section className="card">
                  <div className="card-head">
                    <h2 className="section-title">The bug</h2>
                    <span className="xsmall muted">Private to the builder</span>
                  </div>
                  <div className="card-body">
                    <BugForm value={bug} onChange={setBug} errors={bugErrors} />
                  </div>
                </section>
              ) : null}
              {step.kind === "reproduction" ? <TargetCard target={targets.find((t) => t.submissionId === claim.occurrenceKey) ?? null} /> : null}
              {step.kind === "first_run" || step.kind === "think_aloud" ? (
                <section className="card card-pad">
                  <Field label="Note for the builder" optional hint="Anything the recording does not show. Only the builder sees it.">
                    <textarea className="textarea" rows={2} value={note} maxLength={1000} onChange={(e) => setNote(e.target.value)} />
                  </Field>
                </section>
              ) : null}
              {step.kind === "reproduction" ? (
                <section className="card">
                  <div className="card-head">
                    <h2 className="section-title">Result</h2>
                  </div>
                  <div className="card-body">
                    <ReproForm
                      reproduced={repro.reproduced}
                      notes={repro.notes}
                      error={reproError}
                      onChange={(v) => {
                        setRepro(v);
                        setReproError(undefined);
                      }}
                    />
                  </div>
                </section>
              ) : null}

              <section className="card card-pad stack stack-4 submit-card">
                <div className="row row-between">
                  <h2 className="h-card">Submit</h2>
                  <Money shannons={step.payoutShannons} rate={c.ckbUsdRate} inline />
                </div>
                <p className="small ink-2">
                  Your wallet signs a payout invoice for this step. Its description carries your evidence hash, so the payment proves which evidence it paid for.
                </p>
                {submitError ? <Banner tone="danger">{submitError}</Banner> : null}
                {phase === "waiting_wallet" ? (
                  <Banner tone="info" icon="wallet" title="Waiting for your wallet to start">
                    It signs the payout invoice. This submits on its own in a moment.
                  </Banner>
                ) : null}
                <button type="button" className="btn btn-primary btn-lg btn-block" onClick={() => void submit()} disabled={!hasEvidence || phase !== "idle"}>
                  {phase !== "idle" ? <span className="spinner" aria-hidden="true" /> : <Icon name="check" size={18} />}
                  {phase === "signing" ? "Signing your payout invoice" : phase === "submitting" ? "Submitting" : phase === "waiting_wallet" ? "Waiting for your wallet" : "Submit step"}
                </button>
                {!hasEvidence ? <p className="xsmall muted center-text">{step.kind === "make_payment" ? "Pay the app first." : step.kind === "daily_open" ? "Run today's check first." : "Upload your recording first."}</p> : null}
              </section>
            </>
          )}
        </div>

        <aside className="stack stack-4 tp-split-side" aria-label="About this step">
          <section className="card card-pad stack stack-3">
            <span className="section-title">The rules</span>
            <dl className="tp-facts">
              {facts.map((f) => (
                <div key={f.label}>
                  <dt>{f.label}</dt>
                  <dd>{f.value}</dd>
                </div>
              ))}
            </dl>
          </section>
          <div className="row tag-row">
            <CampaignTags c={c} />
          </div>
        </aside>
      </div>
    </div>
  );
}

/** The bug being reproduced. Text only: the reporter's recording stays private. */
function TargetCard({ target }: { target: ReproductionTargetDto | null }) {
  if (!target) return null;
  return (
    <section className="card">
      <div className="card-head">
        <h2 className="section-title">The bug to reproduce</h2>
        {target.decidesAppeal ? <span className="badge badge-review">Decides an appeal</span> : null}
      </div>
      <div className="card-body">
        <dl className="dl bug-dl">
          <dt>Title</dt>
          <dd>{target.title}</dd>
          <dt>Steps</dt>
          <dd className="pre-wrap">{target.steps}</dd>
          <dt>Expected</dt>
          <dd className="pre-wrap">{target.expected}</dd>
          <dt>Actual</dt>
          <dd className="pre-wrap">{target.actual}</dd>
          <dt>Device</dt>
          <dd>{target.device}</dd>
        </dl>
      </div>
    </section>
  );
}

function Submitted({ c, step, sub: initial, next }: { c: PublicCampaignDto; step: StepDto; sub: SubmissionDto; next: StepEntry | null }) {
  const [sub, setSub] = useState(initial);
  const navigate = useNavigate();
  const rule = STEP_RULES[step.kind];
  const refresh = async () => {
    const list = await meApi.submissions().catch(() => null);
    const found = list?.submissions.find((x) => x.id === sub.id);
    if (found) setSub(found);
  };
  useStreamEvents(["submission.decided", "payout.paid", "payout.updated", "payout.waiting"], (e) => {
    if (e.submissionId === sub.id || e.campaignId === c.id) void refresh();
  });
  const paid = sub.payout?.status === "paid";
  const rejected = sub.status === "rejected";
  const latency = sub.payout ? secondsBetween(sub.payout.approvedAt, sub.payout.paidAt) : null;
  const title = rejected ? "Not accepted" : paid ? "Paid" : sub.status === "approved" ? "Verified" : "Submitted for review";
  const lede = rejected
    ? sub.reasonCode === "duplicate_evidence"
      ? "This evidence was already submitted before, so it was rejected automatically: duplicate evidence. Nothing was paid."
      : "This step was rejected. The reason is on your submissions page."
    : paid
      ? latency !== null
        ? `Landed in your wallet ${fmtLatency(latency)} after approval.`
        : "Landed in your wallet."
      : sub.status === "approved"
        ? sub.payout
          ? (payoutWaitText(sub.payout.status) ?? "Paying you now.")
          : "Paying you now."
        : `${c.builderName} reviews it. If they do not decide within ${hoursLabel(rule.autoApproveAfterS ?? 172800)}, it is approved and paid automatically.`;
  return (
    <div className="page page-narrow tp-page result-page">
      <Link to="/tasks" className="tp-back">
        <Icon name="arrowLeft" size={15} />
        Tasks
      </Link>
      <PageHead title={title}>{lede}</PageHead>
      <div className="stack stack-5">
        <section className={`card result-card${paid ? " is-paid" : rejected ? " is-rejected" : ""}`} aria-label="Your step">
          <div className="result-top">
            <div className="stack stack-1" style={{ minWidth: 0 }}>
              <span className="section-title">{paid ? "Payout" : "Your step"}</span>
              <span className="result-step">{step.title}</span>
              <span className="xsmall muted truncate">{c.title}</span>
            </div>
            <span className={`result-icon${rejected ? " bad" : paid ? " paid" : ""}`} aria-hidden="true">
              <Icon name={rejected ? "x" : paid ? "coins" : "check"} size={22} />
            </span>
          </div>
          {paid ? (
            <div className="result-figure">
              <Money shannons={sub.payout!.amountShannons} rate={c.ckbUsdRate} size="xl" className="tp-figure" />
            </div>
          ) : null}
          <div className="result-status">
            {rejected ? (
              <span className="tp-state bad">
                <span className="tp-dot" aria-hidden="true" />
                Rejected
              </span>
            ) : paid ? (
              <span className="tp-state paid">
                <span className="tp-dot" aria-hidden="true" />
                Paid to your wallet
              </span>
            ) : sub.status === "approved" ? (
              <span className="tp-state review">
                <span className="spinner" aria-hidden="true" />
                Waiting for the payment to land
              </span>
            ) : (
              <span className="tp-state review">
                <span className="tp-dot" aria-hidden="true" />
                In review
              </span>
            )}
            {!paid && !rejected && sub.status !== "approved" && c.demo ? <MockTag kind="demoClock" clockSpeed={c.clockSpeed} /> : null}
          </div>
          <dl className="tp-proof">
            {paid && sub.payout ? (
              <>
                <div>
                  <dt>Payment hash</dt>
                  <dd>
                    <HashFull value={sub.payout.paymentHash} label="payment hash" />
                  </dd>
                </div>
                <div>
                  <dt>Preimage</dt>
                  <dd>
                    <HashFull value={sub.payout.preimage} label="preimage" />
                  </dd>
                </div>
              </>
            ) : null}
            <div>
              <dt>Evidence hash</dt>
              <dd>
                <HashFull value={sub.evidenceSha256} label="evidence hash" />
              </dd>
            </div>
          </dl>
        </section>
        <div className="stack stack-3">
          {next ? (
            <button type="button" className="btn btn-primary btn-lg btn-block" onClick={() => navigate(`/tasks/${c.id}/${next.step.id}`)}>
              Next: {next.step.title}
              <Icon name="arrowRight" size={18} />
            </button>
          ) : null}
          <div className="row row-3 result-links">
            <Link to="/tasks" className="btn btn-ghost">
              Back to tasks
            </Link>
            <Link to={paid ? "/earnings" : "/submissions"} className="btn">
              {paid ? "See the receipt" : "Your submissions"}
            </Link>
          </div>
        </div>
      </div>
    </div>
  );
}
