/**
 * Test harness: a fresh database per test file in the local cluster, the app built with FakeHub,
 * and helpers to sign in as any role. Requires the dev Postgres on port 42010 (pnpm db:start).
 */
import { randomBytes } from "node:crypto";
import pg from "pg";
import type { FastifyInstance } from "fastify";
import { createDb, migrate, type Db } from "../src/db/index.js";
import { loadEnv } from "../src/config/env.js";
import { FakeHub } from "../src/fiber/fake-hub.js";
import { EventBus } from "../src/services/events.js";
import { PayoutService } from "../src/services/payouts.js";
import { SecretBox } from "../src/services/secrets.js";
import { buildApp, type RouteModule } from "../src/http/app.js";
import { createSessionToken } from "../src/services/auth.js";
import type { Ctx } from "../src/context.js";
import type { AccountRole } from "../src/db/types.js";
import type { CampaignFunding, PaymentSteps } from "../src/services/funding.js";
import type { MediaTool } from "../src/services/media.js";
import type { PushSender } from "../src/services/push.js";

/** Records finalize() calls; tests assert the closer reached it. */
export class FakeFunding implements CampaignFunding {
  readonly finalized: string[] = [];
  async finalize(campaignId: string): Promise<void> {
    this.finalized.push(campaignId);
  }
}

const ADMIN_URL = process.env.TEST_DATABASE_ADMIN_URL ?? "postgres://proba@127.0.0.1:42010/postgres";

export interface Harness {
  db: Db;
  hub: FakeHub;
  funding: FakeFunding;
  bus: EventBus;
  payouts: PayoutService;
  ctx: Ctx;
  app: FastifyInstance;
  /** Create an account of `role` and return a cookie header for it. */
  login(role: AccountRole, name?: string): Promise<{ accountId: string; cookie: string }>;
  close(): Promise<void>;
}

export async function createTestDb(): Promise<{ url: string; drop: () => Promise<void> }> {
  const name = `proba_test_${randomBytes(6).toString("hex")}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const url = ADMIN_URL.replace(/\/postgres$/, `/${name}`);
  return {
    url,
    drop: async () => {
      const c = new pg.Client({ connectionString: ADMIN_URL });
      await c.connect();
      await c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await c.end();
    },
  };
}

export async function createHarness(opts: { routes?: RouteModule[]; env?: Record<string, string>; paymentSteps?: PaymentSteps; media?: MediaTool | null; push?: PushSender | null } = {}): Promise<Harness> {
  const { url, drop } = await createTestDb();
  const db = createDb(url, 5);
  await migrate(db);
  const env = loadEnv({ NODE_ENV: "test", DATABASE_URL: url, PROBA_LAB: "0", ...opts.env });
  const hub = new FakeHub(env.PROBA_NETWORK);
  const bus = new EventBus();
  const payouts = new PayoutService(db, hub, bus, { pollWindowMs: 0 });
  const funding = new FakeFunding();
  const ctx: Ctx = {
    env,
    db,
    hub,
    hubIdentity: { pubkey: hub.pubkey, peerId: "QmFakeHub", wsAddr: "/ip4/127.0.0.1/tcp/42021/ws/p2p/QmFakeHub" },
    bus,
    payouts,
    sponsor: null,
    ckb: null,
    funding,
    box: new SecretBox(randomBytes(32)),
    paymentSteps: opts.paymentSteps ?? null,
    media: opts.media ?? null,
    push: opts.push ?? null,
  };
  const app = await buildApp(ctx, opts.routes ?? []);
  return {
    db,
    hub,
    funding,
    bus,
    payouts,
    ctx,
    app,
    async login(role, name) {
      const account = await db.insertInto("account").values({ role, display_name: name ?? `${role}-${randomBytes(3).toString("hex")}` }).returning("id").executeTakeFirstOrThrow();
      const token = await createSessionToken(db, account.id);
      return { accountId: account.id, cookie: `proba_sid=${token}` };
    },
    async close() {
      await app.close();
      await db.destroy();
      await drop();
    },
  };
}
