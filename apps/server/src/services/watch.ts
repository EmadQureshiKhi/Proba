/**
 * Looks at what Proba depends on, every minute, and tells the operators before testers and builders notice: the hub and the
 * other nodes, the CKB that opens new channels, the top-ups for new wallets, the public CKB nodes, payouts that wait for the
 * hub. Something has to be wrong several times in a row, so a restart or one lost answer is no alarm.
 *
 * Whether the public sites open is checked from outside this process, by `cli/check-site.ts`.
 */
import type { Ctx } from "../context.js";
import type { Job } from "../workers/runner.js";
import { setAlert } from "./alerts.js";

/** A problem in words, or null when all is well; undefined: nothing can be said right now. */
type Look = () => Promise<string | null | undefined>;

export interface Watched {
  kind: string;
  look: Look;
}

/** This often in a row before it is an alert. */
export const TIMES = 3;

export class Watch {
  private readonly bad = new Map<string, number>();

  constructor(
    private readonly ctx: Pick<Ctx, "db">,
    private readonly things: Watched[],
  ) {}

  async run(): Promise<void> {
    for (const { kind, look } of this.things) {
      const problem = await look().catch((err: unknown) => (err as Error).message);
      if (problem === undefined) continue;
      if (problem === null) {
        this.bad.delete(kind);
        await setAlert(this.ctx.db, kind, null);
        continue;
      }
      const n = (this.bad.get(kind) ?? 0) + 1;
      this.bad.set(kind, n);
      if (n >= TIMES) await setAlert(this.ctx.db, kind, problem);
    }
  }
}

const many = (n: number, one: string) => (n === 1 ? `1 ${one}` : `${n} ${one}s`);

/** What this deployment watches. `nodes`: the other Fiber nodes that ran when the server started. */
export function watched(ctx: Ctx, nodes: Array<{ name: string; ask: () => Promise<unknown> }>, relayUrl: string | null): Watched[] {
  const mainnet = ctx.env.PROBA_NETWORK === "mainnet";
  /** Testers can still come for a while when these are reached, so there is time to refill. */
  const few = mainnet ? { channels: 1, tester: 1, builder: 0 } : { channels: 6, tester: 6, builder: 2 };
  const pool = async (p: { available(): Promise<number> } | null | undefined, min: number, who: string): Promise<string | null | undefined> => {
    // An unreachable CKB node is another alert's business.
    const left = await p?.available().catch(() => undefined);
    if (left === undefined) return undefined;
    return left > min ? null : left === 0 ? `No top-up is left for new ${who}: nobody new gets a wallet. Refill the pool.` : `Only ${many(left, "top-up")} left for new ${who}. Refill the pool.`;
  };
  return [
    {
      kind: "hub_down",
      look: () =>
        ctx.hub.nodeInfo().then(
          () => null,
          (err: unknown) => `The hub's Fiber node does not answer (${(err as Error).message}). Nobody is paid until it is back.`,
        ),
    },
    {
      kind: "node_down",
      look: async () => {
        const asked = await Promise.all(nodes.map(async (n) => ((await n.ask().then(() => true, () => false)) ? null : n.name)));
        const down = asked.filter(Boolean);
        return down.length ? `Not answering: the Fiber node of ${down.join(" and ")}.` : null;
      },
    },
    {
      kind: "hub_low",
      look: async () => {
        const left = ctx.hubFunds?.channelsLeft();
        if (left === undefined || left === null) return undefined;
        return left > few.channels ? null : left === 0 ? "The hub has no CKB left for new channels: nobody new gets a wallet. Send CKB to the hub." : `The hub can open only ${many(left, "more channel")}. Send CKB to the hub.`;
      },
    },
    { kind: "pool_testers", look: () => pool(ctx.sponsor, few.tester, "testers") },
    ...(ctx.builderSponsor ? [{ kind: "pool_builders", look: () => pool(ctx.builderSponsor, few.builder, "builders") }] : []),
    ...(relayUrl
      ? [
          {
            kind: "chain_down",
            look: async () => {
              const ok = await fetch(relayUrl, { signal: AbortSignal.timeout(5_000) }).then((r) => r.ok, () => null);
              return ok ? null : ok === null ? "The relay to the CKB network does not run: no new channel opens." : "No public CKB node answers: no new channel opens until one does.";
            },
          },
        ]
      : []),
    {
      kind: "payouts_waiting",
      look: async () => {
        const since = new Date(Date.now() - 15 * 60_000);
        const r = await ctx.db.selectFrom("payout").select((eb) => eb.fn.countAll<string>().as("n")).where("status", "=", "needs_capacity").where("approved_at", "<", since).executeTakeFirstOrThrow();
        return Number(r.n) ? `${many(Number(r.n), "approved payout")} waited more than 15 minutes for the hub's channel to have room.` : null;
      },
    },
  ];
}

export const watchJob = (watch: Watch): Job => ({ name: "watch", everyMs: 60_000, run: () => watch.run() });
