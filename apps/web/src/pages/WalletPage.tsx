import { useState } from "react";
import { Link } from "react-router";
import { errorMessage } from "../api/errors";
import { Dialog } from "../ui/Dialog";
import { Field } from "../ui/Field";
import { useToast } from "../ui/Toast";
import { me as meApi } from "../api/endpoints";
import { useStreamEvents } from "../api/stream";
import { useResource } from "../api/useResource";
import { useAuth } from "../auth/AuthProvider";
import { useTitle } from "../app/guards";
import { useWallet } from "../wallet/WalletProvider";
import { ComingBackCard, WalletSetup } from "../wallet/WalletSetup";
import { isSettingUp } from "../wallet/phases";
import type { WalletState } from "../wallet/controller";
import { HashFull } from "../ui/Copy";
import { Icon } from "../ui/Icon";
import { Money } from "../ui/Money";
import { fmtDateTime, shortHash } from "../lib/format";
import { Badge, MockTag } from "../ui/Status";
import { EmptyState, Skeleton } from "../ui/States";
import { Receipt } from "./tester/Earnings";
import { explorerTxUrl } from "@proba/shared";
import { NET, NETWORK, RULES, UNIT } from "../lib/network";
import { NetworkPill } from "../ui/Network";
import { PageHead } from "../ui/PageHead";

/** Comes back with the channel's balance when it closes. */
const CHANNEL_RESERVE = 10_000_000_000n;
/** Less than this cannot leave the wallet's address on its own: a CKB cell needs 61 CKB, and moving it a fee. */
const SMALLEST_CELL = 6_200_000_000n;

