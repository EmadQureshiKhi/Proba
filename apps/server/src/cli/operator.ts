/**
 * Operator accounts. An operator signs up with a passkey like anyone else, then is promoted here, on the host
 * that runs the API (it needs DATABASE_URL). Operators decide appeals and see the Operations screen.
 *
 *   tsx src/cli/operator.ts invite [hours=48]     a one-time link: whoever opens it creates an operator passkey
 *   tsx src/cli/operator.ts list                 accounts, newest first, with their roles
 *   tsx src/cli/operator.ts grant <account-id>   make an account an operator
 *   tsx src/cli/operator.ts revoke <account-id>  make an operator a tester again
 */
import { randomBytes } from "node:crypto";
import { loadEnv } from "../config/env.js";
import { createDb } from "../db/index.js";
import { inviteHash } from "../services/webauthn.js";

const env = loadEnv();
const db = createDb(env.DATABASE_URL, 2);
const [cmd, id] = process.argv.slice(2);

try {
  if (cmd === "invite") {
    const hours = Number(id ?? "48");
    if (!Number.isFinite(hours) || hours <= 0 || hours > 24 * 7) throw new Error("hours must be between 1 and 168");
    const token = randomBytes(32).toString("base64url");
    await db.insertInto("operator_invite").values({ token_sha256: inviteHash(token), expires_at: new Date(Date.now() + hours * 3600_000) }).execute();
    console.log(`One-time operator invite, valid ${hours} h:\n${env.PUBLIC_ORIGIN}/signup?role=tester&invite=${token}`);
  } else if (cmd === "list") {
    const rows = await db.selectFrom("account").select(["id", "role", "display_name", "created_at"]).orderBy("created_at", "desc").limit(30).execute();
    for (const r of rows) console.log(`${r.id}  ${r.role.padEnd(8)}  ${r.created_at.toISOString().slice(0, 16)}  ${r.display_name}`);
  } else if ((cmd === "grant" || cmd === "revoke") && id) {
    const account = await db.selectFrom("account").select(["id", "role", "display_name"]).where("id", "=", id).executeTakeFirst();
    if (!account) throw new Error(`no account ${id}`);
    if (cmd === "grant" && account.role === "builder") throw new Error("builder accounts own campaigns; promote a tester account or a fresh one");
    const role = cmd === "grant" ? "operator" : "tester";
    await db.updateTable("account").set({ role }).where("id", "=", id).execute();
    console.log(`${account.display_name}: ${account.role} -> ${role}`);
  } else {
    console.error("usage: operator.ts invite [hours] | list | grant <account-id> | revoke <account-id>");
    process.exitCode = 1;
  }
} finally {
  await db.destroy();
}
