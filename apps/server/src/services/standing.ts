/**
 * Proba's own practice campaigns on testnet, so the public list always has something a new tester can do and be paid for.
 * One campaign per entry of STANDING is kept open: it is made, funded by the demo builder's node (DemoFunder pays its
 * holds), published, and closed and made anew once it is full or its days are over.
 *
 * Nobody sits behind the demo builder's account, so every step is checked by Proba or approved by itself after an hour.
 * What testers answer is read under Findings by an operator.
 */
import { SAMPLE_SHOP_CKB, type CreateCampaignBody, type StepInput } from "@proba/shared";
import type { Ctx } from "../context.js";
import type { Campaign } from "../db/types.js";
import type { FiberRpc } from "../fiber/rpc.js";
import { currentCkbUsdRate } from "./rates.js";
import { closeCampaign, createCampaign, publishCampaign } from "./campaigns.js";
import { freePlaces, placesOf } from "./places.js";
import type { TrancheService } from "./tranches.js";

const CKB = 100_000_000n;
const HOUR_S = 3600;
/** Each side of a channel keeps this much, which it can never spend. */
const RESERVE = 100n * CKB;
const TRANCHES = 2;
/** Every new tester needs a deposit and a channel from the hub. Below this many the list stops inviting new ones. */
const KEEP_ROOM = 8;
/** And from this many on it invites them (again). */
const OPEN_ROOM = 10;
/** A budget that is not locked by then is given up and tried anew. */
const FUNDING_MS = 20 * 60_000;
/** A full campaign is closed once nothing has happened in it for this long. */
const QUIET_MS = 2 * 3_600_000;

export interface StandingCampaign {
  key: string;
  body(at: { origin: string; merchant: string }): CreateCampaignBody;
}

/** A question whose answer nobody has to look at: approved by itself after an hour. */
const question = (title: string, instructions: string, doneRule: string, label: string, priceUsd: number, shot?: string): StepInput => ({
  kind: "custom",
  title,
  instructions,
  priceUsd,
  maxPerTester: 1,
  custom: {
    doneRule,
    proofs: [...(shot ? [{ id: "p2", type: "screenshot" as const, label: shot, min: 1, max: 3, showCode: false }] : []), { id: "p1", type: "text", label, format: "free" }],
    review: "builder",
    claimWindowS: 2 * HOUR_S,
    reviewWindowS: HOUR_S,
    device: "any",
    daily: false,
  },
});

const common = { template: "custom", testers: 20, durationDays: 6, demoClock: false, listed: true } as const;

export const STANDING: StandingCampaign[] = [
  {
    key: "first-payment",
    body: ({ origin, merchant }) => ({
      ...common,
      title: "Make your first Fiber payment",
      appUrl: `${origin}/sample-shop.html`,
      appNodePubkey: merchant,
      tags: ["fiber", "payments", "shop"],
      steps: [
        { kind: "make_payment", title: "Pay the sample shop", instructions: `Pay the shop's ${SAMPLE_SHOP_CKB} CKB invoice from your Proba wallet. The payment proves itself, so you are paid at once.`, priceUsd: 0.05, maxPerTester: 1 },
        question("Say how it went", "Think back to the payment you just made: what you expected, and what you saw.", "One or two sentences about your own payment.", "What was unclear, or what would have stopped you?", 0.05),
      ],
    }),
  },
  {
    key: "shop-bug",
    body: ({ origin }) => ({
      ...common,
      title: "Find what is broken in a small shop",
      appUrl: `${origin}/sample-shop.html`,
      tags: ["web-app", "shop"],
      steps: [
        question(
          "Find a bug",
          "Open the sample shop and use its cart as a customer would: add things, change your mind, look at the numbers. Something is wrong. Find it and show it.",
          "Your picture shows the wrong number or state, and your words let somebody else see it too.",
          "What is wrong, and what did you do to see it?",
          0.15,
          "The page while it is wrong",
        ),
      ],
    }),
  },
  {
    key: "fresh-eyes",
    body: () => ({
      ...common,
      title: "Look at Proba with fresh eyes",
      appUrl: "https://demo.proba.fyi/",
      tags: ["web-app", "fiber"],
      steps: [
        question("Say what it does", "Open the demo, look around for two minutes, then close it and answer from memory.", "Your own words, three sentences or less.", "Who pays whom, and for what?", 0.05),
        question("Show what confused you", "Go through the demo as a tester or as a builder. Stop at the page you understand least.", "Your picture shows the page, and your words say what you expected instead.", "What did you expect here, and what would make it clear?", 0.1, "The page that confused you"),
      ],
    }),
  },
];

