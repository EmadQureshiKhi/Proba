/** What testers found, on one page: bugs, answers, notes, and the moments the builder marked in recordings. */
import { FINDING_KINDS, type BuilderCampaignDto, type FindingDto, type FindingKind, type FindingsDto } from "@proba/shared";
import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { campaigns as api } from "../../api/endpoints";
import { useStreamEvents } from "../../api/stream";
import { useResource } from "../../api/useResource";
import { useTitle } from "../../app/guards";
import { KIND_LABEL, findingPath, findingsMarkdown, groupAnswers, issueBody, issueTitle, issueUrl, parseRepo, type Where } from "../../lib/findings";
import { fmtRelative, fmtTimer, plural } from "../../lib/format";
import { writeClipboard } from "../../ui/Copy";
import { Dialog } from "../../ui/Dialog";
import { Field } from "../../ui/Field";
import { Icon } from "../../ui/Icon";
import { Menu } from "../../ui/Menu";
import { PageHead } from "../../ui/PageHead";
import { EmptyState, ErrorState, PageLoading } from "../../ui/States";
import { Badge, SubmissionStatus } from "../../ui/Status";
import { useToast } from "../../ui/Toast";
import { CampaignMeta } from "./parts";

export function Findings() {
  const { id = "" } = useParams();
  const camp = useResource(`campaign:${id}`, () => api.get(id));
  const res = useResource(`findings:${id}`, () => api.findings(id));
  useStreamEvents(["submission.created", "submission.decided"], (e) => {
    if (e.campaignId === id) void res.reload();
  });
  useTitle(camp.state.data ? `Findings: ${camp.state.data.title}` : "Findings");
  if (camp.state.status === "error" || res.state.status === "error") {
    return (
      <div className="page page-narrow">
        <ErrorState
          error={(camp.state.error ?? res.state.error)!}
          onRetry={() => {
            void camp.reload();
            void res.reload();
          }}
        />
      </div>
    );
  }
  if (!camp.state.data || !res.state.data) {
    return (
      <div className="page builder">
        <PageLoading />
      </div>
    );
  }
  return <FindingsView c={camp.state.data} data={res.state.data} />;
}

const KINDS: ReadonlySet<string> = new Set(FINDING_KINDS);
const UNDECIDED = new Set<FindingDto["status"]>(["pending_review", "appealed"]);

