import { z } from "zod";
import type { Network } from "@proba/shared";
import { PORTS } from "./ports.js";

const bool = z
  .enum(["0", "1", "true", "false"])
  .optional()
  .transform((v) => v === "1" || v === "true");

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  DATABASE_URL: z.string().default(`postgres://proba@127.0.0.1:${PORTS.postgres}/proba`),
  PROBA_API_PORT: z.coerce.number().int().default(PORTS.api),
  PROBA_API_HOST: z.string().default("127.0.0.1"),
  HUB_RPC_URL: z.string().default(`http://127.0.0.1:${PORTS.hubRpc}`),
  /** Multiaddr browsers use to reach the hub, without the /p2p/<id> suffix. */
  HUB_PUBLIC_WS: z.string().default(`/ip4/127.0.0.1/tcp/${PORTS.hubP2p}/ws`),
  /** Which CKB network this deployment serves; one deployment serves one network. */
  PROBA_NETWORK: z.enum(["testnet", "mainnet"]).default("testnet"),
  /**
   * Which network's rules apply: deposits, channel sizes, custodial wallets, builder top-ups. Defaults to
   * PROBA_NETWORK; PROBA_POLICY=mainnet on testnet rehearses mainnet's rules with testnet money.
   */
  PROBA_POLICY: z.enum(["testnet", "mainnet"]).optional(),
  /** CKB L1 RPC; defaults to the public RPC of PROBA_NETWORK. */
  CKB_RPC_URL: z.string().optional(),
  /** Our Fiber nodes ask the CKB chain through `cli/ckb-relay.ts`, which has both public nodes behind it. */
  PROBA_CKB_RELAY: bool,
  /** Public origin of the web app, used as the WebAuthn origin and relying party. */
  PUBLIC_ORIGIN: z.string().default(`http://localhost:${PORTS.web}`),
  /** Other origins that may complete a passkey ceremony (same RP ID), comma-separated. */
  PUBLIC_ORIGINS_EXTRA: z.string().default(`http://localhost:${PORTS.api}`),
  /**
   * Lab mode enables operator probe payouts and passwordless lab sessions for automated drills.
   * Refused in production and unless PUBLIC_ORIGIN is a loopback name (localhost, 127.0.0.1, ::1, *.localhost).
   */
  PROBA_LAB: bool,
  /**
   * Reverse-proxy hops in front of the API whose X-Forwarded-For entries are trusted for the client address.
   * The nearest hop must connect over loopback. 1: Caddy on this host (default); 2: Vercel, then Caddy; 0: none.
   */
  PROBA_TRUST_PROXY: z.coerce.number().int().min(0).max(10).default(1),
  PROBA_WORKERS: z.enum(["0", "1"]).default("1"),
  PROBA_STATIC_DIR: z.string().optional(),
  PROBA_UPLOAD_DIR: z.string().optional(),
  /** Testers' files are refused once the disk has less than this left. */
  PROBA_DISK_RESERVE_GB: z.coerce.number().min(0).default(3),
  /** Seconds-per-second speed of the labelled demo clock for demo campaigns. */
  PROBA_DEMO_CLOCK_SPEED: z.coerce.number().int().min(1).default(3600),
  /** Testnet top-ups handed out per hour across all addresses (the per-address count trusts forwarded-for). */
  PROBA_SPONSOR_PER_HOUR: z.coerce.number().int().min(1).default(20),
  /** Testnet top-ups per address per day, for both roles; unset keeps 2 for builders and 5 for testers. */
  PROBA_SPONSOR_PER_IP_DAY: z.coerce.number().int().min(1).optional(),
  /** The hub's side of each auto-accepted channel; must match the hub's fnn config. Default 6,000 testnet, 500 mainnet. */
  PROBA_HUB_AUTO_ACCEPT_CKB: z.coerce.number().int().min(0).optional(),
  /** Cells to keep the hub's CKB in, so that this many channels can open in one block. Default 8 testnet, 0 (left alone) mainnet. */
  PROBA_HUB_CELLS: z.coerce.number().int().min(0).max(50).optional(),
  /** HMAC secret for simulated Play Integrity attestations; generated per process when absent. */
  PROBA_ATTEST_SECRET: z.string().min(16).optional(),
  /** CKB/USD rate source frozen into new campaigns. */
  PROBA_RATE_SOURCE: z.enum(["reference", "coingecko"]).optional(),
  /** Keep Proba's own practice campaigns open on the public list (services/standing.ts). Testnet only. */
  PROBA_STANDING: bool,
  /** Origins allowed to upload evidence directly to this API host (cross-origin, token-authorised), comma-separated. */
  PROBA_UPLOAD_ORIGIN: z.string().optional(),
  /** Public base URL of this API host for direct uploads (e.g. https://api.example.com); empty means same origin. */
  PROBA_UPLOAD_BASE_URL: z.string().optional(),
});

