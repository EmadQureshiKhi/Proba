import { useState } from "react";
import { NETWORK_INFO, type Network } from "@proba/shared";
import { NET, NETWORK, OTHER_NETWORK, OTHER_NETWORK_URL } from "../lib/network";
import { Icon } from "./Icon";

/** The network this build serves, as a pill: amber "Testnet", green "Mainnet". */
export function NetworkPill() {
  return (
    <span className={`testnet-pill${NETWORK === "mainnet" ? " mainnet" : ""}`}>
      <Icon name={NETWORK === "mainnet" ? "globe" : "flask"} size={12} />
      {NET.label}
    </span>
  );
}

/**
 * The network as a two-way switch: Testnet and Mainnet, the current one under a sliding thumb. Each network is its
 * own site with its own accounts, so choosing the other slides the thumb across, then opens that site.
 */
export function NetworkToggle({ compact = false }: { compact?: boolean }) {
  const [moving, setMoving] = useState(false);
  const shown: Network = moving ? OTHER_NETWORK : NETWORK;
  const go = () => {
    if (!OTHER_NETWORK_URL || moving) return;
    setMoving(true);
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    window.setTimeout(() => window.location.assign(OTHER_NETWORK_URL!), reduce ? 0 : 360);
  };
  return (
    <div className={`net-toggle${compact ? " compact" : ""}`}>
      <div className={`net-track on-${shown}`} role="radiogroup" aria-label="Network">
        <span className="net-thumb" aria-hidden="true" />
        {(["testnet", "mainnet"] as const).map((n) => {
          const current = n === NETWORK;
          return (
            <button
              key={n}
              type="button"
              role="radio"
              aria-checked={current}
              className={`net-opt ${n}${shown === n ? " shown" : ""}`}
              disabled={!current && !OTHER_NETWORK_URL}
              title={current ? `You are on ${NETWORK_INFO[n].label}` : OTHER_NETWORK_URL ? `Open Proba on ${NETWORK_INFO[n].label}` : undefined}
              onClick={current ? undefined : go}
            >
              <span className="net-dot" aria-hidden="true" />
              {NETWORK_INFO[n].label}
            </button>
          );
        })}
      </div>
      {compact ? null : (
        <p className="net-note">{NETWORK === "mainnet" ? "Real CKB. Testnet is a separate site with free test CKB and its own accounts." : "Free test CKB. Mainnet is a separate site with real CKB and its own accounts."}</p>
      )}
    </div>
  );
}

/** A link to the same product on the other network (a separate deployment with its own accounts). */
export function NetworkSwitch({ className = "" }: { className?: string }) {
  if (!OTHER_NETWORK_URL) return null;
  return (
    <a className={`network-switch ${className}`.trim()} href={OTHER_NETWORK_URL}>
      <Icon name="repeat" size={14} />
      Switch to {NETWORK_INFO[OTHER_NETWORK].label}
    </a>
  );
}

/** Mainnet only: a plain statement that it is live and still being built, with a way to try the free testnet. */
export function MainnetBanner() {
  if (NETWORK !== "mainnet") return null;
  return (
    <div className="mainnet-strip" role="note">
      <Icon name="globe" size={16} />
      <span>
        <strong>Proba is live on Fiber mainnet.</strong> We are actively building it, and payouts here are real CKB, so start with small amounts.
      </span>
      {OTHER_NETWORK_URL ? (
        <a href={OTHER_NETWORK_URL} className="strong">
          Try it free on testnet
        </a>
      ) : null}
    </div>
  );
}
