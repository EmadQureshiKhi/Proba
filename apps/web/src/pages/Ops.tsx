import type { OpsOverviewDto } from "@proba/shared";
import { Link } from "react-router";
import { ops } from "../api/endpoints";
import { useResource } from "../api/useResource";
import { useTitle } from "../app/guards";
import { fmtRelative, toBig } from "../lib/format";
import { Hash } from "../ui/Copy";
import { Icon } from "../ui/Icon";
import { Money } from "../ui/Money";
import { Badge, PAYOUT_LABEL } from "../ui/Status";
import { EmptyState, ErrorState, PageLoading } from "../ui/States";
import { PageHead } from "../ui/PageHead";

const OUTBOX_ORDER = ["ready", "sending", "waiting_payee", "needs_invoice", "needs_capacity", "superseded", "frozen", "failed_final", "paid"];
const ALERT_TITLE: Record<string, string> = { reconcile: "Reconciliation", liquidity: "Liquidity", payout: "Payout", tranche: "Tranche hold", sponsor: "Sponsor pool", storage: "Disk space" };
/** Operator wording: hub-side states, not the builder's "returned to you". */
const OPS_TRANCHE: Record<string, string> = { requested: "Requested", received: "Received, held", settled: "Settled", cancelled: "Cancelled", expired: "Expired", failed: "Failed" };
const TRANCHE_ORDER = ["requested", "received", "settled", "cancelled", "expired", "failed"];

export function Ops() {
  useTitle("Operations");
  const res = useResource("ops", () => ops.overview(), { pollMs: 10_000 });
  const { state } = res;
  return (
    <div className="page tp-page ops-page">
      <PageHead
        eyebrow="Overview"
        title="Operations"
        actions={
          <button type="button" className="btn" onClick={() => void res.reload()} disabled={state.status === "ready" && state.refreshing}>
            <Icon name="refresh" size={16} />
            Refresh
          </button>
        }
      >
        Hub liquidity, the payout outbox and reconciliation alerts. Refreshes every 10 seconds.
      </PageHead>
      {state.status === "loading" ? (
        <PageLoading />
      ) : state.status === "error" ? (
        <div className="card">
          <ErrorState error={state.error} onRetry={() => void res.reload()} />
        </div>
      ) : (
        <OpsView o={state.data} />
      )}
    </div>
  );
}

const gb = (bytes: number) => `${(bytes / 1e9).toFixed(1)} GB`;

