/** The public list of campaigns that take testers right now, with filters kept in the address so a view can be shared. */
import { MARKET_SORTS, PROOF_TYPES, type MarketCampaignDto, type MarketDto, type MarketSort, type ProofType, type TagDto } from "@proba/shared";
import { useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { market } from "../api/endpoints";
import { errorMessage } from "../api/errors";
import { useResource } from "../api/useResource";
import { useTitle } from "../app/guards";
import { useAuth } from "../auth/AuthProvider";
import { fmtWhen, plural } from "../lib/format";
import { NETWORK, OTHER_NETWORK_URL, UNIT_CAP } from "../lib/network";
import { Icon, type IconName } from "../ui/Icon";
import { MarketWatch } from "../ui/MarketWatch";
import { Money } from "../ui/Money";
import { PageHead } from "../ui/PageHead";
import { MockTag } from "../ui/Status";
import { EmptyState, ErrorState, Skeleton } from "../ui/States";
import { TagChip } from "../ui/Tags";

const SORT_LABEL: Record<MarketSort, string> = { newest: "Newest first", pay: "Highest pay first", places: "Most places first", ending: "Ending soonest" };
const PROOF_ICON: Record<ProofType, IconName> = { recording: "video", screenshot: "image", text: "edit", link: "link", payment: "zap", confirm: "checkCircle" };
/** What a tester does for each proof, in a word or two. */
const PROOF_SHORT: Record<ProofType, string> = { recording: "Screen recording", screenshot: "Screenshots", text: "Written answer", link: "A link", payment: "Pay in the app", confirm: "Checked by the app" };
const DEVICE_SHORT = { phone: "On a phone", desktop: "On a computer", both: "Phone and computer" } as const;
const PAYS = ["0.5", "1", "2", "5", "10"];
const FILTERS = ["q", "group", "tag", "proof", "device", "min", "for"] as const;

/** Where practice campaigns are always open, on the site that has none. */
const testnet = NETWORK === "mainnet" && OTHER_NETWORK_URL ? `${OTHER_NETWORK_URL.replace(/\/$/, "")}/campaigns` : null;

/** The same list needs the same request, whatever order the address has its filters in. */
function queryOf(params: URLSearchParams): string {
  const q = new URLSearchParams();
  for (const k of [...FILTERS, "sort"]) {
    const v = params.get(k);
    if (v) q.set(k, v);
  }
  return q.toString();
}

export function Market() {
  useTitle("Find campaigns");
  const { me } = useAuth();
  const [params, setParams] = useSearchParams();
  const query = queryOf(params);
  const res = useResource(`market:${query}`, () => market.list(query), { pollMs: 60_000 });
  // While another filter loads, the page keeps what it showed, only quieter.
  const last = useRef<MarketDto | null>(null);
  if (res.state.data) last.current = res.state.data;
  const data = res.state.data ?? last.current;
  const active = FILTERS.filter((k) => params.get(k));

  function set(changes: Record<string, string | null>) {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(changes)) {
      if (v) next.set(k, v);
      else next.delete(k);
    }
    setParams(next, { replace: true, preventScrollReset: true });
  }
  const clear = () => set(Object.fromEntries(FILTERS.map((k) => [k, null])));

  return (
    <div className="page tp-page market-page">
      <PageHead title="Find campaigns" eyebrow={me ? undefined : "For testers"}>
        Open campaigns with a place free and the money for it already locked. Each step is paid as soon as it is approved.
      </PageHead>

      <Filters data={data} params={params} onChange={set} tester={me?.account.role === "tester"} />

      {res.state.status === "error" ? (
        <div className="card">
          <ErrorState error={res.state.error} onRetry={() => void res.reload()} />
        </div>
      ) : !data ? (
        <div className="market-grid" aria-busy="true">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} h={250} r={14} />
          ))}
        </div>
      ) : (
        <div className={res.state.status === "loading" ? "is-stale" : undefined} aria-busy={res.state.status === "loading"}>
          <div className="market-count">
            <p className="small ink-2" role="status">
              {active.length ? `${data.total} of ${plural(data.open, "open campaign")}` : plural(data.open, "open campaign")}
            </p>
            {active.length ? (
              <button type="button" className="link-btn small" onClick={clear}>
                Clear filters
              </button>
            ) : null}
            {data.total ? <MarketWatch params={params} tags={data.tags} /> : null}
          </div>
          {data.total === 0 ? (
            <div className="card">
              {data.open === 0 ? (
                <EmptyState
                  icon="search"
                  title="No open campaigns right now"
                  action={
                    <div className="state-actions">
                      <MarketWatch params={params} tags={data.tags} prominent />
                      {testnet ? (
                        <a className="btn" href={testnet}>
                          Practise on testnet
                        </a>
                      ) : null}
                    </div>
                  }
                >
                  A campaign is here while it has a place free. If a builder sent you a link, open it: it works whether or not the campaign is listed.
                  {testnet ? " On testnet, Proba keeps practice campaigns open that pay testnet CKB." : ""}
                </EmptyState>
              ) : (
                <EmptyState
                  icon="search"
                  title="Nothing matches these filters"
                  action={
                    <div className="state-actions">
                      <button type="button" className="btn" onClick={clear}>
                        Clear filters
                      </button>
                      <MarketWatch params={params} tags={data.tags} prominent />
                    </div>
                  }
                >
                  Try fewer words, another category or a lower pay, or hear about it when one opens.
                </EmptyState>
              )}
            </div>
          ) : (
            <Results key={query} first={data} query={query} onTag={(slug) => set({ tag: slug })} />
          )}
        </div>
      )}
      <p className="xsmall ink-2 market-note">
        {UNIT_CAP}, shown in dollars at each campaign's frozen rate. Builders pay testers for testing, never for a rating, a review, a follow or a public install. If a campaign asks for that, report it from its page.
      </p>
    </div>
  );
}

