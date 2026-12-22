/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** "1" serves fixtures, a fake wallet and mock passkeys instead of the API. Never set in production. */
  readonly VITE_PROBA_MOCK?: string;
  /** Pubkey of Proba's own sample merchant node, labelled "Sample merchant" in the UI. */
  readonly VITE_PROBA_SAMPLE_MERCHANT_PUBKEY?: string;
  /** The chain this build serves: "testnet" (default) or "mainnet". */
  readonly VITE_PROBA_NETWORK?: string;
  /** "mainnet" rehearses mainnet's rules on a testnet build; always mainnet on a mainnet build. */
  readonly VITE_PROBA_RULES?: string;
  /** The other network's deployment, linked from the network switcher. */
  readonly VITE_PROBA_OTHER_NETWORK_URL?: string;
  /** The address this site used before its domain; passkeys made there still work only there. */
  readonly VITE_PROBA_OLD_SITE_URL?: string;
  /** "1" on the sample-data demo site (a mock build): shows its bar with the view switcher. */
  readonly VITE_PROBA_DEMO?: string;
  /** The demo site's link back to the live site. */
  readonly VITE_PROBA_LIVE_URL?: string;
  /** The sample-data demo site, linked from the live testnet landing. */
  readonly VITE_PROBA_DEMO_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