function OpsView({ o }: { o: OpsOverviewDto }) {
  const local = toBig(o.hub.localShannons);
  const remote = toBig(o.hub.remoteShannons);
  const total = local + remote;
  const localPct = total > 0n ? Number((local * 1000n) / total) / 10 : 0;
  const outbox = OUTBOX_ORDER.filter((k) => k in o.outbox).map((k) => [k, o.outbox[k]!] as const);
  const extra = Object.entries(o.outbox).filter(([k]) => !OUTBOX_ORDER.includes(k));
  const stuck = (o.outbox.failed_final ?? 0) + (o.outbox.frozen ?? 0);
  return (
    <div className="stack stack-5">
      <div className="grid-2 ops-links">
        <section className={`card card-pad ops-link${o.openAppeals ? " is-waiting" : ""}`} aria-labelledby="appeals-h">
          <div className="ops-link-text">
            <span className="task-icon" aria-hidden="true">
              <Icon name="flag" size={18} />
            </span>
            <div className="stack stack-1">
              <h2 id="appeals-h" className="h-card">
                Appeals
              </h2>
              <p className="small ink-2">{o.openAppeals ? `${o.openAppeals} waiting for your decision.` : "None waiting. Testers' appeals on rejected think-alouds land here."}</p>
            </div>
          </div>
          <Link to="/ops/appeals" className={`btn btn-sm${o.openAppeals ? " btn-primary" : ""}`}>
            {o.openAppeals ? `Review ${o.openAppeals}` : "Open appeals"}
            <Icon name="arrowRight" size={15} />
          </Link>
        </section>
        <section className={`card card-pad ops-link${o.openReports ? " is-waiting" : ""}`} aria-labelledby="reports-h">
          <div className="ops-link-text">
            <span className="task-icon" aria-hidden="true">
              <Icon name="layers" size={18} />
            </span>
            <div className="stack stack-1">
              <h2 id="reports-h" className="h-card">
                Campaigns
              </h2>
              <p className="small ink-2">{o.openReports ? `${o.openReports} to look at.` : "Nothing reported. The public list and what was taken off it."}</p>
            </div>
          </div>
          <Link to="/ops/campaigns" className={`btn btn-sm${o.openReports ? " btn-primary" : ""}`}>
            {o.openReports ? `Look at ${o.openReports}` : "Open campaigns"}
            <Icon name="arrowRight" size={15} />
          </Link>
        </section>
        <section className="card card-pad ops-link" aria-labelledby="tags-h">
          <div className="ops-link-text">
            <span className="task-icon" aria-hidden="true">
              <Icon name="tag" size={18} />
            </span>
            <div className="stack stack-1">
              <h2 id="tags-h" className="h-card">
                Tags
              </h2>
              <p className="small ink-2">The ones builders wrote themselves: merge two spellings, or take one out of use.</p>
            </div>
          </div>
          <Link to="/ops/tags" className="btn btn-sm">
            Open tags
            <Icon name="arrowRight" size={15} />
          </Link>
        </section>
        <section className="card card-pad ops-link" aria-labelledby="recordings-h">
          <div className="ops-link-text">
            <span className="task-icon" aria-hidden="true">
              <Icon name="video" size={18} />
            </span>
            <div className="stack stack-1">
              <h2 id="recordings-h" className="h-card">
                Delete a file
              </h2>
              <p className="small ink-2">Deletion on request, by the evidence hash the tester sends.</p>
            </div>
          </div>
          <Link to="/ops/recordings" className="btn btn-sm">
            Find a file
            <Icon name="arrowRight" size={15} />
          </Link>
        </section>
      </div>
      {o.alerts.length ? (
        <section className="card" aria-labelledby="alerts-h">
          <div className="card-head">
            <h2 id="alerts-h" className="section-title">
              Alerts
            </h2>
            <Badge tone="danger">{o.alerts.length}</Badge>
          </div>
          <ul className="alert-list">
            {o.alerts.map((a) => (
              <li key={a.id}>
                <Icon name="alert" size={18} />
                <div className="grow">
                  <div className="small strong">{ALERT_TITLE[a.kind] ?? a.kind.charAt(0).toUpperCase() + a.kind.slice(1)}</div>
                  <div className="small">{a.message}</div>
                </div>
                <span className="xsmall muted nowrap">{fmtRelative(a.createdAt)}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : (
        <div className="banner banner-success">
          <Icon name="checkCircle" size={18} />
          <div className="banner-body">No reconciliation alerts.</div>
        </div>
      )}

      <div className="grid-2">
        <section className="card" aria-labelledby="hub-h">
          <div className="card-head">
            <h2 id="hub-h" className="section-title">
              Hub
            </h2>
            <span className="small ink-2">
              {o.hub.peers} peers · {o.hub.channels} channels
            </span>
          </div>
          <div className="card-body stack stack-4">
            <div className="small">
              <span className="ink-2">Node </span>
              <Hash value={o.hub.pubkey} label="hub public key" keep={8} />
            </div>
            <div className="liquidity">
              <div className="meter" role="img" aria-label={`Outbound ${localPct}%, inbound ${Math.round((100 - localPct) * 10) / 10}%`}>
                <span style={{ width: `${localPct}%`, background: "var(--fill-paid)" }} />
                <span style={{ width: `${100 - localPct}%`, background: "var(--fill-returned)" }} />
              </div>
              <div className="grid-2 tight">
                <div className="stack stack-1">
                  <span className="small ink-2">Outbound (can pay testers)</span>
                  <Money shannons={local} size="lg" />
                </div>
                <div className="stack stack-1">
                  <span className="small ink-2">Inbound (can receive holds)</span>
                  <Money shannons={remote} size="lg" />
                </div>
              </div>
            </div>
            <div className="small ink-2">
              Sponsor pool: <strong className="num">{o.sponsorPool ? `${o.sponsorPool.available} ready cells` : "Not configured"}</strong>
            </div>
            <div className="small ink-2">
              Hub funds for new channels:{" "}
              <strong className="num">{o.hubFunds ? `${o.hubFunds.channelsLeft} more (${(Number(BigInt(o.hubFunds.shannons) / 100_000_000n)).toLocaleString("en-US")} CKB)` : "Not watched"}</strong>
            </div>
            {o.storage ? (
              <div className="small ink-2">
                Disk:{" "}
                <strong className="num" style={o.storage.acceptsUploads ? undefined : { color: "var(--danger)" }}>
                  {gb(o.storage.freeBytes)} free of {gb(o.storage.totalBytes)}
                  {o.storage.acceptsUploads ? "" : ", uploads refused"}
                </strong>
                , {o.storage.files.toLocaleString("en-US")} {o.storage.files === 1 ? "file" : "files"} from testers ({gb(o.storage.filesBytes)})
              </div>
            ) : null}
          </div>
        </section>

        <section className="card" aria-labelledby="outbox-h">
          <div className="card-head">
            <h2 id="outbox-h" className="section-title">
              Payout outbox
            </h2>
            {stuck ? <Badge tone="danger">{stuck} need attention</Badge> : <span className="badge badge-paid">Healthy</span>}
          </div>
          <div className="card-body">
            {outbox.length + extra.length === 0 ? (
              <EmptyState icon="inbox" title="Outbox empty" />
            ) : (
              <ul className="count-list">
                {[...outbox, ...extra].map(([k, n]) => {
                  const label = (PAYOUT_LABEL as Record<string, [string, string]>)[k]?.[0] ?? k;
                  return (
                    <li key={k} className={n > 0 && (k === "failed_final" || k === "frozen") ? "bad" : ""}>
                      <span>
                        {label}
                        <span className="mono xsmall muted"> {k}</span>
                      </span>
                      <span className="num strong">{n}</span>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </section>
      </div>

      <section className="card" aria-labelledby="tranche-h">
        <div className="card-head">
          <h2 id="tranche-h" className="section-title">
            Tranches
          </h2>
        </div>
        <div className="card-body">
          <div className="tranche-counts">
            {TRANCHE_ORDER.filter((k) => k in o.tranches).map((k) => (
              <div key={k} className="stat">
                <div className="stat-label">{OPS_TRANCHE[k] ?? k}</div>
                <div className="stat-value">{o.tranches[k]}</div>
              </div>
            ))}
          </div>
        </div>
      </section>
    </div>
  );
}
