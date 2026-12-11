import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { Kysely, PostgresDialect, sql, type Transaction } from "kysely";
import type { DB } from "./types.js";

// int8 -> bigint everywhere; amounts never pass through JS numbers.
pg.types.setTypeParser(20, (v) => BigInt(v));

export type Db = Kysely<DB>;
export type Tx = Transaction<DB>;

export function createDb(databaseUrl: string, max = 20): Db {
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    max,
    // Never wait forever for a connection or a lock: a stuck request fails and is retried instead of hanging the API.
    connectionTimeoutMillis: 10_000,
    options: "-c lock_timeout=15000 -c idle_in_transaction_session_timeout=60000",
  });
  // An idle connection killed by the server must not crash the process.
  pool.on("error", (err) => console.error(`postgres pool error: ${err.message}`));
  return new Kysely<DB>({ dialect: new PostgresDialect({ pool }) });
}

const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "migrations");

/** Apply pending SQL migrations in filename order, each in its own transaction, under an advisory lock. */
export async function migrate(db: Db): Promise<string[]> {
  const applied: string[] = [];
  await db.connection().execute(async (conn) => {
    await sql`SELECT pg_advisory_lock(42424242)`.execute(conn);
    try {
      await sql`CREATE TABLE IF NOT EXISTS schema_migration (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`.execute(conn);
      const done = new Set(
        (await sql<{ name: string }>`SELECT name FROM schema_migration`.execute(conn)).rows.map((r) => r.name),
      );
      for (const file of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort()) {
        if (done.has(file)) continue;
        const text = readFileSync(path.join(MIGRATIONS_DIR, file), "utf8");
        await conn.transaction().execute(async (tx) => {
          await sql.raw(text).execute(tx);
          await sql`INSERT INTO schema_migration (name) VALUES (${file})`.execute(tx);
        });
        applied.push(file);
      }
    } finally {
      await sql`SELECT pg_advisory_unlock(42424242)`.execute(conn);
    }
  });
  return applied;
}

export { sql };
