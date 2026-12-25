import { CLAIM_WINDOW_S, MAX_OPEN_STEPS, MAX_STARTS, MAX_WRONG_ANSWERS, STEP_RULES, appFinishes, isPlayRun, stepPayoutDescription, withClaimCode, type ClaimDto, type PublicCampaignDto, type ReproductionTargetDto, type StepDto, type SubmissionDto, type SubmittedProof, type TaskBlockedReason, type TaskFeedDetailDto } from "@proba/shared";
import { useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { me as meApi, tester } from "../../api/endpoints";
import { ApiCallError } from "../../api/client";
import { errorCode, errorMessage } from "../../api/errors";
import { useStreamEvents } from "../../api/stream";
import { useResource } from "../../api/useResource";
import { useTitle } from "../../app/guards";
import { STEP_ICON } from "../../lib/campaignDraft";
import { clearClaimDraft, loadClaimDraft, saveClaimDraft, type ProofValue, type ProofValues } from "../../lib/claimDraft";
import { fmtClock, fmtDuration, fmtLatency, fmtRelative, fmtWhen, hoursLabel, occurrenceLabel, secondsBetween, toBig } from "../../lib/format";
import { deviceKind } from "../../lib/recorder";
import { canIssueInvoices } from "../../wallet/phases";
import { ReminderOffer } from "../../ui/Reminders";
import { useWallet } from "../../wallet/WalletProvider";
import { WalletSetup } from "../../wallet/WalletSetup";
import { HashFull } from "../../ui/Copy";
import { Icon, type IconName } from "../../ui/Icon";
import { Money } from "../../ui/Money";
import { MockTag, payoutWaitText } from "../../ui/Status";
import { Banner, EmptyState, ErrorState, PageLoading } from "../../ui/States";
import { CampaignTags } from "../builder/parts";
import { Field } from "../../ui/Field";
import { PageHead } from "../../ui/PageHead";
import { stepFacts, stepLabel, stepSummary, windowWords } from "../../lib/step-facts";
import { ProblemAnswer, ReportProblem, StoppedNote } from "./AppProblem";
import { Capture } from "./Capture";
import { lostText } from "./PlaceNote";
import { handsInLate } from "./late";
import { CodeCard, ProofCards, handIn, missingText } from "./CustomProofs";
import { PaymentEvidence } from "./PaymentEvidence";
import { StopStep, startAgain } from "./StopStep";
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
  const lost = state.data.lost?.find((l) => l.campaignId === campaignId);
  if (!entry && lost) {
    return (
      <div className="page page-narrow tp-page">
        <PageHead title="Step" />
        <div className="card">
          <EmptyState
            icon="users"
            title="Your place went to somebody else"
            action={
              <Link to={lost.final ? "/campaigns" : `/c/${lost.slug}`} className="btn btn-primary">
                {lost.final ? "Find another campaign" : lost.slotsLeft > 0 ? "Join again" : "Look at the campaign"}
              </Link>
            }
          >
            {lost.title}: {lostText(lost)} {lost.final ? null : lost.slotsLeft > 0 ? "There is a place free now." : "When one is free again, you can take it."}
          </EmptyState>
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
  return <Runner key={step.step.id} c={entry.campaign} s={step} all={entry.steps} reload={res.reload} />;
}

/** Why a step cannot be started right now, for every reason that is not about money, tries or the device. */
function stateNote(reason: TaskBlockedReason, c: PublicCampaignDto, s: StepEntry): { tone: "success" | "info"; icon: IconName; title: string; text: string } | null {
  const custom = s.step.kind === "custom";
  switch (reason) {
    case "done":
      return { tone: "success", icon: "checkCircle", title: "You have done this step", text: "See how it went on your submissions page." };
    case "wait_next_day":
      return { tone: "info", icon: "clock", title: "Come back tomorrow", text: `${custom ? "Today's part" : "Today's open"} is done. Your next day starts within 24 hours of this one.` };
    case "ended":
      return { tone: "info", icon: "clock", title: "Your days for this step are over", text: `${custom ? "Each day you handed in is" : "Each day you opened the app was paid. See them"} on your submissions page.` };
    case "paused":
      return { tone: "info", icon: "pause", title: `${c.builderName} paused this campaign`, text: `${c.pause?.note ? `"${c.pause.note}" ` : ""}You can start this step when it goes on.` };
    case "not_live":
      return { tone: "info", icon: "clock", title: "This campaign has ended", text: "No new steps start. What you handed in is still decided and paid." };
    case "blocked":
      return { tone: "info", icon: "users", title: `${c.builderName} takes no new steps from you`, text: "What you handed in is still decided and paid. Other campaigns are open to you." };
    case "too_many_open":
      return { tone: "info", icon: "list", title: `You have ${MAX_OPEN_STEPS} steps running`, text: "Hand one in or stop one, then start this one. Your tasks page shows which are running." };
    case "email":
      return { tone: "info", icon: "users", title: "Give your Google account first", text: `${c.builderName} has to add it to the closed test before you can join. Your tasks page asks for it.` };
    case "not_added":
      return { tone: "info", icon: "clock", title: `${c.builderName} has to add you to the test`, text: "This step opens as soon as your Google account is on the test's list. Your place is yours while you wait." };
    case "earlier":
      return { tone: "info", icon: "list", title: "The first step comes first", text: "It shows that you have joined the test. This one opens as soon as you have handed it in." };
    case "earlier_rejected":
      return { tone: "info", icon: "info", title: "This step stays closed", text: `${c.builderName} did not approve your first step, so the daily one does not open. Other campaigns are open to you.` };
    case "try_later":
      return { tone: "info", icon: "clock", title: s.availableAt ? `You can start this again from ${fmtWhen(s.availableAt)}` : "You can start this again tomorrow", text: `You started it ${MAX_STARTS} times without handing it in, so others get it first.` };
    default:
      return null;
  }
}

const TIME_UP = "Your time for this step ran out, and its pay went back to the campaign. Start it again to get a new reservation.";

function Runner({ c, s, all, reload }: { c: PublicCampaignDto; s: StepEntry; all: StepEntry[]; reload: () => Promise<void> }) {
  const step = s.step;
  const rule = STEP_RULES[step.kind];
  const { controller, state: wallet } = useWallet();
  const [claim, setClaim] = useState<ClaimDto | null>(s.activeClaim);
  /** The claim's time is over and the tester hands their work in all the same. */
  const [late, setLate] = useState(false);
  const [claimError, setClaimError] = useState<string | null>(null);
  const [claiming, setClaiming] = useState(false);
  const [full, setFull] = useState(s.blocked === "campaign_full" || s.blocked === "budget");
  // Uploads, answers and payments so far; built-in steps have one of them, under "step".
  const [values, setValues] = useState<ProofValues>(() => (s.activeClaim ? loadClaimDraft(s.activeClaim) : {}));
  // An upload can finish long after the render that started it, so each proof is added to the latest values.
  const latestValues = useRef(values);
  latestValues.current = values;
  const [proofErrors, setProofErrors] = useState<Record<string, string>>({});
  const { upload = null, payment: proof = null } = values.step ?? {};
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
  /** Proba refused the last try because it did not know this wallet yet. */
  const unknownWallet = useRef(false);
  /** The app's message is all this step needs, so there is nothing to submit here. */
  const appAlone = appFinishes(step.proofs);

  const custom = step.kind === "custom" ? (step.proofs ?? []) : null;
  const needsRecording = Boolean(rule.recording);
  const missing = custom
    ? missingText(custom, values, claim?.confirmation)
    : step.kind === "make_payment"
      ? proof ? null : "Pay the app first."
      : step.kind === "daily_open"
        ? attest ? null : "Run today's check first."
        : upload ? null : "Upload your recording first.";
  // An app reads the tester's code from this address, so its invoice can be tied to this claim.
  const appUrl = step.proofs && claim && !isPlayRun(c) ? withClaimCode(c.appUrl, claim.sessionCode) : c.appUrl;
  const wrongDevice = (step.device ?? "any") !== "any" && step.device !== deviceKind();
  const [noTries, setNoTries] = useState(s.blocked === "no_tries");

  function setValue(id: string, v: ProofValue) {
    if (!claim) return;
    const next = { ...latestValues.current, [id]: v };
    latestValues.current = next;
    setValues(next);
    setProofErrors(({ [id]: _fixed, ...rest }) => rest);
    saveClaimDraft(claim, next);
  }

  function openClaim(next: ClaimDto, isLate = false) {
    const draft = loadClaimDraft(next);
    latestValues.current = draft;
    setValues(draft);
    setClaim(next);
    setLate(isLate);
    setClaimError(null);
    setSubmitError(null);
    setProofErrors({});
  }

  // A pause, its end and the builder's answers change this step while it is open here.
  const refresh = useRef(() => {});
  refresh.current = () => {
    if (!submitted) void reload();
  };
  useStreamEvents(["campaign.updated", "campaign.closed", "campaign.problem"], (e) => {
    if (e.campaignId === c.id) refresh.current();
  });
  useEffect(() => {
    const look = () => document.visibilityState === "visible" && refresh.current();
    document.addEventListener("visibilitychange", look);
    return () => document.removeEventListener("visibilitychange", look);
  }, []);
  const running = s.activeClaim;
  useEffect(() => {
    if (!running || submitted) return;
    // Started again elsewhere: what was uploaded for the last try is gone.
    if (claim?.id !== running.id || claim.startedAt !== running.startedAt) openClaim(running);
    else if (claim.expiresAt !== running.expiresAt || claim.frozenLeftS !== running.frozenLeftS) setClaim({ ...claim, expiresAt: running.expiresAt, frozenLeftS: running.frozenLeftS });
  }, [running]);

  // The reservation can run out while the page is open: say so, and offer to hand in late or start again.
  useEffect(() => {
    if (!claim || submitted || late || claim.frozenLeftS != null) return;
    const left = Date.parse(claim.expiresAt) - Date.now();
    // Already over by this device's clock but not by the server's: the clock is wrong, and the server decides.
    if (left <= 0) {
      const ask = setInterval(() => refresh.current(), 15_000);
      return () => clearInterval(ask);
    }
    const t = setTimeout(expire, left);
    return () => clearTimeout(t);
  }, [claim, submitted, late]);
  useEffect(() => {
    if (!claim || submitted || late || s.late?.claim.id !== claim.id || s.late.claim.startedAt !== claim.startedAt) return;
    setClaim(null);
    setClaimError(TIME_UP);
  }, [s.late]);
  function expire() {
    setClaim(null);
    setLate(false);
    setClaimError(TIME_UP);
    void reload();
  }

  async function stopped() {
    if (claim) clearClaimDraft(claim.id);
    latestValues.current = {};
    setValues({});
    setClaim(null);
    setClaimError(null);
    await reload();
  }

  /** The step was handed in without this page: by the app's message, now or while the tester was away. */
  async function showHandedIn(done: ClaimDto) {
    const { submissions } = await meApi.submissions();
    const sub = submissions.find((x) => x.stepId === step.id && x.occurrenceKey === done.occurrenceKey);
    if (!sub) return;
    clearClaimDraft(done.id);
    setSubmitted(sub);
  }

  /** Shows the step as handed in if it was, for a page that did not hear about it. */
  async function wasHandedIn(claimId: string): Promise<boolean> {
    try {
      const now = await tester.claimById(claimId);
      if (now.status !== "submitted") return false;
      await showHandedIn(now);
      return true;
    } catch {
      return false;
    }
  }

  // The app can confirm while this page is in the background or its live stream is down, so it is also asked for.
  const awaiting = claim && !submitted && step.proofs?.some((p) => p.type === "confirm") && (appAlone || !claim.confirmation) ? claim.id : null;
  const checkApp = useRef(async () => {});
  checkApp.current = async () => {
    if (!awaiting) return;
    const now = await tester.claimById(awaiting).catch(() => null);
    if (!now || now.id !== awaiting) return;
    if (now.status === "submitted") await showHandedIn(now).catch(() => undefined);
    else if (now.confirmation) setClaim((c) => (c?.id === now.id ? { ...c, confirmation: now.confirmation } : c));
  };
  useStreamEvents(["claim.confirmed", "submission.created"], (e) => {
    if (e.campaignId === c.id) void checkApp.current();
  });
  useEffect(() => {
    if (!awaiting) return;
    const look = () => {
      if (document.visibilityState === "visible") void checkApp.current();
    };
    const t = setInterval(look, 10_000);
    document.addEventListener("visibilitychange", look);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", look);
    };
  }, [awaiting]);

  async function startClaim() {
    setClaiming(true);
    setClaimError(null);
    try {
      // Reproductions claim the chosen bug (its submission id is the occurrence key).
      const key = step.kind === "reproduction" ? (targetId ?? undefined) : (s.nextOccurrenceKey ?? undefined);
      const next = await tester.claim(step.id, key, deviceKind());
      // What the app confirmed before this step was started counts at once.
      if (next.status === "submitted") return await showHandedIn(next);
      openClaim(next);
      // Whatever the feed says about this step is from before it was started.
      void reload();
    } catch (err) {
      const code = errorCode(err);
      if (code === "campaign_full" || code === "budget" || code === "budget_exhausted") setFull(true);
      else if (code === "no_tries") setNoTries(true);
      else if (code === "paused" || code === "not_live" || code === "blocked" || code === "too_many_open" || code === "try_later" || code === "place_lost") void reload();
      else if (code === "no_target") setClaimError("No bug is waiting for a reproduction right now. Check back later.");
      else setClaimError(errorMessage(err));
    } finally {
      setClaiming(false);
    }
  }

  async function evidence(claimId: string): Promise<{ sha: string; durationS?: number; proofs?: SubmittedProof[] } | null> {
    if (custom) {
      const h = await handIn(claimId, custom, values, claim?.confirmation);
      return { sha: h.evidenceSha256, proofs: h.proofs };
    }
    if (step.kind === "make_payment") return proof ? { sha: proof.evidenceSha256 } : null;
    if (step.kind === "daily_open") return attest ? { sha: attest.evidenceSha256 } : null;
    return upload ? { sha: upload.sha256, durationS: upload.durationS ?? undefined } : null;
  }

  /** A wallet can sign as soon as it runs, but Proba may not know a brand-new one before it is registered. */
  const walletCanSign = () => canIssueInvoices(wallet.phase) && !(unknownWallet.current && (wallet.phase === "connecting" || wallet.phase === "registering"));

  async function submit() {
    if (!claim || missing) return;
    setSubmitError(null);
    setProofErrors({});
    if (step.kind === "bug_report") {
      const errs = validateBug(bug);
      setBugErrors(errs);
      if (Object.keys(errs).length) return;
    }
    if (step.kind === "reproduction" && repro.reproduced === null) {
      setReproError("Say whether the bug happened for you.");
      return;
    }
    if (!walletCanSign()) {
      // The node signs the payout invoice; wait for it to start, then continue on our own.
      pendingSubmit.current = true;
      setPhase("waiting_wallet");
      return;
    }
    pendingSubmit.current = false;
    setPhase("signing");
    try {
      const ev = await evidence(claim.id);
      if (!ev) return;
      const description = stepPayoutDescription(c.id, claim.id, ev.sha);
      const { invoice } = await controller.issueInvoice(toBig(step.payoutShannons), description);
      setPhase("submitting");
      const form: Record<string, unknown> =
        step.kind === "bug_report"
          ? { ...bug }
          : step.kind === "reproduction"
            ? { reproduced: repro.reproduced === true, notes: repro.notes.trim() }
            : (step.kind === "first_run" || step.kind === "think_aloud" || custom) && note.trim()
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
        proofs: ev.proofs,
      });
      clearClaimDraft(claim.id);
      setSubmitted(sub);
    } catch (err) {
      const code = errorCode(err);
      const firstTime = code === "no_node" && !unknownWallet.current;
      unknownWallet.current = firstTime;
      if (firstTime) {
        // Handed in within seconds of joining: it goes on by itself once the wallet is registered.
        pendingSubmit.current = true;
        setPhase("waiting_wallet");
      } else if (code === "no_tries") {
        clearClaimDraft(claim.id);
        setNoTries(true);
        setClaim(null);
      } else if (code === "claim_expired") {
        expire();
      } else if (code === "claim_not_active" && (await wasHandedIn(claim.id))) {
        // An earlier press got through and only its answer was lost.
      } else {
        const about = err instanceof ApiCallError ? (err.details as { proof?: string; triesLeft?: number } | undefined) : undefined;
        if (about?.proof) setProofErrors({ [about.proof]: errorMessage(err) });
        if (about?.triesLeft !== undefined) setClaim({ ...claim, wrongAnswers: MAX_WRONG_ANSWERS - about.triesLeft });
        setSubmitError(errorMessage(err));
      }
    } finally {
      setPhase((p) => (p === "waiting_wallet" ? p : "idle"));
    }
  }

  useEffect(() => {
    if (phase === "waiting_wallet" && pendingSubmit.current && walletCanSign()) void submit();
  }, [wallet.phase, phase]);

  const index = all.findIndex((x) => x.step.id === step.id);
  const next = all.slice(index + 1).find((x) => !x.blocked) ?? all.find((x) => !x.blocked && x.step.id !== step.id) ?? null;

  if (submitted) return <Submitted c={c} step={step} sub={submitted} next={next} />;

  const canHandInLate = !claim && handsInLate(c, s);
  const until = claim?.frozenLeftS != null ? `Your time stands still: ${fmtDuration(claim.frozenLeftS)} left` : late ? (!s.late ? "This step takes no late work any more" : s.late.until ? `Accepted until ${fmtWhen(s.late.until)}` : "This campaign is ending, so hand it in now") : claim ? `Reserved for you until ${fmtWhen(claim.expiresAt)}` : "";
  const occurrence = s.nextOccurrenceKey && s.nextOccurrenceKey !== "once" ? occurrenceLabel(s.nextOccurrenceKey) : null;
  const facts = stepFacts(step, c.clockSpeed);
  const blockedNote = s.blocked ? stateNote(s.blocked, c, s) : null;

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
        {[stepLabel(step) !== step.title ? stepLabel(step) : null, occurrence].filter(Boolean).map((x) => ` · ${x}`).join("") || " · One time"}
      </PageHead>

      <div className="tp-split">
        <div className="stack stack-5 tp-split-main">
          <WalletSetup compact />

          <section className="card">
            <div className="card-head">
              <h2 className="section-title">What to do</h2>
              {step.proofs && (!claim || appAlone) ? null : (
                <a className="btn btn-sm" href={appUrl} target="_blank" rel="noreferrer">
                  {isPlayRun(c) ? "Open the test" : "Open the app"}
                  <Icon name="external" size={15} />
                </a>
              )}
            </div>
            <div className="card-body stack stack-3">
              <p className="runner-instructions">{step.instructions}</p>
              {step.doneRule ? (
                <div className="done-rule">
                  <span className="section-title">Counts as done when</span>
                  <p>{step.doneRule}</p>
                </div>
              ) : null}
              <details className="rule-details">
                <summary>How this step is checked</summary>
                <p className="small ink-2">{stepSummary(step)}</p>
              </details>
              {claim ? (
                <div className="step-lines">
                  <ReportProblem claimId={claim.id} problem={s.problem} builderName={c.builderName} onReported={reload} />
                  {late ? null : <StopStep claimId={claim.id} again={startAgain(c, step, s.startsLeft)} started={Object.keys(values).length > 0} onStopped={stopped} />}
                </div>
              ) : null}
            </div>
          </section>

          <StoppedNote c={c} />
          {c.pause && claim && !late ? (
            <Banner tone="info" icon="pause" title={`${c.builderName} paused this campaign`}>
              {c.pause.note ? <p>"{c.pause.note}"</p> : null}
              {claim.frozenLeftS != null ? `Your time stands still. You have ${fmtDuration(claim.frozenLeftS)} when it goes on, and` : "You"} can hand in what you have now.
            </Banner>
          ) : null}
          <ProblemAnswer problem={s.problem} builderName={c.builderName} />
          {canHandInLate && s.late ? (
            <section className="card card-pad stack stack-4 late-card">
              <div className="stack stack-1">
                <h2 className="h-card">Did you finish? Hand it in late</h2>
                <p className="small ink-2">
                  Your time ran out {fmtRelative(s.late.claim.expiresAt)}. {s.late.until ? `What you did still counts until ${fmtWhen(s.late.until)}` : "This campaign is ending, but what you did can still count if you hand it in now"}: {c.builderName} looks at it, and it pays the same while the campaign has money for it.
                </p>
              </div>
              <div>
                <button type="button" className="btn btn-primary btn-lg" onClick={() => openClaim(s.late!.claim, true)}>
                  Hand it in late
                </button>
              </div>
            </section>
          ) : null}
          {noTries && !claim ? (
            <Banner tone="warn" icon="alert" title="No tries left for this step">
              The answer did not match {MAX_WRONG_ANSWERS} times, so this step is closed for you. Your other steps are not affected.
            </Banner>
          ) : !claim && c.stopped && s.blocked === "not_live" ? null : !claim && blockedNote ? (
            <Banner tone={blockedNote.tone} icon={blockedNote.icon} title={blockedNote.title}>
              {blockedNote.text}
            </Banner>
          ) : full && !claim ? (
            <Banner tone="warn" icon="users" title="Campaign full">
              Every dollar this campaign has locked is reserved for steps in progress. Check back later; nothing you have earned is affected.
            </Banner>
          ) : !claim && wrongDevice ? (
            <Banner tone="info" icon="monitor" title={step.device === "phone" ? "This step is for phones" : "This step is for computers"}>
              Open Proba on your {step.device === "phone" ? "phone" : "computer"} and start it there.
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
                <h2 className="h-card">{canHandInLate ? "Or start it again" : "Ready when you are"}</h2>
                <p className="small ink-2">Starting reserves this step's pay for you for {windowWords(step.claimWindowS ?? CLAIM_WINDOW_S)} and gives you a one-time code{custom || step.proofs ? " that ties your proof to you" : " to show in your evidence"}.</p>
              </div>
              {claimError && !(canHandInLate && claimError === TIME_UP) ? <Banner tone="danger">{claimError}</Banner> : null}
              <div>
                <button type="button" className={`btn btn-lg${canHandInLate ? "" : " btn-primary"}`} onClick={() => void startClaim()} disabled={claiming}>
                  {claiming ? <span className="spinner" aria-hidden="true" /> : <Icon name="play" size={14} />}
                  {canHandInLate ? "Start again" : "Start this step"}
                </button>
                {canHandInLate ? <p className="xsmall muted" style={{ marginTop: 8 }}>A new try starts from nothing: the files of your last one are deleted.</p> : null}
              </div>
            </section>
          ) : (
            <>
              {custom ? (
                <>
                  <CodeCard code={claim.sessionCode} proofs={custom} />
                  <ProofCards key={`${claim.id} ${claim.startedAt}`} claim={claim} c={c} appUrl={appUrl} proofs={custom} values={values} errors={proofErrors} onChange={setValue} />
                </>
              ) : (
                <section className="card">
                  <div className="card-head">
                    <h2 className="section-title">{step.kind === "make_payment" ? "Pay the app" : step.kind === "daily_open" ? "Today's open" : "Your recording"}</h2>
                    <span className="xsmall muted">{claim.frozenLeftS != null || late ? until : `Reserved until ${fmtClock(claim.expiresAt)}`}</span>
                  </div>
                  <div className="card-body">
                    {needsRecording && rule.recording ? (
                      <Capture
                        claimId={claim.id}
                        sessionCode={claim.sessionCode}
                        rule={{ minS: step.minDurationS ?? rule.recording.minS, maxS: step.maxDurationS ?? rule.recording.maxS }}
                        withMic={step.kind === "think_aloud"}
                        appUrl={appUrl}
                        initial={upload}
                        onUploaded={(u) => setValue("step", { upload: u })}
                        onCleared={() => setValue("step", {})}
                      />
                    ) : step.kind === "make_payment" ? (
                      <PaymentEvidence
                        sample={c.sampleMerchant !== false}
                        code={step.proofs?.some((p) => p.type === "payment" && p.requireCode) ? claim.sessionCode : null}
                        claimId={claim.id}
                        rate={c.ckbUsdRate}
                        proof={proof}
                        onProof={(payment) => setValue("step", { payment })}
                      />
                    ) : (
                      <AttestEvidence claimId={claim.id} appUrl={c.appUrl} occurrence={claim.occurrenceKey} token={attest?.attestation ?? null} onToken={setAttest} />
                    )}
                  </div>
                </section>
              )}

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
              {step.kind === "first_run" || step.kind === "think_aloud" || (custom && !appAlone && step.reviewer !== "automatic") ? (
                <section className="card card-pad">
                  <Field label="Note for the builder" optional hint={custom ? "Anything the reviewer should know. Only the builder sees it." : "Anything the recording does not show. Only the builder sees it."}>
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

              {appAlone ? (
                <section className="card card-pad stack stack-3 submit-card">
                  <div className="row row-between">
                    <h2 className="h-card">Nothing to submit</h2>
                    <Money shannons={step.payoutShannons} rate={c.ckbUsdRate} inline />
                  </div>
                  <p className="small ink-2">
                    {claim.confirmation
                      ? "The app confirmed your step. It is handed in as soon as your wallet is ready."
                      : `${until}. When the app confirms, ${step.reviewer === "automatic" ? "Proba pays you" : `${c.builderName} looks at it`} without another click. Your wallet collects the pay the next time Proba is open.`}
                  </p>
                </section>
              ) : (
                <section className="card card-pad stack stack-4 submit-card">
                  <div className="row row-between">
                    <h2 className="h-card">Submit</h2>
                    <Money shannons={step.payoutShannons} rate={c.ckbUsdRate} inline />
                  </div>
                  {late ? (
                    <p className="small ink-2">
                      {until}. {c.builderName} looks at late work before it pays{step.reviewer === "automatic" ? ", also on a step that checks itself" : ""}.
                    </p>
                  ) : custom ? (
                    <p className="small ink-2">{until}.</p>
                  ) : null}
                  <p className="small ink-2">
                    Your wallet signs a payout invoice for this step. Its description carries your evidence hash, so the payment proves which evidence it paid for.
                  </p>
                  {submitError ? <Banner tone="danger">{submitError}</Banner> : null}
                  {phase === "waiting_wallet" ? (
                    <Banner tone="info" icon="wallet" title="Waiting for your wallet to start">
                      It signs the payout invoice. This submits on its own in a moment.
                    </Banner>
                  ) : null}
                  <button type="button" className="btn btn-primary btn-lg btn-block" onClick={() => void submit()} disabled={missing !== null || phase !== "idle"}>
                    {phase !== "idle" ? <span className="spinner" aria-hidden="true" /> : <Icon name="check" size={18} />}
                    {phase === "signing" ? "Signing your payout invoice" : phase === "submitting" ? "Submitting" : phase === "waiting_wallet" ? "Waiting for your wallet" : "Submit step"}
                  </button>
                  {missing ? <p className="xsmall muted center-text">{missing}</p> : null}
                </section>
              )}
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
          ? (payoutWaitText(sub.payout) ?? "Paying you now.")
          : "Paying you now."
        : `${c.builderName} reviews it. If nobody decides within ${hoursLabel(sub.rules.timeoutS ?? 172_800)}, it is approved and paid automatically.`;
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
        {!paid && !rejected ? <ReminderOffer title="Know when it is decided and paid">Proba tells you when money waits for your wallet, or if something is missing.</ReminderOffer> : null}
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
