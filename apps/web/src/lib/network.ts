import { NETWORK_INFO, type Network } from "@proba/shared";

/**
 * One build serves one network. VITE_PROBA_NETWORK picks the chain; VITE_PROBA_RULES=mainnet rehearses mainnet's
 * rules (deposits after work, no custodial wallet) on a testnet build. The wallet checks the server agrees.
 */
export const NETWORK: Network = import.meta.env.VITE_PROBA_NETWORK === "mainnet" ? "mainnet" : "testnet";
export const RULES: Network = NETWORK === "mainnet" || import.meta.env.VITE_PROBA_RULES === "mainnet" ? "mainnet" : "testnet";
export const NET = NETWORK_INFO[NETWORK];
/** How amounts are labelled: "testnet CKB" or "CKB". */
export const UNIT = NET.unitLabel;
/** The same label at the start of a sentence. */
export const UNIT_CAP = UNIT.charAt(0).toUpperCase() + UNIT.slice(1);
/** The other network's deployment, for the switcher; null when this build has none. */
export const OTHER_NETWORK_URL: string | null = import.meta.env.VITE_PROBA_OTHER_NETWORK_URL || null;
export const OTHER_NETWORK: Network = NETWORK === "mainnet" ? "testnet" : "mainnet";
