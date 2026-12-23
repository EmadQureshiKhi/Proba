import type { FastifyInstance } from "fastify";
import type { Ctx } from "../../context.js";
import { NETWORK_DEFAULTS } from "../../config/env.js";
import { currentCkbUsdRate } from "../../services/rates.js";

const CKB = 100_000_000n;

export function hubRoutes(app: FastifyInstance, ctx: Ctx): void {
  app.get("/api/health", async () => ({ ok: true }));

  /** Where a browser node connects, and which network and CKB RPC it uses. */
  app.get("/api/hub", async () => hubInfo(ctx));
}

/** The hub's public description: shared by GET /api/hub and the MCP endpoint. */
export async function hubInfo(ctx: Ctx) {
  return {
    pubkey: ctx.hubIdentity.pubkey,
    peerId: ctx.hubIdentity.peerId,
    wsAddr: ctx.hubIdentity.wsAddr,
    network: ctx.env.PROBA_NETWORK,
    ckbRpcUrl: ctx.env.CKB_RPC_URL,
    /** Public CKB nodes a wallet can use, the preferred one first: it takes the first one that answers. */
    ckbRpcUrls: [...new Set([ctx.env.CKB_RPC_URL, NETWORK_DEFAULTS[ctx.env.PROBA_NETWORK].ckbRpcBackup])],
    lab: ctx.env.PROBA_LAB,
    /** False once the hub's on-chain wallet cannot fund another channel; null where it is not watched. */
    fundsNewChannels: hubFundsNewChannels(ctx),
    /** Which network's rules apply (mainnet rules can be rehearsed on testnet). */
    rules: ctx.env.PROBA_POLICY,
    /**
     * The opener's side of a new channel, in shannons. Builders on mainnet rules fund from their own deposit
     * (null: their on-chain balance minus the 62 CKB a leftover cell keeps).
     */
    channelFunding: {
      tester: ctx.env.PROBA_POLICY === "mainnet" ? (200n * CKB).toString() : (500n * CKB).toString(),
      builder: ctx.env.PROBA_POLICY === "mainnet" ? null : (4800n * CKB).toString(),
    },
    /** Mainnet rules: the custodial wallet is never offered. */
    custodial: ctx.env.PROBA_POLICY !== "mainnet",
    /** Today's CKB/USD rate, for amounts no campaign froze a rate for (wallet balances). */
    ckbUsdRate: (await currentCkbUsdRate()).rate,
  };
}

function hubFundsNewChannels(ctx: Ctx): boolean | null {
  const left = ctx.hubFunds?.channelsLeft();
  return left === undefined || left === null ? null : left > 0;
}