type Parsed = z.infer<typeof schema>;
export type Env = Omit<Parsed, "CKB_RPC_URL" | "PROBA_HUB_AUTO_ACCEPT_CKB" | "PROBA_HUB_CELLS" | "PROBA_POLICY"> & {
  PROBA_NETWORK: Network;
  PROBA_POLICY: Network;
  CKB_RPC_URL: string;
  PROBA_HUB_AUTO_ACCEPT_CKB: number;
  PROBA_HUB_CELLS: number;
};

/** Per-network defaults. */
export const NETWORK_DEFAULTS: Record<Network, { ckbRpcUrl: string; ckbRpcBackup: string; hubAutoAcceptCkb: number; hubCells: number }> = {
  testnet: { ckbRpcUrl: "https://testnet.ckbapp.dev/", ckbRpcBackup: "https://testnet.ckb.dev/", hubAutoAcceptCkb: 6000, hubCells: 8 },
  mainnet: { ckbRpcUrl: "https://mainnet.ckbapp.dev/", ckbRpcBackup: "https://mainnet.ckb.dev/", hubAutoAcceptCkb: 500, hubCells: 0 },
};

/** True when the origin's host can only be this machine: localhost, 127.0.0.1, ::1 or a *.localhost name. */
export function isLoopbackOrigin(origin: string): boolean {
  let host: string;
  try {
    host = new URL(origin).hostname.toLowerCase();
  } catch {
    return false;
  }
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host.endsWith(".localhost");
}

export function loadEnv(overrides: Record<string, string | undefined> = {}): Env {
  const parsed = schema.parse({ ...process.env, ...overrides });
  const policy = parsed.PROBA_POLICY ?? parsed.PROBA_NETWORK;
  if (parsed.PROBA_NETWORK === "mainnet" && policy !== "mainnet") throw new Error("mainnet always runs mainnet rules (PROBA_POLICY=mainnet)");
  const env: Env = {
    ...parsed,
    PROBA_POLICY: policy,
    CKB_RPC_URL: parsed.CKB_RPC_URL ?? NETWORK_DEFAULTS[parsed.PROBA_NETWORK].ckbRpcUrl,
    PROBA_HUB_AUTO_ACCEPT_CKB: parsed.PROBA_HUB_AUTO_ACCEPT_CKB ?? NETWORK_DEFAULTS[policy].hubAutoAcceptCkb,
    // Real CKB is never moved around by a job unless the operator asks for it.
    PROBA_HUB_CELLS: parsed.PROBA_HUB_CELLS ?? NETWORK_DEFAULTS[parsed.PROBA_NETWORK].hubCells,
  };
  if (env.PROBA_STANDING && policy === "mainnet") throw new Error("PROBA_STANDING pays testers from Proba's own wallet, so it is for testnet only");
  if (env.PROBA_LAB && env.PROBA_NETWORK === "mainnet") throw new Error("PROBA_LAB must not be enabled on mainnet");
  if (env.PROBA_LAB && env.NODE_ENV === "production") throw new Error("PROBA_LAB must not be enabled in production");
  if (env.PROBA_LAB && !isLoopbackOrigin(env.PUBLIC_ORIGIN)) {
    throw new Error(`PROBA_LAB is only allowed when PUBLIC_ORIGIN is a loopback origin (localhost, 127.0.0.1, ::1, *.localhost), not ${env.PUBLIC_ORIGIN}`);
  }
  return env;
}
