import { describe, expect, it } from "vitest";
import { fullBrowserLink, inAppBrowser, osOf, passkeyRoute, type PasskeySupport } from "./browser";

const UA = {
  chromeWin: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36",
  edgeWin: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36 Edg/147.0.0.0",
  firefoxWin: "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:148.0) Gecko/20100101 Firefox/148.0",
  safariMac: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.4 Safari/605.1.15",
  safariIphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.4 Mobile/15E148 Safari/604.1",
  chromeIphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/147.0.0.0 Mobile/15E148 Safari/604.1",
  chromeAndroid: "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Mobile Safari/537.36",
  samsung: "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/28.0 Chrome/130.0.0.0 Mobile Safari/537.36",
  telegramAndroid: "Mozilla/5.0 (Linux; Android 15; Pixel 7 Build/AP4A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/140.0.0.0 Mobile Safari/537.36 Telegram-Android/12.1.0 (Google Pixel 7; Android 15; SDK 35; HIGH)",
  instagramIphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 380.0.0.28.84 (iPhone15,3; iOS 18_4; en_US)",
  xIphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Twitter for iPhone/11.0",
  plainWebviewIphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148",
  plainWebviewAndroid: "Mozilla/5.0 (Linux; Android 14; SM-S911B; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/140.0.0.0 Mobile Safari/537.36",
};
const app = (ua: string, hints = {}) => inAppBrowser(ua, osOf(ua), hints);
const base: PasskeySupport = { os: "windows", webauthn: true, platformAuthenticator: true, phone: true, prf: true, inApp: null };

describe("which browser is showing Proba", () => {
  it("never mistakes a full browser for an app's built-in one", () => {
    for (const ua of [UA.chromeWin, UA.edgeWin, UA.firefoxWin, UA.safariMac, UA.safariIphone, UA.chromeIphone, UA.chromeAndroid, UA.samsung]) expect(app(ua), ua).toBeNull();
  });

  it("recognises the apps Proba links are shared in, and web views it cannot name", () => {
    expect(app(UA.telegramAndroid)).toBe("Telegram");
    expect(app(UA.instagramIphone)).toBe("Instagram");
    expect(app(UA.xIphone)).toBe("X");
    expect(app(UA.plainWebviewIphone)).toBe("this app");
    expect(app(UA.plainWebviewAndroid)).toBe("this app");
    expect(app(UA.safariIphone, { telegram: true })).toBe("Telegram");
    expect(app(UA.chromeAndroid, { webviewBrand: true })).toBe("this app");
  });

  it("tells an iPad (which says it is a Mac) from a Mac", () => {
    expect(osOf(UA.safariMac, 0)).toBe("mac");
    expect(osOf(UA.safariMac, 5)).toBe("ios");
  });
});

describe("the route offered first", () => {
  it("leads with the phone only on a computer that has no unlock of its own and can show the QR code", () => {
    expect(passkeyRoute(base)).toBe("device");
    expect(passkeyRoute({ ...base, platformAuthenticator: null, phone: null })).toBe("device");
    expect(passkeyRoute({ ...base, platformAuthenticator: false })).toBe("phone");
    expect(passkeyRoute({ ...base, platformAuthenticator: false, phone: null })).toBe("phone");
    expect(passkeyRoute({ ...base, platformAuthenticator: false, phone: false })).toBe("device");
    expect(passkeyRoute({ ...base, os: "android", platformAuthenticator: false })).toBe("device");
  });

  it("sends an in-app browser out, and says when there are no passkeys at all", () => {
    expect(passkeyRoute({ ...base, inApp: "Telegram" })).toBe("in_app");
    expect(passkeyRoute({ ...base, inApp: "Telegram", webauthn: false })).toBe("in_app");
    expect(passkeyRoute({ ...base, webauthn: false })).toBe("none");
  });
});

describe("leaving an in-app browser", () => {
  const url = "https://testnet.proba.fyi/signup?role=tester&next=%2Fc%2Fshop%3Fjoin%3D1";
  it("opens the same page, with its destination, in Safari or Chrome", () => {
    expect(fullBrowserLink("ios", url)?.href).toBe(`x-safari-${url}`);
    const android = fullBrowserLink("android", url)!.href;
    expect(android).toMatch(/^intent:\/\/testnet\.proba\.fyi\/signup\?role=tester&next=%2Fc%2Fshop%3Fjoin%3D1#Intent;scheme=https;package=com\.android\.chrome;/);
    expect(android).toContain(`S.browser_fallback_url=${encodeURIComponent(url)};end`);
    expect(fullBrowserLink("windows", url)).toBeNull();
  });
});
