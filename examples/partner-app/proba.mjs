import { createHmac } from "node:crypto";

/**
 * Tell Proba that a tester did something. Call it on the server only: the key spends the campaign's budget.
 * code: the value of ?proba= in the address the tester opened the app with. event: the name set in the campaign's step.
 */
export async function confirmOnProba(code, event, note) {
  const body = JSON.stringify({ code, event, ...(note ? { note } : {}) });
  // A dropped connection or a busy server is worth another try. Sending the same thing twice is harmless.
  for (let attempt = 1; ; attempt++) {
    const time = Math.floor(Date.now() / 1000);
    const signature = createHmac("sha256", process.env.PROBA_APP_KEY).update(`${time}.${body}`).digest("hex");
    let res;
    try {
      res = await fetch(process.env.PROBA_CONFIRM_URL, {
        method: "POST",
        headers: { "content-type": "application/json", "proba-signature": `t=${time},v1=${signature}` },
        body,
        signal: AbortSignal.timeout(10_000),
      });
    } catch (err) {
      if (attempt >= 4) return { error: { code: "unreachable", message: String(err) } };
    }
    if (res && res.status !== 429 && res.status < 500) return res.json();
    if (res && attempt >= 4) return { error: { code: "busy", message: `Proba answered ${res.status}` } };
    await new Promise((resolve) => setTimeout(resolve, 500 * 4 ** attempt));
  }
}
