/**
 * Browser notifications in this browser: whether they can work, and turning them on and off. A subscription belongs to
 * one account, the one that turned it on here last.
 */
import { push as api } from "../api/endpoints";
import { ApiCallError } from "../api/client";

/**
 * unavailable: this server sends none. unsupported: this browser takes none. apple_mobile: iPhone and iPad browsers take
 * none from a web page. denied: the user said no to the browser before, and only they can change that.
 */
export type ReminderState = "unavailable" | "unsupported" | "apple_mobile" | "denied" | "off" | "on";

/** Which account the subscription of this browser is for. */
const FOR = "proba.reminders.for";

export function supported(nav: Pick<Navigator, "userAgent" | "platform" | "maxTouchPoints"> = navigator, has = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window): "yes" | "apple_mobile" | "no" {
  if (has) return "yes";
  // An iPad says it is a Mac, but no Mac has a touch screen.
  return /iPhone|iPad|iPod/.test(nav.userAgent) || (nav.platform === "MacIntel" && nav.maxTouchPoints > 1) ? "apple_mobile" : "no";
}

const registration = () => navigator.serviceWorker.getRegistration("/");
const subscription = async () => (await (await registration())?.pushManager.getSubscription()) ?? null;

function owner(): string | null {
  try {
    return localStorage.getItem(FOR);
  } catch {
    return null;
  }
}
function setOwner(accountId: string | null): void {
  try {
    if (accountId) localStorage.setItem(FOR, accountId);
    else localStorage.removeItem(FOR);
  } catch {
    // Without storage it is asked for again after the next visit.
  }
}

let key: Promise<string | null> | null = null;
/** The server's public key, asked for once. A failed request is asked again next time. */
function serverKey(): Promise<string | null> {
  key ??= api.key().then(
    (r) => r.key,
    (err: unknown) => {
      key = null;
      throw err;
    },
  );
  return key;
}

export async function reminderState(accountId: string): Promise<ReminderState> {
  if (!(await serverKey().catch(() => null))) return "unavailable";
  const can = supported();
  if (can !== "yes") return can === "no" ? "unsupported" : "apple_mobile";
  if (Notification.permission === "denied") return "denied";
  return Notification.permission === "granted" && owner() === accountId && (await subscription()) ? "on" : "off";
}

function sameKey(sub: PushSubscription, wanted: string): boolean {
  const k = sub.options.applicationServerKey;
  return !k || btoa(String.fromCharCode(...new Uint8Array(k))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") === wanted;
}

async function connect(accountId: string): Promise<void> {
  const applicationServerKey = await serverKey();
  if (!applicationServerKey) throw new ApiCallError(503, "push_unavailable", "Proba sends no reminders here.");
  await navigator.serviceWorker.register("/sw.js", { scope: "/" });
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  // Made with an older key of the server, it would never receive anything.
  if (sub && !sameKey(sub, applicationServerKey)) {
    await sub.unsubscribe();
    sub = null;
  }
  sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });
  const { endpoint, keys } = sub.toJSON();
  await api.subscribe({ endpoint: endpoint!, keys: { p256dh: keys!.p256dh!, auth: keys!.auth! } });
  setOwner(accountId);
}

/** Ask the browser, then connect. Call it from a click: browsers show the question only then. */
export async function turnOn(accountId: string): Promise<ReminderState> {
  const answer = await Notification.requestPermission();
  if (answer !== "granted") return answer === "denied" ? "denied" : "off";
  await connect(accountId);
  return "on";
}

export async function turnOff(): Promise<void> {
  setOwner(null);
  if (supported() !== "yes") return;
  const sub = await subscription();
  if (!sub) return;
  // The server forgets it as well; where that fails, it finds out with the next message.
  await Promise.all([api.unsubscribe(sub.endpoint).catch(() => undefined), sub.unsubscribe()]);
}

/** Once per visit: browsers drop or change a subscription without a word, so it is handed over again. */
export async function keepOn(accountId: string): Promise<void> {
  if (supported() !== "yes" || owner() !== accountId || Notification.permission !== "granted") return;
  await connect(accountId).catch(() => undefined);
}

/** What went wrong while turning them on, in words that help. */
export function reminderError(err: unknown, brave = "brave" in navigator): string {
  if (err instanceof ApiCallError) return err.message;
  if (brave) return 'Brave needs one setting for this: open brave://settings/privacy, turn on "Use Google services for push messaging", and try again.';
  return "Your browser's notification service did not answer. Check your connection, or try again in a normal (not private) window.";
}