interface NodeChannel {
  state: { state_name: string };
  local_balance: string;
  offered_tlc_balance: string;
}

/**
 * Whether `count` holds of `size` fit, and whatever channels the node picks for them, one channel can still take a hold of
 * `keep`: the replacement for a hold of the campaigns that were there first.
 */
export function fits(free: bigint[], size: bigint, count: number, keep: bigint): boolean {
  const places = free.reduce((n, f) => n + (f > 0n ? f / size : 0n), 0n);
  if (places < BigInt(count)) return false;
  const spare = free.reduce((n, f) => n + (f > keep ? f - keep : 0n), 0n);
  return keep === 0n || size * BigInt(count) < spare;
}

export class StandingCampaigns {
  /** Why nothing opens, for the operators; null while all is well. */
  private stuck: string | null = null;

  constructor(
    private readonly ctx: Ctx,
    private readonly tranches: Pick<TrancheService, "requestTranches" | "releaseUnpublished">,
    private readonly node: Pick<FiberRpc, "call">,
    private readonly nodePubkey: string,
    private readonly merchant: string,
    private readonly log: (msg: string, err?: unknown) => void = () => undefined,
    private readonly all: StandingCampaign[] = STANDING,
  ) {}

  problem(): string | null {
    return this.stuck;
  }

  async run(now = new Date()): Promise<void> {
    const builder = await this.ctx.db.selectFrom("fiber_node").select("account_id").where("pubkey", "=", this.nodePubkey).where("retired_at", "is", null).executeTakeFirst();
    if (!builder) {
      this.stuck = "The practice campaigns have no builder account. Run proba:seed-demo once.";
      return;
    }
    const room = await this.room();
    // Told only at the end: whoever asks in the middle of a run still reads what the last one found.
    let stuck: string | null = null;
    for (const s of this.all) {
      try {
        stuck = (await this.keep(s, builder.account_id, room, now)) ?? stuck;
      } catch (err) {
        stuck = `The practice campaign "${s.key}" could not be kept open: ${(err as Error).message}`;
        this.log(`practice campaign ${s.key}`, err);
      }
    }
    this.stuck = stuck;
  }

  /** New testers who can still get a wallet; null while that is not known. */
  private async room(): Promise<number | null> {
    const channels = this.ctx.hubFunds ? this.ctx.hubFunds.channelsLeft() : Number.POSITIVE_INFINITY;
    const deposits = await this.ctx.sponsor?.available().catch(() => null);
    return channels === null || deposits === null || deposits === undefined ? null : Math.min(channels, deposits);
  }

  /** Moves this campaign one step on; answers with what is in the way, if operators should know it. */
  private async keep(s: StandingCampaign, builderId: string, room: number | null, now: Date): Promise<string | undefined> {
    const newest = await this.ctx.db.selectFrom("campaign").selectAll().where("standing_key", "=", s.key).where("deleted_at", "is", null).orderBy("created_at", "desc").executeTakeFirst();
    // An operator stopped it: it does not come back by itself.
    if (newest?.stopped_at) return undefined;
    if (newest?.status === "draft") return void (await this.fund(newest));
    if (newest?.status === "funding") return void (await this.publish(newest, now));
    if (newest?.status === "live") return void (await this.look(newest, room, now));
    if (room === null || room < OPEN_ROOM) return undefined;
    // One at a time: the holds of the one before must show in the channels first.
    if (await this.ctx.db.selectFrom("campaign").select("id").where("standing_key", "is not", null).where("status", "in", ["draft", "funding"]).where("deleted_at", "is", null).executeTakeFirst()) return undefined;
    const body = s.body({ origin: this.ctx.env.PUBLIC_ORIGIN, merchant: this.merchant });
    if (!(await this.carries(body, builderId))) return "A practice campaign cannot open: the demo builder's node has no room for its budget beside the other campaigns. Give it a bigger channel.";
    await this.fund(await createCampaign(this.ctx, builderId, body, s.key));
    return undefined;
  }

