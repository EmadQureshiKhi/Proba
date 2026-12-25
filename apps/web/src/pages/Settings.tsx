import { useState, type ReactNode } from "react";
import { Link, useNavigate } from "react-router";
import { me as meApi } from "../api/endpoints";
import { useResource } from "../api/useResource";
import { useAuth } from "../auth/AuthProvider";
import { useTitle } from "../app/guards";
import { countryFlag, countryName, plural } from "../lib/format";
import { NET, OTHER_NETWORK_URL, UNIT_CAP } from "../lib/network";
import { Icon } from "../ui/Icon";
import { NetworkPill, NetworkSwitch } from "../ui/Network";
import { PageHead } from "../ui/PageHead";
import { RemindersCard } from "../ui/Reminders";

const ROLE: Record<"builder" | "tester" | "operator", [string, string]> = {
  tester: ["Tester", "You do steps in campaigns and are paid for each one that is approved."],
  builder: ["Builder", "You run campaigns and pay testers for the steps that pass."],
  operator: ["Operator", "You decide testers' appeals and watch payouts, the hub and reconciliation."],
};

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

/** The account as Proba holds it, the network this build serves, and signing out. */
export function Settings() {
  useTitle("Settings");
  const { me, signOut } = useAuth();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  if (!me) return null;
  const a = me.account;
  const [roleLabel, roleNote] = ROLE[a.role];
  const operator = a.role === "operator";
  return (
    <div className="page page-narrow tp-page">
      <PageHead title="Settings" eyebrow="Your account">Who you are on Proba, when it reminds you, and the network it runs on.</PageHead>
      <div className="stack stack-6">
        <section className="stack stack-3" aria-labelledby="acct-h">
          <h2 id="acct-h" className="section-title">
            Account
          </h2>
          <div className="card settings-card">
            <dl className="tp-rows">
              <Row label="Display name">{a.displayName}</Row>
              <Row label="Role">
                {roleLabel}
                <span className="row-note">{roleNote}</span>
              </Row>
              <Row label="Country">
                {a.country ? (
                  <>
                    <span aria-hidden="true">{countryFlag(a.country)} </span>
                    {countryName(a.country)}
                  </>
                ) : (
                  <span className="muted">Not declared</span>
                )}
                <span className="row-note">As you declared it at sign-up. Reports count testers by country, never next to a name.</span>
              </Row>
              <Row label="Sign-in">
                Passkey
                <span className="row-note">No password and no seed phrase.</span>
              </Row>
              {a.role === "tester" ? <RecordRow /> : null}
            </dl>
          </div>
        </section>

        <RemindersCard />

        <section className="stack stack-3" aria-labelledby="net-h">
          <h2 id="net-h" className="section-title">
            Network
          </h2>
          <div className="card settings-card">
            <dl className="tp-rows">
              <Row label="Running on">
                <span className="row row-nowrap" style={{ gap: 10 }}>
                  <NetworkPill />
                  <span>Fiber {NET.label.toLowerCase()}</span>
                </span>
                <span className="row-note">{UNIT_CAP}, shown in dollars at a frozen rate. Each network is a separate site with its own accounts.</span>
              </Row>
              <NetworkSwitchRow />
            </dl>
          </div>
        </section>

        <section className="stack stack-3" aria-labelledby="more-h">
          <h2 id="more-h" className="section-title">
            More
          </h2>
          <ul className="card tp-list">
            {!operator ? (
              <li>
                <Link to="/wallet" className="tp-row tp-row-link">
                  <Icon name="wallet" size={18} />
                  <span className="grow">
                    <span className="strong">Wallet</span>
                    <span className="row-note">Balance, channel, node keys{a.role === "tester" ? " and cash-out" : " and refunds"}.</span>
                  </span>
                  <Icon name="chevronRight" size={16} />
                </Link>
              </li>
            ) : null}
            <li>
              <Link to="/how-it-runs" className="tp-row tp-row-link">
                <Icon name="flask" size={18} />
                <span className="grow">
                  <span className="strong">How Proba runs</span>
                  <span className="row-note">What is live on Fiber and what runs in demo mode.</span>
                </span>
                <Icon name="chevronRight" size={16} />
              </Link>
            </li>
          </ul>
        </section>

        <div>
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              void signOut()
                .then(() => navigate("/"))
                .finally(() => setBusy(false));
            }}
          >
            {busy ? <span className="spinner" aria-hidden="true" /> : <Icon name="logout" size={16} />}
            Sign out
          </button>
        </div>
      </div>
    </div>
  );
}

/** The same numbers builders see next to this tester's work. */
function RecordRow() {
  const { state } = useResource("record", () => meApi.record());
  const r = state.data;
  return (
    <Row label="Your record">
      {!r ? <span className="muted">{state.status === "error" ? "Not available right now" : "Loading"}</span> : r.approved + r.rejected === 0 ? "No decided steps yet" : `${plural(r.approved, "step")} approved, ${r.rejected} rejected${r.campaigns > 1 ? ` in ${r.campaigns} campaigns` : ""}`}
      <span className="row-note">Builders whose campaigns you join see this next to your work.</span>
    </Row>
  );
}

/** Shown only when this build knows the other network's site. */
function NetworkSwitchRow() {
  if (!OTHER_NETWORK_URL) return null;
  return (
    <Row label="Other network">
      <NetworkSwitch />
      <span className="row-note">Opens the other site. Your account here does not carry over.</span>
    </Row>
  );
}
