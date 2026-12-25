import { useTitle } from "../app/guards";
import { NET, UNIT } from "../lib/network";
import { PageHead } from "../ui/PageHead";
import { Icon, type IconName } from "../ui/Icon";

const LIVE: Array<[string, string]> = [
  ["Payouts over Fiber", "Each approved step is paid over a Fiber payment channel, to an invoice your own browser node issued."],
  ["Budgets locked, not sent", "Builders pay hold invoices in tranches. Until a tranche settles, the money stays locked in the builder's own channel."],
  ["Refunds at close", "Unused tranches are cancelled, and the unused part of a settled tranche is refunded to the builder's wallet."],
  ["Receipts", "A receipt appears only after Fiber reports the payment as Success. Its payment hash and preimage can be checked by anyone."],
  ["Evidence hashes", "Recordings and pictures are hashed with SHA-256 in your browser, and the hash is written into the payout invoice's description."],
];

const DEMO: Array<[IconName, string, string]> = [
  ["coins", "Dollar labels", `Amounts move as ${UNIT}, shown in dollars at a CKB/USD rate frozen per campaign.`],
  ["clock", "Demo clock", "Demo campaigns run one real second as one hour, so a 48-hour review timeout passes in 48 seconds. Every such campaign says so."],
  ["flask", "Play daily-open check", "On the demo clock a day in a Play test is confirmed in demo mode, labelled on the step. On the real clock testers hand in a screenshot a day."],
  ["flask", "Sample merchant", "The demo campaign's app is Proba's own sample shop and Fiber node, labelled as such."],
  ["wallet", "Custodial wallet", "Wherever the in-browser wallet cannot start, one tap switches to a labelled wallet that Proba holds on its custody node."],
  ["globe", "Real-value pilots", "Pilot builders fund rounds in mainnet CKB, and testers' verified earnings are settled in mainnet CKB at close."],
];

const ROADMAP: Array<[IconName, string, string]> = [
  ["coins", "Stablecoin payouts", "Dollar prices settled in a stablecoin once one is live on Fiber mainnet."],
  ["layers", "More ways to fund and cash out", "Card or USDT funding for builders outside CKB, and cash-out to local money."],
  ["flask", "Play Integrity", "Days in a closed test verified with Google Play Integrity tokens from the builder's app, with no screenshot."],
];

function Section({ title, items, tone }: { title: string; items: Array<[IconName, string, string]>; tone?: "ok" }) {
  return (
    <section className="stack stack-3" aria-label={title}>
      <h2 className="section-title">{title}</h2>
      <ul className="card tp-list">
        {items.map(([icon, t, d]) => (
          <li key={t} className="tp-row explain-row">
            <span className={`list-icon${tone === "ok" ? " ok" : ""}`} aria-hidden="true">
              <Icon name={icon} size={16} />
            </span>
            <div className="stack stack-1" style={{ minWidth: 0 }}>
              <span className="strong">{t}</span>
              <p className="ink-2 small-body">{d}</p>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function HowItRuns() {
  useTitle("How Proba runs");
  const net = NET.label.toLowerCase();
  return (
    <div className="page page-narrow tp-page">
      <PageHead title="How Proba runs">Proba runs on Fiber {net}. Anything in demo mode is labelled on the screen where it appears.</PageHead>
      <div className="stack stack-6">
        <Section title={`Live on Fiber ${net}`} items={LIVE.map(([t, d]) => ["check", t, d] as [IconName, string, string])} tone="ok" />
        <Section title="Demo mode" items={DEMO} />
        <Section title="On the roadmap" items={ROADMAP} />
      </div>
    </div>
  );
}
