/**
 * "Your app confirms it": the app's own server tells Proba that a tester finished a step. The message is signed with a
 * key only the campaign's builder and Proba have, so nobody else can confirm a step.
 */
import { z } from "zod";
import type { ProofConfig, ProofOf } from "./custom.js";

/** `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>" with the campaign's key>` */
export const CONFIRM_HEADER = "proba-signature";
/** How far the app's clock may be from Proba's, which is also how long a copied message could be replayed. */
export const CONFIRM_TOLERANCE_S = 300;
/** The code for trying the connection. It has zeros, which a tester's code never has. */
export const APP_TEST_CODE = "TEST00";
/** Calls Proba keeps to show the builder. */
export const APP_CALLS_KEPT = 10;

/** What the app calls the thing the tester did. */
export const EventName = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9][a-z0-9_.-]{0,39}$/, "Use letters, digits, dots, dashes or underscores, for example level_3.");

export const AppConfirmBody = z.object({
  /** The tester's one-time code, from ?proba= in the address or typed into the app. */
  code: z.string().trim().min(1).max(20),
  event: EventName,
  /** Anything the builder wants to see beside it in their review queue. */
  note: z.string().trim().max(200).optional(),
});
export type AppConfirmBody = z.infer<typeof AppConfirmBody>;

/**
 * confirmed: counted. already_confirmed: this code or this step was confirmed before, nothing changed. early: the tester
 * has not started that step yet, and it counts the moment they do. late: their time had run out, and it counts when they
 * start again. test_received: the test code arrived, signed right.
 */
export type AppConfirmStatus = "confirmed" | "already_confirmed" | "early" | "late" | "test_received";
export interface AppConfirmDto {
  status: AppConfirmStatus;
  message: string;
}

/** One confirmation, as the tester's page needs it to compute the evidence hash. */
export interface ConfirmationDto {
  event: string;
  /** When the app signed it. */
  at: string;
  signature: string;
}

export interface AppCallDto {
  at: string;
  ok: boolean;
  result: string;
  message: string;
  code: string | null;
  event: string | null;
}
export interface AppLinkDto {
  /** Where the app sends its confirmations. */
  url: string;
  keyMadeAt: string | null;
  events: Array<{ event: string; stepTitle: string; testedAt: string | null }>;
  calls: AppCallDto[];
}

export const AppKeyBody = z.object({ replace: z.boolean().default(false) });
export interface AppKeyDto {
  key: string;
}

export const confirmProof = (proofs: ProofConfig[] | null | undefined): ProofOf<"confirm"> | undefined => proofs?.find((p): p is ProofOf<"confirm"> => p.type === "confirm");

/** The app's word is all this step asks for: the tester hands in nothing, and Proba finishes the step without them. */
export const appFinishes = (proofs: ProofConfig[] | null | undefined): boolean => proofs?.length === 1 && proofs[0]!.type === "confirm";

export interface EventStep {
  title: string;
  event: string;
}
/** The events a campaign's steps wait for, in step order. */
export function campaignEvents(steps: Array<{ title: string; proofs?: ProofConfig[] | null }>): EventStep[] {
  return steps.flatMap((s) => {
    const p = confirmProof(s.proofs);
    return p ? [{ title: s.title, event: p.event }] : [];
  });
}

// ---------- Code to paste ----------

export const SNIPPETS = ["node", "python", "shell"] as const;
export type Snippet = (typeof SNIPPETS)[number];
export const SNIPPET_LABELS: Record<Snippet, string> = { node: "Node.js", python: "Python", shell: "Terminal" };

/** Working code for the app's server, without the key: that belongs in an environment variable. */
export function confirmSnippet(lang: Snippet, url: string, event: string): string {
  switch (lang) {
    case "node":
      return `import { createHmac } from "node:crypto";

// Call this on your server when the tester has done it.
// code: the value of ?proba= in the address they opened your app with.
export async function confirmOnProba(code, event) {
  const body = JSON.stringify({ code, event });
  const time = Math.floor(Date.now() / 1000);
  const signature = createHmac("sha256", process.env.PROBA_APP_KEY)
    .update(\`\${time}.\${body}\`)
    .digest("hex");
  const res = await fetch("${url}", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "${CONFIRM_HEADER}": \`t=\${time},v1=\${signature}\`,
    },
    body,
  });
  return res.json(); // { status: "confirmed", message: "..." }
}

// await confirmOnProba(code, "${event}");`;
    case "python":
      return `import hashlib, hmac, json, os, time, urllib.request

# Call this on your server when the tester has done it.
# code: the value of ?proba= in the address they opened your app with.
def confirm_on_proba(code, event):
    body = json.dumps({"code": code, "event": event})
    now = int(time.time())
    signature = hmac.new(
        os.environ["PROBA_APP_KEY"].encode(), f"{now}.{body}".encode(), hashlib.sha256
    ).hexdigest()
    request = urllib.request.Request(
        "${url}",
        data=body.encode(),
        headers={
            "content-type": "application/json",
            "${CONFIRM_HEADER}": f"t={now},v1={signature}",
        },
    )
    with urllib.request.urlopen(request) as response:
        return json.load(response)  # {"status": "confirmed", "message": "..."}

# confirm_on_proba(code, "${event}")`;
    case "shell":
      return `BODY='{"code":"${APP_TEST_CODE}","event":"${event}"}'
TIME=$(date +%s)
SIGNATURE=$(printf '%s.%s' "$TIME" "$BODY" | openssl dgst -sha256 -hmac "$PROBA_APP_KEY" -hex | sed 's/^.*= *//')
curl -sS "${url}" \\
  -H "content-type: application/json" \\
  -H "${CONFIRM_HEADER}: t=$TIME,v1=$SIGNATURE" \\
  -d "$BODY"`;
  }
}