function Filters({ data, params, onChange, tester }: { data: MarketDto | null; params: URLSearchParams; onChange: (c: Record<string, string | null>) => void; tester: boolean }) {
  const [text, setText] = useState(params.get("q") ?? "");
  const asked = params.get("q") ?? "";
  const sent = useRef(asked);
  // Cleared, or changed by going back. What the box itself asked for stays as typed, with a space at its end.
  useEffect(() => {
    if (asked === sent.current) return;
    sent.current = asked;
    setText(asked);
  }, [asked]);
  const change = useRef(onChange);
  change.current = onChange;
  useEffect(() => {
    const q = text.trim();
    if (q === sent.current) return;
    const t = setTimeout(() => {
      sent.current = q;
      change.current({ q: q || null });
    }, 300);
    return () => clearTimeout(t);
  }, [text]);
  const group = params.get("group");
  const tags = (params.get("tag") ?? "").split(",").filter(Boolean);
  const known = data?.tags ?? [];
  return (
    <section className="market-filters" aria-label="Filters">
      <div className="market-search">
        <Icon name="search" size={16} />
        <input className="input" type="search" aria-label="Search campaigns" placeholder="Search by app, step or tag" value={text} maxLength={60} onChange={(e) => setText(e.target.value)} />
      </div>
      <div className="market-selects">
        <Pick label="Proof" value={params.get("proof")} any="Any proof" options={PROOF_TYPES.map((p) => [p, PROOF_SHORT[p]])} onChange={(proof) => onChange({ proof })} />
        <Pick
          label="Device"
          value={params.get("device")}
          any="Any device"
          options={[
            ["phone", "On a phone"],
            ["desktop", "On a computer"],
          ]}
          onChange={(device) => onChange({ device })}
        />
        <Pick label="Pay per tester" value={params.get("min")} any="Any pay" options={PAYS.map((p) => [p, `$${p} or more`])} onChange={(min) => onChange({ min })} />
        {tester ? <Pick label="Who can join" value={params.get("for")} any="Any record" options={[["me", "I can join"]]} onChange={(v) => onChange({ for: v })} /> : null}
        <Pick label="Sort" value={params.get("sort")} any={SORT_LABEL.newest} options={MARKET_SORTS.filter((s) => s !== "newest").map((s) => [s, SORT_LABEL[s]])} onChange={(sort) => onChange({ sort })} />
      </div>
      {data && data.groups.length ? (
        <div className="market-groups" role="group" aria-label="Category">
          <button type="button" className="tag-chip" aria-pressed={!group} onClick={() => onChange({ group: null })}>
            All
          </button>
          {data.groups.map((g) => (
            <button key={g.id} type="button" className="tag-chip" aria-pressed={group === g.id} onClick={() => onChange({ group: group === g.id ? null : g.id })}>
              {g.label}
              <span className="num">{g.count}</span>
            </button>
          ))}
        </div>
      ) : null}
      {tags.length ? (
        <div className="market-groups" role="group" aria-label="Tags">
          {tags.map((slug) => {
            const label = known.find((t) => t.slug === slug)?.label ?? slug;
            return (
              <button key={slug} type="button" className="tag-chip is-on" aria-label={`Remove the tag ${label}`} onClick={() => onChange({ tag: tags.filter((t) => t !== slug).join(",") || null })}>
                {label}
                <Icon name="x" size={13} />
              </button>
            );
          })}
        </div>
      ) : null}
    </section>
  );
}

