/**
 * The two networks Proba runs on. One deployment serves one network: the server reads PROBA_NETWORK, the web
 * build reads VITE_PROBA_NETWORK, and the browser checks the two agree through /api/hub.
 */
export const NETWORKS = ["testnet", "mainnet"] as const;
export type Network = (typeof NETWORKS)[number];

export interface NetworkInfo {
  network: Network;
  /** Fiber invoice currency: fibt invoices on testnet, fibb on mainnet. */
  invoiceCurrency: "Fibt" | "Fibb";
  /** CKB address human-readable part. */
  addressPrefix: "ckt" | "ckb";
  /** Block explorer base URL. */
  explorer: string;
  /** How amounts are labelled next to dollars. */
  unitLabel: string;
  /** Short name for chips and banners. */
  label: string;
}

export const NETWORK_INFO: Record<Network, NetworkInfo> = {
  testnet: { network: "testnet", invoiceCurrency: "Fibt", addressPrefix: "ckt", explorer: "https://testnet.explorer.nervos.org", unitLabel: "testnet CKB", label: "Testnet" },
  mainnet: { network: "mainnet", invoiceCurrency: "Fibb", addressPrefix: "ckb", explorer: "https://explorer.nervos.org", unitLabel: "CKB", label: "Mainnet" },
};

/** A CKB address on `network` (bech32m, full format). */
export function isAddressOn(network: Network, address: string): boolean {
  return new RegExp(`^${NETWORK_INFO[network].addressPrefix}1[0-9a-z]{40,120}$`).test(address);
}

export function explorerTxUrl(network: Network, txHash: string): string {
  return `${NETWORK_INFO[network].explorer}/transaction/${txHash}`;
}