function FindingsView({ c, data }: { c: BuilderCampaignDto; data: FindingsDto }) {
  const [params, setParams] = useSearchParams();
  const toast = useToast();
  const kind = KINDS.has(params.get("kind") ?? "") ? (params.get("kind") as FindingKind) : null;
  const step = params.get("step");
  const waiting = params.get("status") === "waiting";
  const [text, setText] = useState(params.get("q") ?? "");
  const set = (k: string, v: string | null) => {
    const next = new URLSearchParams(params);
    if (v) next.set(k, v);
    else next.delete(k);
    setParams(next, { replace: true, preventScrollReset: true });
  };
  const where: Where = { campaignId: c.id, campaignTitle: c.title, origin: window.location.origin };

  /** Everything but the kind, so each kind can say how many it has. */
  const matching = useMemo(() => {
    const words = text.toLowerCase().split(/\s+/).filter(Boolean);
    return data.findings.filter((f) => {
      if (step && f.stepId !== step) return false;
      if (waiting && !UNDECIDED.has(f.status)) return false;
      if (!words.length) return true;
      const all = [f.title, f.text, f.stepTitle, f.tester, f.testerName, ...(f.bug ? [f.bug.steps, f.bug.expected, f.bug.device, f.bug.severity] : [])].join(" ").toLowerCase();
      return words.every((w) => all.includes(w));
    });
  }, [data.findings, text, step, waiting]);
  const shown = kind ? matching.filter((f) => f.kind === kind) : matching;
  const count = (k: FindingKind) => matching.filter((f) => f.kind === k).length;
  const github = useGithub(c.id, where);

  function download() {
    const url = URL.createObjectURL(new Blob([findingsMarkdown(shown, where)], { type: "text/markdown" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `${c.slug}-findings.md`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }
  async function copyAll() {
    toast((await writeClipboard(findingsMarkdown(shown, where))) ? `${plural(shown.length, "finding")} copied as Markdown.` : "Your browser did not allow copying. Download the file instead.", "copy");
  }
  const sections = FINDING_KINDS.filter((k) => shown.some((f) => f.kind === k));

  return (
    <div className="page builder">
      <PageHead
        title="Findings"
        actions={
          shown.length ? (
            <>
              <button type="button" className="btn" onClick={() => void copyAll()}>
                <Icon name="copy" size={16} />
                Copy all
              </button>
              <button type="button" className="btn" onClick={download}>
                <Icon name="download" size={16} />
                Markdown file
              </button>
            </>
          ) : null
        }
      >
        <p>Bugs, answers, notes and the moments you marked in recordings, ready for your issue tracker.</p>
        <CampaignMeta c={c} />
      </PageHead>

      {data.findings.length === 0 ? (
        <div className="card">
          <EmptyState
            icon="bulb"
            title="Nothing found yet"
            action={
              <Link to={`/build/${c.id}/review`} className="btn">
                Open the review queue
              </Link>
            }
          >
            Bugs, written answers and notes appear here as testers hand them in. While you watch a recording in the review queue, mark a moment and it lands here too.
          </EmptyState>
        </div>
      ) : (
        <div className="stack stack-5">
          <section className="findings-filters" aria-label="Filters">
            <div className="market-search">
              <Icon name="search" size={16} />
              <input className="input" type="search" aria-label="Search findings" placeholder="Search in everything testers wrote" value={text} maxLength={80} onChange={(e) => setText(e.target.value)} onBlur={() => set("q", text.trim() || null)} />
            </div>
            {c.steps.length > 1 ? (
              <select className={`select${step ? " is-set" : ""}`} aria-label="Step" value={step ?? ""} onChange={(e) => set("step", e.target.value || null)}>
                <option value="">Every step</option>
                {c.steps.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.title}
                  </option>
                ))}
              </select>
            ) : null}
            <select className={`select${waiting ? " is-set" : ""}`} aria-label="Status" value={waiting ? "waiting" : ""} onChange={(e) => set("status", e.target.value || null)}>
              <option value="">Any status</option>
              <option value="waiting">Not decided yet</option>
            </select>
            <div className="market-groups" role="group" aria-label="Kind">
              <button type="button" className="tag-chip" aria-pressed={!kind} onClick={() => set("kind", null)}>
                All
                <span className="num">{matching.length}</span>
              </button>
              {FINDING_KINDS.map((k) => (
                <button key={k} type="button" className="tag-chip" aria-pressed={kind === k} onClick={() => set("kind", kind === k ? null : k)}>
                  {KIND_LABEL[k][1]}
                  <span className="num">{count(k)}</span>
                </button>
              ))}
            </div>
          </section>

          {shown.length === 0 ? (
            <div className="card">
              <EmptyState
                icon="search"
                title={kind === "mark" && !data.findings.some((f) => f.kind === "mark") ? "No moments marked yet" : "Nothing matches these filters"}
                action={
                  <button
                    type="button"
                    className="btn"
                    onClick={() => {
                      setText("");
                      setParams(new URLSearchParams(), { replace: true });
                    }}
                  >
                    Clear filters
                  </button>
                }
              >
                {kind === "mark" && !data.findings.some((f) => f.kind === "mark") ? "Open a recording in the review queue, stop where something happens and write what it is." : "Try fewer words or another step."}
              </EmptyState>
            </div>
          ) : null}

          {sections.map((k) => (
            <section key={k} className="card" aria-labelledby={`f-${k}`}>
              <div className="panel-head">
                <h2 id={`f-${k}`} className="panel-label">
                  {k === "mark" ? "Moments in recordings" : KIND_LABEL[k][1]}
                </h2>
                <span className="xsmall muted">{count(k)}</span>
              </div>
              {k === "answer" ? (
                groupAnswers(shown).map((g) => (
                  <div key={g.key} className="finding-group">
                    <h3 className="finding-question">{g.question}</h3>
                    <p className="xsmall muted">
                      {g.stepTitle} · {plural(g.answers.length, "answer")}
                    </p>
                    <ul className="findings">
                      {g.answers.map((f) => (
                        <Finding key={f.id} f={f} c={c} where={where} github={github} quiet />
                      ))}
                    </ul>
                  </div>
                ))
              ) : (
                <ul className="findings">
                  {shown
                    .filter((f) => f.kind === k)
                    .map((f) => (
                      <Finding key={f.id} f={f} c={c} where={where} github={github} />
                    ))}
                </ul>
              )}
            </section>
          ))}
          {data.cut ? <p className="xsmall muted">Only the latest submissions are read here, because this campaign has very many.</p> : null}
        </div>
      )}
      {github.dialog}
    </div>
  );
}

