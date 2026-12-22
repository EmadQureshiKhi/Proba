/**
 * What this browser can do with passkeys, worked out before the user clicks, so the screen leads with the route that
 * works here: a passkey on this device, one on the user's phone, or this page opened in a full browser.
 *
 * Links to Proba are shared in Telegram, X and Instagram, which open them in their own small browser. Passkeys are
 * usually off there, so those users are sent to Safari or Chrome first.
 */
export type Os = "ios" | "android" | "windows" | "mac" | "other";

export interface PasskeySupport {
  os: Os;
  webauthn: boolean;
  /** This device can hold a passkey behind a fingerprint, face or screen lock; null when the browser does not say. */
  platformAuthenticator: boolean | null;
  /** The browser can ask a phone for the passkey (QR code); null when it does not say. */
  phone: boolean | null;
  /** The browser can derive keys from a passkey (WebAuthn PRF); null when it does not say. */
  prf: boolean | null;
  /** The app whose built-in browser this is, e.g. "Telegram"; null in a full browser. */
  inApp: string | null;
}

/** in_app: open a full browser. none: no passkeys at all. phone: lead with the QR code. device: the usual way. */
export type PasskeyRoute = "in_app" | "none" | "phone" | "device";

const APPS: Array<[RegExp, string]> = [
  [/Telegram/i, "Telegram"],
  [/Instagram/i, "Instagram"],
  [/FBAN|FBAV|FB_IAB/, "Facebook"],
  [/Twitter/i, "X"],
  [/LinkedInApp/i, "LinkedIn"],
  [/musical_ly|BytedanceWebview|TikTok/i, "TikTok"],
  [/Snapchat/i, "Snapchat"],
  [/MicroMessenger/i, "WeChat"],
  [/\bLine\//, "LINE"],
  [/Discord\//i, "Discord"],
  [/Slack/i, "Slack"],
  [/\bGSA\//, "the Google app"],
];

export function osOf(ua: string, touchPoints = 0): Os {
  if (/Android/i.test(ua)) return "android";
  if (/iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && touchPoints > 1)) return "ios";
  if (/Windows/i.test(ua)) return "windows";
  if (/Macintosh|Mac OS X/.test(ua)) return "mac";
  return "other";
}

/** This page is open on a phone or tablet, so "use my phone" is no way out here. */
export const onHandheld = (): boolean => ["ios", "android"].includes(osOf(navigator.userAgent, navigator.maxTouchPoints));

/** The app whose built-in browser is showing this page, or null. "this app" when it is one we cannot name. */
export function inAppBrowser(ua: string, os: Os, hints: { telegram?: boolean; webviewBrand?: boolean } = {}): string | null {
  if (hints.telegram) return "Telegram";
  for (const [re, name] of APPS) if (re.test(ua)) return name;
  if (os === "android" && (hints.webviewBrand || /; wv\)/.test(ua))) return "this app";
  // Every full browser on iOS (Safari, Chrome, Firefox, Edge) says "Safari/"; an app's web view does not.
  if (os === "ios" && /AppleWebKit/.test(ua) && !/Safari\//.test(ua)) return "this app";
  return null;
}

export function passkeyRoute(s: PasskeySupport): PasskeyRoute {
  if (s.inApp) return "in_app";
  if (!s.webauthn) return "none";
  const handheld = s.os === "ios" || s.os === "android";
  if (s.platformAuthenticator === false && s.phone !== false && !handheld) return "phone";
  return "device";
}

/** Link that leaves an in-app browser: Safari on iOS 17 and later, Chrome on Android. Null elsewhere. */
export function fullBrowserLink(os: Os, url: string): { href: string; label: string } | null {
  const u = new URL(url);
  if (os === "ios") return { href: `x-safari-${u.href}`, label: "Open in Safari" };
  if (os === "android") {
    const fallback = encodeURIComponent(u.href);
    return { href: `intent://${u.host}${u.pathname}${u.search}#Intent;scheme=${u.protocol.replace(":", "")};package=com.android.chrome;S.browser_fallback_url=${fallback};end`, label: "Open in Chrome" };
  }
  return null;
}

type Capabilities = Record<string, boolean | undefined>;
type WithCapabilities = typeof PublicKeyCredential & { getClientCapabilities?: () => Promise<Capabilities> };

export async function passkeySupport(): Promise<PasskeySupport> {
  const ua = navigator.userAgent;
  const os = osOf(ua, navigator.maxTouchPoints);
  const w = window as unknown as Record<string, unknown>;
  const brands = (navigator as { userAgentData?: { brands?: Array<{ brand: string }> } }).userAgentData?.brands ?? [];
  const inApp = inAppBrowser(ua, os, {
    telegram: Boolean(w.TelegramWebviewProxy ?? w.TelegramWebview),
    webviewBrand: brands.some((b) => b.brand === "Android WebView"),
  });
  const webauthn = "PublicKeyCredential" in window && window.isSecureContext;
  const s: PasskeySupport = { os, webauthn, platformAuthenticator: null, phone: null, prf: null, inApp };
  if (!webauthn) return s;
  const pkc = PublicKeyCredential as WithCapabilities;
  const caps = await pkc.getClientCapabilities?.().catch(() => null);
  s.phone = caps?.hybridTransport ?? null;
  s.prf = caps?.["extension:prf"] ?? null;
  s.platformAuthenticator = caps?.userVerifyingPlatformAuthenticator ?? (await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable().catch(() => null));
  return s;
}
