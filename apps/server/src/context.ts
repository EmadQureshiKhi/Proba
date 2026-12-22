/** Everything a route or worker needs, built once at startup (or by a test with fakes). */
import type { ccc } from "@ckb-ccc/core";
import type { Env } from "./config/env.js";
import type { Db } from "./db/index.js";
import type { HubFiber } from "./fiber/hub.js";
import type { EventBus } from "./services/events.js";
import type { PayoutService } from "./services/payouts.js";
import type { SponsorPool } from "./ckb/sponsor-pool.js";
import type { HubFunds } from "./services/hub-funds.js";
import type { RpcStats } from "./fiber/rpc.js";
import type { MediaTool } from "./services/media.js";
import type { PushSender } from "./services/push.js";
import type { SecretBox } from "./services/secrets.js";
import type { CampaignFunding, PaymentSteps } from "./services/funding.js";

export interface HubIdentity {
  pubkey: string;
  peerId: string;
  /** Full multiaddr a browser node dials, e.g. /ip4/127.0.0.1/tcp/42021/ws/p2p/<peerId>. */
  wsAddr: string;
}

export interface Ctx {
  env: Env;
  db: Db;
  hub: HubFiber;
  hubIdentity: HubIdentity;
  bus: EventBus;
  payouts: PayoutService;
  /** Tester top-ups (600 testnet CKB, enough for a 500 CKB channel). */
  sponsor: SponsorPool | null;
  /** Builder top-ups (5,000 testnet CKB, a small campaign budget). */
  builderSponsor?: SponsorPool | null;
  ckb: ccc.Client | null;
  /** The hub's on-chain funds for new channels; null where the hub's key is not on this host. */
  hubFunds?: HubFunds | null;
  rpcStats?: () => RpcStats;
  /** Seals what the database must not hold in the clear: tranche preimages and the keys apps sign with. */
  box: SecretBox;
  /** Tranche lifecycle at campaign close (cancel, settle, refund). */
  funding: CampaignFunding;
  /** Reads and converts recordings; absent where ffmpeg is not installed. */
  media?: MediaTool | null;
  /** Sends browser notifications; absent where this server sends none. */
  push?: PushSender | null;
  /** make_payment steps against the app under test (sample merchant or partner node). */
  paymentSteps: PaymentSteps | null;
}