export function WalletPage() {
  useTitle("Wallet");
  const { me, walletIssue } = useAuth();
  const { state, mode } = useWallet();
  const isBuilder = me?.account.role === "builder";
  const ready = state.phase === "ready";
  const custodial = mode === "custodial";
  const settingUp = isSettingUp(state.phase);
  return (
    <div className="page page-medium tp-page wallet-page">
      <PageHead
        title="Wallet"
        actions={
          <div className="row wallet-tags">
            <NetworkPill />
            {custodial ? <MockTag kind="custodial" /> : null}
            {state.deviceKey ? <Badge tone="locked">Key kept in this browser</Badge> : null}
          </div>
        }
      >
        {custodial ? "A custodial wallet: Proba holds this balance for you on its own node." : "Your own Fiber node, running in this browser. Proba never sees its keys."}
      </PageHead>

      <div className="stack stack-5">
        {/* Setup progress sits in a card; the other states (locked, deposit, lost channel...) are banners of their own. */}
        {!ready ? (
          !walletIssue && (settingUp || state.phase === "error") ? (
            <section className="card card-pad">
              <WalletSetup />
            </section>
          ) : (
            <WalletSetup />
          )
        ) : null}
        {state.restoring && state.phase !== "restoring" ? <ComingBackCard /> : null}

        <section className="card" aria-labelledby="bal-h">
          <div className="card-head">
            <h2 id="bal-h" className="section-title">
              {custodial ? "Balance" : "Payment channel"}
            </h2>
            {ready ? (
              <span className={`tp-state${state.online ? " paid" : " wait"}`}>
                <span className="tp-dot" aria-hidden="true" />
                {state.online ? "Connected to Proba's hub" : "Reconnecting"}
              </span>
            ) : null}
          </div>
          <div className="card-body">
            {state.channel ? (
              <div className="wallet-balances">
                <div className="wallet-main">
                  <span className="small ink-2">{custodial ? "Held for you" : "Can spend"}</span>
                  <Money shannons={state.channel.spendableShannons} size="xl" className="tp-figure" />
                  <span className="xsmall ink-2">{custodial ? "Proba holds this on its custody node." : "Your side of the channel. Pays app invoices and tranches."}</span>
                </div>
                {!custodial ? (
                  <div className="wallet-side">
                    <div className="balance">
                      <span className="small ink-2">Can receive</span>
                      <Money shannons={state.channel.receivableShannons} size="lg" />
                      <span className="xsmall ink-2">The hub's side: what can still be paid to you here. When it runs low, cash out to make room.</span>
                    </div>
                    {state.onChainShannons !== null ? (
                      <div className="balance">
                        <span className="small ink-2">On chain</span>
                        <Money shannons={state.onChainShannons} size="lg" />
                        <span className="xsmall ink-2">At your wallet's own address, outside the channel.</span>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : state.cashOut && !custodial ? (
              <div className="stack stack-2">
                <p className="small">
                  Cashed out <Money shannons={state.cashOut.shannons} inline /> on {fmtDateTime(state.cashOut.at.toISOString())} to <span className="mono">{shortHash(state.cashOut.to, 10)}</span>.
                </p>
                <p className="small ink-2">
                  {state.onChainShannons && state.onChainShannons > 0n ? (
                    <>
                      <Money shannons={state.onChainShannons} inline /> stays at this wallet's address and goes into its next channel.{" "}
                    </>
                  ) : null}
                  Your next approved step opens a new channel.
                </p>
              </div>
            ) : (
              <p className="small ink-2">{ready ? "No channel yet." : "Your channel appears here once it is open."}</p>
            )}
          </div>
          {state.channel && !custodial ? (
            <div className="card-foot wallet-explain">
              <span className="section-title">Locked versus spendable</span>
              <dl className="tp-facts">
                <div>
                  <dt>Can spend</dt>
                  <dd>Your side of the channel, less anything locked. This is what you can pay or cash out now.</dd>
                </div>
                <div>
                  <dt>Locked</dt>
                  <dd>CKB held by a payment that has not finished, such as a builder's tranche hold. It stays in your channel but cannot be spent until that payment settles or is cancelled.</dd>
                </div>
                <div>
                  <dt>Reserve</dt>
                  <dd>The channel keeps 100 {UNIT} on your side that is not counted above. It comes back to you when you cash out.</dd>
                </div>
              </dl>
              <p className="xsmall ink-2">
                Channel state: <span className="strong">{state.channel.state === "ChannelReady" ? "Ready" : state.channel.state}</span>
              </p>
            </div>
          ) : null}
          {!state.channel && state.abandoned && !custodial ? (
            <div className="card-foot small ink-2">
              Previous channel closed on {fmtDateTime(state.abandoned.since.toISOString())} after this browser lost its data; <Money shannons={state.abandoned.strandedShannons} inline /> stayed locked in it.
            </div>
          ) : null}
        </section>

        {!custodial ? (
          <section className="card" aria-labelledby="node-h">
            <div className="card-head">
              <h2 id="node-h" className="section-title">
                Node
              </h2>
            </div>
            <div className="card-body stack stack-4">
              <dl className="tp-rows">
                <div>
                  <dt>Public key</dt>
                  <dd>{state.pubkey ? <HashFull value={state.pubkey} label="public key" /> : settingUp ? <Skeleton w="80%" h={16} /> : <span className="small muted">Not set up on this device</span>}</dd>
                </div>
                <div>
                  <dt>CKB address</dt>
                  <dd>{state.ckbAddress ? <HashFull value={state.ckbAddress} label="CKB address" /> : settingUp ? <Skeleton w="80%" h={16} /> : <span className="small muted">Not set up on this device</span>}</dd>
                </div>
                <div>
                  <dt>{RULES === "mainnet" ? "Deposit" : "Sponsored funding"}</dt>
                  <dd>
                    {state.sponsorTxHash ? (
                      <a href={explorerTxUrl(NETWORK, state.sponsorTxHash)} target="_blank" rel="noreferrer" className="row row-nowrap small">
                        {RULES === "mainnet" ? "Paid from your earnings" : `Free ${UNIT} from Proba`}
                        <Icon name="external" size={14} />
                      </a>
                    ) : (
                      <span className="small muted">{state.phase === "funding" ? "On its way" : "Not needed yet"}</span>
                    )}
                  </dd>
                </div>
              </dl>
              {state.deviceKey ? (
                <p className="device-key-note small">
                  <Icon name="key" size={16} />
                  <span>
                    <strong>Wallet key kept in this browser.</strong> Your passkey cannot derive one here, so clearing this browser's data loses this wallet. Cash out first, or sign up again with a passkey saved to Google Password Manager, or to iCloud Keychain on iOS 18.4 or macOS 15.4.
                  </span>
                </p>
              ) : null}
              {state.channel && state.backedUp === true ? (
                <p className="backup-note small">
                  <Icon name="checkCircle" size={16} />
                  <span>
                    <strong>Channel keys backed up.</strong> Proba keeps them encrypted with a key only your passkey opens. If this browser's data is cleared, sign in again and recover your channel's balance.
                  </span>
                </p>
              ) : state.channel && state.backedUp === false ? (
                <p className="device-key-note small">
                  <Icon name="lock" size={16} />
                  <span>
                    <strong>Your channel's keys are not backed up yet.</strong> Only this browser can move the channel's balance until they are. Cash out before you clear this site's data or switch browsers.
                  </span>
                </p>
              ) : null}
            </div>
          </section>
        ) : null}

        {!custodial && canCashOut(state) ? <CashOut /> : null}

        {isBuilder ? <Refunds /> : <TesterLinks />}
      </div>
    </div>
  );
}

/** An open channel, or CKB at the wallet's own address while no channel is about to be opened with it. */
function canCashOut({ phase, channel, onChainShannons }: WalletState): boolean {
  if (phase === "ready" && channel?.state === "ChannelReady") return true;
  return (phase === "ready" || phase === "awaiting_approval" || phase === "awaiting_deposit" || phase === "restoring") && (onChainShannons ?? 0n) >= SMALLEST_CELL;
}

function TesterLinks() {
  return (
    <section className="card card-pad tp-linkcard">
      <div className="stack stack-1">
        <span className="strong">A receipt for every payout</span>
        <span className="small ink-2">Payment hash, preimage and the evidence hash it paid for.</span>
      </div>
      <Link to="/earnings" className="btn">
        My payouts
        <Icon name="arrowRight" size={16} />
      </Link>
    </section>
  );
}

function Refunds() {
  const res = useResource("refunds", () => meApi.payouts().then((r) => r.payouts.filter((p) => p.kind === "refund")));
  useStreamEvents(["payout.paid", "payout.updated", "campaign.closed"], () => void res.reload());
  const { state } = res;
  return (
    <section className="stack stack-3" aria-labelledby="ref-h">
      <h2 id="ref-h" className="section-title">
        Refunds
      </h2>
      <p className="small ink-2">When you close a campaign, the unused part of a settled tranche is paid back to this wallet. Cancelled tranches never left it.</p>
      {state.status === "loading" ? (
        <div className="skeleton" style={{ height: 120, borderRadius: 14 }} />
      ) : state.status === "error" ? (
        <div className="card card-pad small ink-2">Refunds did not load.</div>
      ) : state.data.length === 0 ? (
        <div className="card">
          <EmptyState icon="refresh" title="No refunds yet">
            Refunds appear here after you close a campaign with budget left over.
          </EmptyState>
        </div>
      ) : (
        <ul className="receipt-list">
          {state.data.map((p) =>
            p.status === "paid" ? (
              <li key={p.id}>
                <Receipt p={p} title="Refund of unused budget" />
              </li>
            ) : (
              <li key={p.id} className="card card-pad tp-linkcard">
                <span className="strong">Refund of unused budget</span>
                <Money shannons={p.amountShannons} inline />
              </li>
            ),
          )}
        </ul>
      )}
    </section>
  );
}

/**
 * Cash out: the channel closes and this wallet's whole side, the 100 CKB reserve included, goes to an outside
 * address. Getting paid again needs a new channel, which takes a deposit.
 */
function CashOut() {
  const { state, controller } = useWallet();
  const toast = useToast();
  const [address, setAddress] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inChannel = state.phase === "ready" && state.channel?.state === "ChannelReady" ? state.channel.spendableShannons : null;
  const onChain = (state.onChainShannons ?? 0n) >= SMALLEST_CELL ? state.onChainShannons! : 0n;
  const prefix = NETWORK === "mainnet" ? "ckb1" : "ckt1";
  const valid = new RegExp(`^${prefix}[0-9a-z]{40,120}$`).test(address.trim());
  if (!controller.cashOut) return null;

  async function go() {
    setBusy(true);
    setError(null);
    try {
      await controller.cashOut!(address.trim());
      setConfirm(false);
      toast(inChannel !== null ? "Cashing out: your channel is closing. The CKB arrives in about a minute." : "Cashed out. The CKB arrives in about a minute.", "coins");
      setAddress("");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card" aria-labelledby="cashout-h">
      <div className="card-head">
        <h2 id="cashout-h" className="h-card">
          Cash out
        </h2>
      </div>
      <div className="card-body stack stack-4">
        <p className="small ink-2">
          {inChannel !== null ? (
            <>
              Your side of the channel is <Money shannons={inChannel} inline />. Cashing out sends it, plus the channel's 100 {UNIT} reserve{onChain ? <> and the <Money shannons={onChain} inline /> at your wallet's address</> : null}, to an exchange or another CKB wallet. Your channel closes; to be paid again later, your wallet opens a new one with a fresh deposit.
            </>
          ) : (
            <>
              <Money shannons={onChain} inline /> lies at your wallet's own address. Cashing out sends it to an exchange or another CKB wallet.
            </>
          )}
        </p>
        <Field label="Your CKB address" hint={`A ${NET.label.toLowerCase()} address, starting with ${prefix}.`} error={address && !valid ? `That is not a ${NET.label.toLowerCase()} address.` : undefined}>
          <input className="input mono" value={address} onChange={(e) => setAddress(e.target.value)} placeholder={`${prefix}...`} spellCheck={false} autoComplete="off" />
        </Field>
        {error && !confirm ? <div className="form-error">{error}</div> : null}
        <div>
          <button type="button" className="btn btn-primary" disabled={!valid || busy} onClick={() => setConfirm(true)}>
            <Icon name="external" size={16} />
            Cash out
          </button>
        </div>
      </div>
      <Dialog
        open={confirm}
        onClose={() => setConfirm(false)}
        title="Cash out to this address?"
        actions={
          <>
            <button type="button" className="btn" onClick={() => setConfirm(false)} disabled={busy}>
              Cancel
            </button>
            <button type="button" className="btn btn-primary" onClick={() => void go()} disabled={busy}>
              {busy ? <span className="spinner" aria-hidden="true" /> : null}
              {inChannel !== null ? "Close channel and send" : "Send"}
            </button>
          </>
        }
      >
        <p className="small">
          <Money shannons={(inChannel ?? 0n) + (inChannel !== null ? CHANNEL_RESERVE : 0n) + onChain} inline /> goes to:
        </p>
        <p className="mono small" style={{ wordBreak: "break-all" }}>
          {address.trim()}
        </p>
        <p className="xsmall muted">Check the address: a payment on chain cannot be undone.</p>
        {error ? <div className="form-error">{error}</div> : null}
      </Dialog>
    </section>
  );
}
