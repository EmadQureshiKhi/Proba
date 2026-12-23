import { explorerTxUrl, parsePayoutDescription, type PayoutDto, type SubmissionDto } from "@proba/shared";
import { NETWORK } from "../../lib/network";
import { blendedRate, displayRate } from "../../lib/rate";
import { useState } from "react";
import { Link } from "react-router";
import { me as meApi } from "../../api/endpoints";
import { useStreamEvents } from "../../api/stream";
import { useResource } from "../../api/useResource";
import { useTitle } from "../../app/guards";
import { preimageMatches } from "../../lib/evidence";
import { fmtDateTime, fmtLatency, occurrenceLabel, secondsBetween, toBig } from "../../lib/format";
import { HashFull } from "../../ui/Copy";
import { Icon } from "../../ui/Icon";
import { LogoMark } from "../../ui/Logo";
import { Money } from "../../ui/Money";
import { payoutWaitText } from "../../ui/Status";
import { EmptyState, ErrorState, Skeleton, SkeletonCard } from "../../ui/States";
import { PageHead } from "../../ui/PageHead";
import { useWallet } from "../../wallet/WalletProvider";

interface Data {
  payouts: PayoutDto[];
  subs: Map<string, SubmissionDto>;
}

export function Earnings() {
  useTitle("My payouts");
  const res = useResource<Data>("earnings", async () => {
    const [p, s] = await Promise.all([meApi.payouts(), meApi.submissions().catch(() => ({ submissions: [] as SubmissionDto[] }))]);
    return { payouts: p.payouts.filter((x) => x.kind !== "refund"), subs: new Map(s.submissions.map((x) => [x.id, x])) };
  });
  useStreamEvents(["payout.paid", "payout.updated", "payout.waiting", "submission.decided", "wallet.channel_closed"], () => void res.reload());
  const { state } = res;
  const { state: wallet } = useWallet();
  // The hub's side of the channel is used up: only a cash-out makes room, and the next channel then opens by itself.
  const channelFull = (p: PayoutDto) =>
    p.status === "needs_capacity" && wallet.phase === "ready" && wallet.channel?.state === "ChannelReady" && wallet.channel.receivableShannons < toBig(p.amountShannons)
      ? "Your payment channel is full. Cash out on the Wallet page: the next channel then opens by itself, and this lands in it."
      : null;
  // Newest receipt first, by when it was paid.
  const paid = (state.data?.payouts.filter((p) => p.status === "paid") ?? []).sort((a, b) => (b.paidAt ?? "").localeCompare(a.paidAt ?? ""));
  const paidSteps = paid.filter((p) => p.kind === "base").length;
  const pending = state.data?.payouts.filter((p) => p.status !== "paid" && p.status !== "failed_final") ?? [];
  const total = paid.reduce((a, p) => a + toBig(p.amountShannons), 0n);
  const pendingTotal = pending.reduce((a, p) => a + toBig(p.amountShannons), 0n);
  const totalRate = blendedRate(paid.map((p) => ({ shannons: toBig(p.amountShannons), rate: rateOf(p) })));
  const pendingRate = blendedRate(pending.map((p) => ({ shannons: toBig(p.amountShannons), rate: rateOf(p) })));
  const latencies = paid.map((p) => secondsBetween(p.approvedAt, p.paidAt)).filter((x): x is number => x !== null).sort((a, b) => a - b);
  const median = latencies.length ? latencies[Math.floor(latencies.length / 2)]! : null;

  return (
    <div className="page page-medium tp-page">
      <PageHead title="My payouts">Each payout has a receipt. It appears only once the payment is confirmed: by Fiber as Success, or on chain for a wallet deposit.</PageHead>
      {state.status === "loading" ? (
        <div className="stack stack-4" aria-busy="true">
          <div className="card card-pad">
            <Skeleton w={120} h={12} />
            <Skeleton w={220} h={44} style={{ marginTop: 12 }} />
          </div>
          <SkeletonCard lines={4} height={200} />
        </div>
      ) : state.status === "error" ? (
        <div className="card">
          <ErrorState error={state.error} onRetry={() => void res.reload()} />
        </div>
      ) : (
        <div className="stack stack-6">
          <section className="card earnings-summary" aria-label="Earned">
            <div className="earnings-total">
              <span className="section-title">Earned</span>
              <Money shannons={total} rate={totalRate} size="xl" className="tp-figure" />
            </div>
            <dl className="earnings-facts">
              <div>
                <dt>Paid steps</dt>
                <dd className="num">{paidSteps}</dd>
              </div>
              <div>
                <dt>On the way</dt>
                <dd>{pending.length ? <Money shannons={pendingTotal} rate={pendingRate} inline /> : <span className="num">0</span>}</dd>
              </div>
              <div>
                <dt>Typical payout</dt>
                <dd className="num">{median !== null ? `${fmtLatency(median)} after approval` : "-"}</dd>
              </div>
            </dl>
          </section>

          {pending.length ? (
            <section className="stack stack-3" aria-labelledby="pending-h">
              <h2 id="pending-h" className="section-title">
                On the way
              </h2>
              <ul className="card tp-list">
                {pending.map((p) => (
                  <li key={p.id} className="tp-row pending-row">
                    <div className="grow stack stack-1" style={{ minWidth: 0 }}>
                      <span className="strong truncate">{stepName(p, state.data.subs)}</span>
                      <span className="tp-state wait">
                        <Icon name="clock" size={15} />
                        <span>{channelFull(p) ?? payoutWaitText(p)}</span>
                      </span>
                    </div>
                    <Money shannons={p.amountShannons} rate={rateOf(p)} className="tp-amount" />
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          <section className="stack stack-3" aria-labelledby="receipts-h">
            <h2 id="receipts-h" className="section-title">
              Receipts
            </h2>
            {paid.length === 0 ? (
              <div className="card">
                <EmptyState
                  icon="receipt"
                  title="No payouts yet"
                  action={
                    <Link to="/tasks" className="btn">
                      Find a step to do
                    </Link>
                  }
                >
                  Approved steps are paid in about a second, and each one leaves a receipt here.
                </EmptyState>
              </div>
            ) : (
              <ul className="receipt-list">
                {paid.map((p) => (
                  <li key={p.id}>
                    <Receipt p={p} title={stepName(p, state.data.subs)} />
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      )}
    </div>
  );
}

export function stepName(p: PayoutDto, subs: Map<string, SubmissionDto>): string {
  // A bonus or fee is keyed to the submission that earned it, but it is not that step's own payout.
  if (p.kind === "bonus") return "Completion bonus";
  if (p.kind === "repro_fee") return "Reproduction fee";
  const s = p.submissionId ? subs.get(p.submissionId) : undefined;
  if (!s) return "Step payout";
  return `${s.stepTitle}${s.occurrenceKey !== "once" ? `, ${occurrenceLabel(s.occurrenceKey)}` : ""}`;
}

export function Receipt({ p, title }: { p: PayoutDto; title: string }) {
  const [open, setOpen] = useState(false);
  const [check, setCheck] = useState<"idle" | "ok" | "bad">("idle");
  const latency = secondsBetween(p.approvedAt, p.paidAt);
  const desc = p.description ? parsePayoutDescription(p.description) : null;
  // Mainnet rules: a tester's first earnings are paid on chain as their wallet's deposit; the rest over Fiber.
  const deposit = toBig(p.depositShannons ?? "0");
  const overFiber = toBig(p.amountShannons) - deposit;
  async function verify() {
    if (!p.preimage || !p.paymentHash) return;
    setCheck((await preimageMatches(p.preimage, p.paymentHash)) ? "ok" : "bad");
  }
  return (
    <article className="card receipt-card">
      <div className="receipt-top">
        <span className="receipt-mark" aria-hidden="true">
          <LogoMark size={20} />
        </span>
        <div className="receipt-what">
          <div className="strong receipt-title">{title}</div>
          <div className="xsmall muted num">{fmtDateTime(p.paidAt)}</div>
        </div>
        <Money shannons={p.amountShannons} rate={rateOf(p)} className="receipt-amount" />
      </div>
      <div className="receipt-foot">
        <span className="tp-state paid receipt-paid">
          <Icon name={deposit > 0n ? "wallet" : "zap"} size={15} />
          {deposit > 0n && overFiber === 0n ? (
            "Paid on chain as your wallet's deposit"
          ) : deposit > 0n ? (
            <span>
              <Money shannons={deposit} rate={rateOf(p)} inline /> paid on chain as your wallet's deposit, the rest over Fiber
            </span>
          ) : latency !== null ? (
            <span>
              Paid <strong>{fmtLatency(latency)}</strong> after approval
            </span>
          ) : (
            "Paid"
          )}
        </span>
        <button type="button" className="receipt-toggle" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          {open ? "Hide proof" : "Show proof"}
          <Icon name="chevronDown" size={16} style={{ transform: open ? "rotate(180deg)" : undefined }} />
        </button>
      </div>
      {open ? (
        <dl className="tp-proof receipt-proof">
          {p.depositTxHash ? (
            <div>
              <dt>Deposit transaction</dt>
              <dd>
                <a href={explorerTxUrl(NETWORK, p.depositTxHash)} target="_blank" rel="noreferrer" className="row row-nowrap small">
                  <span className="mono truncate">{p.depositTxHash}</span>
                  <Icon name="external" size={14} />
                </a>
              </dd>
            </div>
          ) : null}
          {p.paymentHash ? (
            <>
              <div>
                <dt>Payment hash</dt>
                <dd>
                  <HashFull value={p.paymentHash} label="payment hash" />
                </dd>
              </div>
              <div>
                <dt>Preimage</dt>
                <dd>
                  <HashFull value={p.preimage} label="preimage" />
                </dd>
              </div>
            </>
          ) : null}
          <div>
            <dt>Evidence hash</dt>
            <dd>
              <HashFull value={desc?.evidenceSha256 ?? null} label="evidence hash" />
            </dd>
          </div>
          <div>
            <dt>Approved</dt>
            <dd className="num small">{fmtDateTime(p.approvedAt)}</dd>
          </div>
          <div>
            <dt>Paid</dt>
            <dd className="num small">{fmtDateTime(p.paidAt)}</dd>
          </div>
          {p.preimage ? (
            <div className="verify-row">
              <button type="button" className="btn btn-sm" onClick={() => void verify()}>
                <Icon name="shield" size={15} />
                Check the preimage
              </button>
              {check === "ok" ? (
                <span className="small ok-text" role="status">
                  <Icon name="checkCircle" size={15} /> SHA-256 of the preimage equals the payment hash.
                </span>
              ) : check === "bad" ? (
                <span className="small bad-text" role="status">
                  The preimage does not match.
                </span>
              ) : null}
            </div>
          ) : null}
        </dl>
      ) : null}
    </article>
  );
}

/** The paying campaign's frozen rate, so a receipt shows the dollars its step was priced at. */
export function rateOf(p: PayoutDto): number {
  return p.ckbUsdRate ?? displayRate();
}