  /** DemoFunder pays the holds within half a minute. */
  private async fund(c: Campaign): Promise<void> {
    await this.tranches.requestTranches(c.id, c.builder_id, TRANCHES);
    this.log(`practice campaign ${c.slug}: budget asked for`);
  }

  /** Whether the node can lock this budget and still renew the holds of its other campaigns. */
  private async carries(body: CreateCampaignBody, builderId: string): Promise<boolean> {
    const { rate } = await currentCkbUsdRate();
    const usd = body.steps!.reduce((a, x) => a + x.priceUsd * x.maxPerTester, 0) * body.testers;
    // Every payout and every hold is rounded to whole CKB; a little more than the exact sum covers that.
    const size = BigInt(Math.ceil((usd / rate / TRANCHES) * 1.02) + 1) * CKB;
    const { channels } = await this.node.call<{ channels: NodeChannel[] }>("list_channels", [{}]);
    const free = channels.filter((x) => x.state.state_name === "ChannelReady").map((x) => BigInt(x.local_balance) - BigInt(x.offered_tlc_balance) - RESERVE);
    const first = await this.ctx.db.selectFrom("campaign").select((eb) => eb.fn.max("tranche_shannons").as("most")).where("demo", "=", true).where("builder_id", "=", builderId).where("status", "=", "live").executeTakeFirst();
    return fits(free, size, TRANCHES, BigInt(first?.most ?? 0));
  }

  private async publish(c: Campaign, now: Date): Promise<void> {
    const holds = await this.ctx.db.selectFrom("tranche").select("status").where("campaign_id", "=", c.id).execute();
    if (holds.length && holds.every((t) => t.status === "received")) {
      await publishCampaign(this.ctx, c.id, now);
      this.log(`practice campaign ${c.slug}: open`);
    } else if (now.getTime() - c.updated_at.getTime() > FUNDING_MS || holds.every((t) => ["cancelled", "expired", "failed"].includes(t.status))) {
      await this.tranches.releaseUnpublished(c.id, "deleted");
    }
  }

  private async look(c: Campaign, room: number | null, now: Date): Promise<void> {
    const places = await placesOf(this.ctx.db, [c.id], now);
    // Full, and nobody has just come, is in the middle of a step or waits for a decision: make room for the next one.
    if (freePlaces(c, places, now) <= 0 && !(await this.busy(c.id, now))) {
      await closeCampaign(this.ctx, c.id, now, "builder");
      return;
    }
    if (room === null) return;
    const listed = c.listed ? room >= KEEP_ROOM : room >= OPEN_ROOM;
    if (listed === c.listed) return;
    await this.ctx.db.updateTable("campaign").set({ listed }).where("id", "=", c.id).execute();
    this.ctx.bus.publish({ type: "campaign.updated", campaignId: c.id });
  }

  private async busy(campaignId: string, now: Date): Promise<boolean> {
    const lately = new Date(now.getTime() - QUIET_MS);
    const [came, claim, sub] = await Promise.all([
      this.ctx.db.selectFrom("enrollment").select("id").where("campaign_id", "=", campaignId).where("active_since", ">", lately).executeTakeFirst(),
      this.ctx.db.selectFrom("claim").innerJoin("enrollment", "enrollment.id", "claim.enrollment_id").select("claim.id").where("enrollment.campaign_id", "=", campaignId).where("claim.status", "=", "active").executeTakeFirst(),
      this.ctx.db.selectFrom("submission").select("id").where("campaign_id", "=", campaignId).where((eb) => eb.or([eb("status", "in", ["pending_review", "appealed"]), eb("created_at", ">", lately)])).executeTakeFirst(),
    ]);
    return Boolean(came ?? claim ?? sub);
  }
}