const SEVERITY_TONE = { critical: "danger", high: "danger", medium: "review", low: "neutral" } as const;

function Finding({ f, c, where, github, quiet = false }: { f: FindingDto; c: BuilderCampaignDto; where: Where; github: Github; quiet?: boolean }) {
  const navigate = useNavigate();
  const toast = useToast();
  const path = findingPath(c.id, f);
  async function copy() {
    toast((await writeClipboard(`${issueTitle(f)}\n\n${issueBody(f, where)}`)) ? "Copied as an issue." : "Your browser did not allow copying.", "copy");
  }
  const see = f.mark ? `Watch from ${fmtTimer(f.mark.atS)}` : f.recording ? "Watch the recording" : "See the submission";
  return (
    <li className={`finding finding-${f.kind}`}>
      <div className="finding-main">
        {f.bug ? (
          <>
            <div className="finding-title">
              <h3>{f.title}</h3>
              <Badge tone={SEVERITY_TONE[f.bug.severity as keyof typeof SEVERITY_TONE] ?? "neutral"}>{f.bug.severity}</Badge>
              {f.bug.reproduced ? <Badge tone="settled">Reproduced{f.bug.reproduced > 1 ? ` ${f.bug.reproduced} times` : ""}</Badge> : null}
              {f.bug.notReproduced ? <Badge tone="neutral">Not reproduced{f.bug.notReproduced > 1 ? ` ${f.bug.notReproduced} times` : ""}</Badge> : null}
            </div>
            <dl className="finding-facts">
              <div>
                <dt>Steps</dt>
                <dd className="pre-wrap">{f.bug.steps}</dd>
              </div>
              <div>
                <dt>Expected</dt>
                <dd className="pre-wrap">{f.bug.expected}</dd>
              </div>
              <div>
                <dt>What happens</dt>
                <dd className="pre-wrap">{f.bug.actual}</dd>
              </div>
              <div>
                <dt>Device</dt>
                <dd>{f.bug.device}</dd>
              </div>
            </dl>
          </>
        ) : f.mark ? (
          <p className="finding-text">
            <Link to={path} className="finding-time num" aria-label={see}>
              <Icon name="play" size={12} />
              {fmtTimer(f.mark.atS)}
            </Link>
            <span className="pre-wrap">{f.text}</span>
          </p>
        ) : (
          <p className="finding-text pre-wrap">{f.text}</p>
        )}
        <p className="xsmall muted finding-meta">
          <span className="strong">{f.testerName}</span>
          <span className="mono">{f.tester}</span>
          {quiet ? null : <span>{f.stepTitle}</span>}
          <span>{fmtRelative(f.at)}</span>
          {f.status === "approved" ? null : <SubmissionStatus status={f.status} />}
        </p>
      </div>
      <div className="finding-actions">
        {f.bug ? (
          <button type="button" className="btn btn-sm" onClick={() => github.open(f)}>
            <Icon name="external" size={15} />
            GitHub issue
          </button>
        ) : null}
        <Menu
          label={`Actions for ${issueTitle(f)}`}
          items={[
            { label: see, icon: f.recording || f.mark ? "play" : "eye", onSelect: () => void navigate(path) },
            { label: "Copy as an issue", icon: "copy", onSelect: () => void copy() },
            ...(f.bug ? [] : [{ label: "Open as a GitHub issue", icon: "external" as const, onSelect: () => github.open(f) }]),
            ...(github.repo ? [{ label: "Change the repository", icon: "edit" as const, onSelect: github.change }, { note: <>Issues open in {github.repo}</> }] : []),
          ]}
        />
      </div>
    </li>
  );
}

