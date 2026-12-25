/**
 * Every port Proba binds on a shared machine lives in 42000-42099.
 * Fiber and framework defaults (8227, 8228, 5173, 3000, 5432) are never used.
 * A second stack on the same host (the mainnet stack beside the testnet one) sets PROBA_PORT_OFFSET=50.
 */
const OFFSET = Number(process.env.PROBA_PORT_OFFSET ?? "0");
if (![0, 50].includes(OFFSET)) throw new Error(`PROBA_PORT_OFFSET must be 0 or 50, not ${process.env.PROBA_PORT_OFFSET}`);

export const PORTS = {
  web: 42000 + OFFSET,
  api: 42001 + OFFSET,
  postgres: 42010 + OFFSET,
  hubRpc: 42020 + OFFSET,
  hubP2p: 42021 + OFFSET,
  merchantRpc: 42022 + OFFSET,
  merchantP2p: 42023 + OFFSET,
  builderRpc: 42024 + OFFSET,
  builderP2p: 42025 + OFFSET,
  custodyRpc: 42026 + OFFSET,
  custodyP2p: 42027 + OFFSET,
  ckbRelay: 42028 + OFFSET,
  e2eWeb: 42030 + OFFSET,
  e2eApi: 42031 + OFFSET,
} as const;
