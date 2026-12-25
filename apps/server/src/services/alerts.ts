/**
 * What an operator has to know. One row per kind is open at a time: it is written when something goes wrong, brought up to
 * date while it lasts, and closed by whoever finds that all is well again. `reminders.ts` tells the operators.
 */
import type { Db } from "../db/index.js";

/** Open, update or (with null) close the alert of this kind. True when it was opened just now. */
export async function setAlert(db: Db, kind: string, message: string | null, data: object = {}): Promise<boolean> {
  const open = await db.selectFrom("ops_alert").select(["id", "message"]).where("kind", "=", kind).where("resolved_at", "is", null).orderBy("created_at", "desc").executeTakeFirst();
  if (message === null) {
    if (open) await db.updateTable("ops_alert").set({ resolved_at: new Date() }).where("kind", "=", kind).where("resolved_at", "is", null).execute();
    return false;
  }
  if (open) {
    if (open.message !== message) await db.updateTable("ops_alert").set({ message, data: JSON.stringify(data) }).where("id", "=", open.id).execute();
    return false;
  }
  await db.insertInto("ops_alert").values({ kind, message, data: JSON.stringify(data) }).execute();
  return true;
}
