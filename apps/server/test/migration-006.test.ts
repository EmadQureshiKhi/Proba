/**
 * Migration 006 on a database that already holds data from every earlier migration (including 010, which sorts
 * after it): the backfills and indexes it adds, applied the way a deployed server applies them.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { createTestDb } from "./harness.js";
import { createDb, migrate, type Db } from "../src/db/index.js";

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "../src/db/migrations");
const MIGRATION = "006_hardening.sql";
const LATER_FROM = "016";
const LATER = readdirSync(DIR).filter((f) => f.endsWith(".sql") && f >= LATER_FROM).sort();

let drop: () => Promise<void>;
let db: Db;
let client: pg.Client;
const ids: Record<string, string> = {};

beforeAll(async () => {
  const t = await createTestDb();
  drop = t.drop;
  client = new pg.Client({ connectionString: t.url });
  await client.connect();
  // Every migration but 006 up to 015, as a server deployed before it would have (later ones change 006's index and
  // apply after it, as on every real deployment).
  await client.query("CREATE TABLE schema_migration (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
  for (const file of readdirSync(DIR).filter((f) => f.endsWith(".sql") && f !== MIGRATION && f < LATER_FROM).sort()) {
    await client.query(readFileSync(path.join(DIR, file), "utf8"));
    await client.query("INSERT INTO schema_migration (name) VALUES ($1)", [file]);
  }
  const one = async (q: string, params: unknown[] = []) => (await client.query<{ id: string }>(q, params)).rows[0]!.id;
  ids.builder = await one("INSERT INTO account (role, display_name) VALUES ('builder', 'b') RETURNING id");
  ids.tester = await one("INSERT INTO account (role, display_name) VALUES ('tester', 't') RETURNING id");
  ids.campaign = await one("INSERT INTO campaign (slug, builder_id, template, title, app_url, ckb_usd_rate, tester_cap) VALUES ('m6', $1, 'validation_pack', 'T', 'https://x.example', 0.001, 5) RETURNING id", [ids.builder]);
  ids.step = await one("INSERT INTO step_def (campaign_id, position, kind, title, instructions, builder_price_usd, tester_payout_shannons, reviewer, dispute_rule, max_per_tester) VALUES ($1, 1, 'make_payment', 'Pay', 'Pay', 1, 100, 'automatic', 'none', 3) RETURNING id", [ids.campaign]);
  ids.enrollment = await one("INSERT INTO enrollment (campaign_id, tester_id) VALUES ($1, $2) RETURNING id", [ids.campaign, ids.tester]);
  // Two submissions of one payment whose proofs spell the hash differently, a third with no proof.
  for (const [key, hash, at] of [["first", "0xAB" + "1".repeat(62), "2026-01-01"], ["second", "0xab" + "1".repeat(62), "2026-01-02"], ["plain", null, "2026-01-03"]] as const) {
    const claim = await one("INSERT INTO claim (enrollment_id, step_def_id, occurrence_key, reserved_shannons, session_code, expires_at) VALUES ($1, $2, $3, 100, 'c', now()) RETURNING id", [ids.enrollment, ids.step, key]);
    ids[key] = await one(
      "INSERT INTO submission (claim_id, campaign_id, tester_id, step_def_id, evidence_sha256, payment_proof, status, created_at) VALUES ($1, $2, $3, $4, $5, $6, 'approved', $7) RETURNING id",
      [claim, ids.campaign, ids.tester, ids.step, key.padEnd(64, "0"), hash ? JSON.stringify({ invoice: "fibt1x", preimage: "0x00", paymentHash: hash }) : null, at],
    );
  }
  await client.query("INSERT INTO custody_entry (account_id, kind, amount_shannons, payment_hash, invoice, status, created_at) VALUES ($1, 'credit', 5, '0xc1', 'fibt1c', 'open', '2026-03-01T00:00:00Z')", [ids.tester]);
  await client.query("INSERT INTO custody_entry (account_id, kind, amount_shannons, payment_hash, invoice, status) VALUES ($1, 'debit', 5, '0xd1', 'fibt1d', 'open')", [ids.tester]);
  db = createDb(t.url, 2);
});

afterAll(async () => {
  await client.end();
  await db.destroy();
  await drop();
});

describe("migration 006 on an existing database", () => {
  it("applies after 010, before the migrations that came later", async () => {
    expect(await migrate(db)).toEqual([MIGRATION, ...LATER]);
  });

  it("records each payment already used as proof once, owned by its first submission", async () => {
    const seen = await db.selectFrom("payment_proof_seen").selectAll().execute();
    expect(seen.map((s) => ({ payment_hash: s.payment_hash, submission_id: s.submission_id }))).toEqual([{ payment_hash: `0xab${"1".repeat(62)}`, submission_id: ids.first }]);
  });

  it("gives existing custodial credits their invoice expiry, and leaves debits without one", async () => {
    const rows = await db.selectFrom("custody_entry").select(["kind", "expires_at"]).orderBy("kind").execute();
    expect(rows).toEqual([
      { kind: "credit", expires_at: new Date("2026-03-08T00:00:00Z") },
      { kind: "debit", expires_at: null },
    ]);
  });

  it("creates the indexes the hot queries need", async () => {
    const names = (await client.query<{ indexname: string }>("SELECT indexname FROM pg_indexes WHERE schemaname = 'public'")).rows.map((r) => r.indexname);
    expect(names).toEqual(expect.arrayContaining(["sponsorship_account_live", "payment_proof_seen_pkey", "custody_entry_open", "payout_campaign", "payout_payee_pubkey", "payout_attempt_hash"]));
  });

  it("allows one live sponsorship per account, any number of failed ones", async () => {
    const node = (await client.query<{ id: string }>("INSERT INTO fiber_node (account_id, pubkey, ckb_address) VALUES ($1, $2, 'ckt1q') RETURNING id", [ids.tester, `03${"e".repeat(64)}`])).rows[0]!.id;
    const insert = (status: string) => client.query("INSERT INTO sponsorship (node_id, account_id, amount_shannons, status) VALUES ($1, $2, 1, $3)", [node, ids.tester, status]);
    await insert("failed");
    await insert("failed");
    await insert("sent");
    await expect(insert("pending")).rejects.toMatchObject({ code: "23505", constraint: "sponsorship_account_live" });
  });
});