type Github = { repo: string | null; open: (f: FindingDto) => void; change: () => void; dialog: React.ReactNode };

/** The repository is named once per campaign and kept in this browser. Proba only fills in GitHub's own form. */
function useGithub(campaignId: string, where: Where): Github {
  const key = `proba.github.${campaignId}`;
  const [repo, setRepo] = useState<string | null>(() => read(key));
  const [asking, setAsking] = useState<{ f: FindingDto | null } | null>(null);
  const [typed, setTyped] = useState("");
  const [problem, setProblem] = useState(false);
  const toast = useToast();
  useEffect(() => setRepo(read(key)), [key]);

  function go(to: string, f: FindingDto) {
    const { url, paste } = issueUrl(to, f, where);
    // Opened first: a browser only lets a page open a tab right after the click.
    window.open(url, "_blank", "noopener,noreferrer");
    if (paste) void writeClipboard(issueBody(f, where)).then((ok) => toast(ok ? "This one is long, so its text is copied: paste it into the issue." : "This one is too long for the link. Use Copy as an issue and paste it.", "copy"));
  }
  const ask = (f: FindingDto | null) => {
    setTyped(repo ?? read(LAST) ?? "");
    setProblem(false);
    setAsking({ f });
  };
  function save() {
    const next = parseRepo(typed);
    if (!next) return setProblem(true);
    write(key, next);
    write(LAST, next);
    setRepo(next);
    const f = asking?.f;
    setAsking(null);
    if (f) go(next, f);
  }
  return {
    repo,
    open: (f) => (repo ? go(repo, f) : ask(f)),
    change: () => ask(null),
    dialog: (
      <Dialog
        open={asking !== null}
        onClose={() => setAsking(null)}
        title="Where do your issues go?"
        actions={
          <>
            <button type="button" className="btn" onClick={() => setAsking(null)}>
              Cancel
            </button>
            <button type="submit" form="github-repo" className="btn btn-primary">
              {asking?.f ? "Open the issue" : "Save"}
            </button>
          </>
        }
      >
        <form
          id="github-repo"
          onSubmit={(e) => {
            e.preventDefault();
            save();
          }}
        >
          <Field label="GitHub repository" hint="As owner/name, or paste its address." error={problem ? "That is not a GitHub repository. Write it as owner/name." : undefined}>
            <input
              className="input"
              value={typed}
              autoFocus
              autoCapitalize="none"
              spellCheck={false}
              placeholder="acme/app"
              onChange={(e) => {
                setTyped(e.target.value);
                setProblem(false);
              }}
            />
          </Field>
        </form>
        <p className="small ink-2">Proba opens GitHub's own form with the text filled in. You read it and send it yourself, and Proba gets no access to your account. This browser remembers the repository.</p>
      </Dialog>
    ),
  };
}
const LAST = "proba.github.last";
function read(key: string): string | null {
  try {
    return parseRepo(localStorage.getItem(key) ?? "");
  } catch {
    return null;
  }
}
function write(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Private windows can refuse it; it is asked for again then.
  }
}