function Pick({ label, value, any, options, onChange }: { label: string; value: string | null; any: string; options: Array<[string, string]>; onChange: (v: string | null) => void }) {
  return (
    <select className={`select${value ? " is-set" : ""}`} aria-label={label} value={options.some(([v]) => v === value) ? value! : ""} onChange={(e) => onChange(e.target.value || null)}>
      <option value="">{any}</option>
      {options.map(([v, text]) => (
        <option key={v} value={v}>
          {text}
        </option>
      ))}
    </select>
  );
}

/** The first page as it was loaded, and more of it on request. */
function Results({ first, query, onTag }: { first: MarketDto; query: string; onTag: (slug: string) => void }) {
  const [more, setMore] = useState<{ campaigns: MarketCampaignDto[]; next: number | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seen = new Set(first.campaigns.map((c) => c.id));
  const list = [...first.campaigns, ...(more?.campaigns.filter((c) => !seen.has(c.id)) ?? [])];
  const next = more ? more.next : first.next;
  async function load() {
    if (next === null) return;
    setBusy(true);
    setError(null);
    try {
      const page = await market.list(`${query ? `${query}&` : ""}offset=${next}`);
      const had = new Set(more?.campaigns.map((c) => c.id));
      setMore({ campaigns: [...(more?.campaigns ?? []), ...page.campaigns.filter((c) => !had.has(c.id))], next: page.next });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <ul className="market-grid">
        {list.map((c) => (
          <Card key={c.id} c={c} onTag={onTag} />
        ))}
      </ul>
      {next !== null ? (
        <div className="market-more">
          {error ? <div className="form-error">{error}</div> : null}
          <button type="button" className="btn" onClick={() => void load()} disabled={busy}>
            {busy ? <span className="spinner" aria-hidden="true" /> : null}
            Show more
          </button>
        </div>
      ) : null}
    </>
  );
}

function Card({ c, onTag }: { c: MarketCampaignDto; onTag: (slug: string) => void }) {
  const names = c.steps.map((s) => s.title);
  return (
    <li className="card market-card">
      <div className="market-card-head">
        <h2 className="market-title">
          <Link to={`/c/${c.slug}`}>{c.title}</Link>
        </h2>
        <p className="small ink-2 truncate">
          {c.builderName} · {c.appHost}
        </p>
      </div>
      <div className="market-pay">
        <span className="small ink-2">Earn up to</span>
        <Money shannons={c.perTesterShannons} rate={c.ckbUsdRate} size="lg" />
      </div>
      <p className="small ink-2 market-steps">
        <span className="strong">{plural(c.steps.length, "step")}: </span>
        {names.slice(0, 3).join(", ")}
        {names.length > 3 ? ` and ${names.length - 3} more` : ""}
      </p>
      {c.proofs.length || c.device !== "any" || c.minApproved ? (
        <ul className="market-facts small">
          {c.proofs.map((p) => (
            <li key={p}>
              <Icon name={PROOF_ICON[p]} size={14} />
              {PROOF_SHORT[p]}
            </li>
          ))}
          {c.device !== "any" ? (
            <li>
              <Icon name={c.device === "phone" ? "phone" : "monitor"} size={14} />
              {DEVICE_SHORT[c.device]}
            </li>
          ) : null}
          {c.minApproved ? (
            <li className={c.fits ? undefined : "is-missing"}>
              <Icon name="award" size={14} />
              {plural(c.minApproved, "approved step")} asked for
            </li>
          ) : null}
        </ul>
      ) : null}
      {c.tags.length || c.demo || c.sampleMerchant || c.practice ? (
        <div className="market-tags">
          {c.tags.map((t: TagDto) => (
            <TagChip key={t.slug} tag={t} onPick={onTag} />
          ))}
          {c.practice ? <MockTag kind="practice" /> : null}
          {c.demo ? <MockTag kind="demoClock" /> : null}
          {c.sampleMerchant ? <MockTag kind="sampleMerchant" /> : null}
        </div>
      ) : null}
      <div className="market-foot small">
        {c.joined ? (
          <span className="badge badge-paid badge-dot">You are in</span>
        ) : (
          <span className="strong">
            {c.slotsLeft} of {plural(c.testerCap, "place")} free
          </span>
        )}
        {c.closesAt ? <span className="ink-2">Until {fmtWhen(c.closesAt)}</span> : null}
      </div>
    </li>
  );
}
