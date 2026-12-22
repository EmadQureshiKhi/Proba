/**
 * Display formatters. Amounts arrive as decimal shannon strings; conversion uses @proba/shared money helpers,
 * so the web app and the server agree on rounding.
 */
import { shannonsToCkb, shannonsToUsd, usdToShannons } from "@proba/shared";

export type Shannons = string | bigint;

export function toBig(v: Shannons | null | undefined): bigint {
  if (v === null || v === undefined || v === "") return 0n;
  return typeof v === "bigint" ? v : BigInt(v);
}

const usdFmt = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** "$1,234.50". Sub-cent positive values show as "<$0.01" rather than a misleading "$0.00". */
export function fmtUsd(usd: number): string {
  if (usd > 0 && usd < 0.005) return "<$0.01";
  return usdFmt.format(Math.abs(usd) < 0.005 ? 0 : usd);
}

export function usdOf(shannons: Shannons, rate: number): number {
  return shannonsToUsd(toBig(shannons), rate);
}

/** "815" or "815.5" (trailing zeros trimmed, thousands separated). */
export function fmtCkb(shannons: Shannons): string {
  const s = shannonsToCkb(toBig(shannons), 2);
  return s.replace(/\.00$/, "").replace(/(\.\d)0$/, "$1");
}

export function fmtUsdFromShannons(shannons: Shannons, rate: number): string {
  return fmtUsd(usdOf(shannons, rate));
}

/** Shannons a dollar price buys at a frozen rate, as a display string of CKB. */
export function ckbForUsd(usd: number, rate: number): string {
  if (!(usd >= 0) || !(rate > 0)) return "0";
  return fmtCkb(usdToShannons(usd, rate));
}

/** Timer style: "0:07", "1:05", "1:02:03". */
export function fmtTimer(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mm = h > 0 ? String(m).padStart(2, "0") : String(m);
  return `${h > 0 ? `${h}:` : ""}${mm}:${String(sec).padStart(2, "0")}`;
}

/** Spoken style: "45 s", "1 min 5 s", "5 min". */
export function fmtDuration(totalSeconds: number): string {
  const s = Math.max(0, Math.round(totalSeconds));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  const rest = s % 60;
  if (m < 60) return rest ? `${m} min ${rest} s` : `${m} min`;
  const h = Math.floor(m / 60);
  const mr = m % 60;
  return mr ? `${h} h ${mr} min` : `${h} h`;
}

/** Sub-minute precision for payout latency: "0.8 s", "1.2 s", "14 s", "2 min 5 s". */
export function fmtLatency(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "-";
  if (seconds < 10) return `${seconds.toFixed(1)} s`;
  return fmtDuration(seconds);
}

export function secondsBetween(fromIso: string | null | undefined, toIso: string | null | undefined): number | null {
  if (!fromIso || !toIso) return null;
  const a = Date.parse(fromIso);
  const b = Date.parse(toIso);
  if (Number.isNaN(a) || Number.isNaN(b)) return null;
  return Math.max(0, (b - a) / 1000);
}

// Day and clock are put together here: asked for both at once, Safari writes "22 Dec at 18:01" and other browsers "22 Dec, 18:01".
const dayFmt = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" });
const clockFmt = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" });
const secondsFmt = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const dFmt = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric" });

/** "13 Dec, 14:05:22" in the viewer's time zone. */
export function fmtDateTime(iso: string | null | undefined): string {
  if (!iso) return "-";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "-" : `${dayFmt.format(d)}, ${secondsFmt.format(d)}`;
}

/** "26 Dec, 14:05": a moment to plan around, where seconds would only be noise. */
export function fmtWhen(iso: string): string {
  return `${dayFmt.format(new Date(iso))}, ${fmtClock(iso)}`;
}

/** "14:05": for something that is over within hours. */
export function fmtClock(iso: string): string {
  return clockFmt.format(new Date(iso));
}

export function fmtDate(iso: string | null | undefined): string {
  if (!iso) return "-";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "-" : dFmt.format(d);
}

/** "just now", "3 min ago", "2 h ago", "in 5 min". */
export function fmtRelative(iso: string | null | undefined, now: number = Date.now()): string {
  if (!iso) return "-";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "-";
  const diff = Math.round((t - now) / 1000);
  const abs = Math.abs(diff);
  if (abs < 10) return "just now";
  let text: string;
  if (abs < 60) text = `${abs} s`;
  else if (abs < 3600) text = `${Math.round(abs / 60)} min`;
  else if (abs < 86400) text = `${Math.round(abs / 3600)} h`;
  else text = `${Math.round(abs / 86400)} d`;
  return diff < 0 ? `${text} ago` : `in ${text}`;
}

/** "0x3f9a1c…8b21": keeps both ends so two hashes can be told apart at a glance. */
export function shortHash(h: string | null | undefined, keep = 6): string {
  if (!h) return "-";
  const prefix = h.startsWith("0x") ? "0x" : "";
  const body = prefix ? h.slice(2) : h;
  if (body.length <= keep * 2 + 1) return h;
  return `${prefix}${body.slice(0, keep)}…${body.slice(-keep)}`;
}

/**
 * Demo clock: a campaign with clockSpeed 3600 runs one real second as one hour.
 * Converts real seconds to the hours shown on the labelled demo clock.
 */
export function demoHours(realSeconds: number, clockSpeed: number): number {
  return (realSeconds * Math.max(1, clockSpeed)) / 3600;
}

/** "1 s = 1 h" for clockSpeed 3600; "1 s = 1 min" for 60. */
export function clockLabel(clockSpeed: number): string {
  if (clockSpeed >= 3600 && clockSpeed % 3600 === 0) {
    const h = clockSpeed / 3600;
    return `1 s = ${h} h`;
  }
  if (clockSpeed >= 60 && clockSpeed % 60 === 0) return `1 s = ${clockSpeed / 60} min`;
  return `${clockSpeed}x`;
}

/** Hours for a step's auto-approval timeout, e.g. 172800 s -> "48 h". */
export function hoursLabel(seconds: number): string {
  return `${Math.round(seconds / 3600)} h`;
}

let regionNames: Intl.DisplayNames | null = null;
export function countryName(code: string | null | undefined): string {
  if (!code) return "Not given";
  try {
    regionNames ??= new Intl.DisplayNames(["en"], { type: "region" });
    return regionNames.of(code.toUpperCase()) ?? code;
  } catch {
    return code;
  }
}

/** Regional indicator emoji for an ISO 3166 alpha-2 code. */
export function countryFlag(code: string | null | undefined): string {
  if (!code || !/^[A-Za-z]{2}$/.test(code)) return "";
  const base = 0x1f1e6;
  const up = code.toUpperCase();
  return String.fromCodePoint(base + up.charCodeAt(0) - 65, base + up.charCodeAt(1) - 65);
}

/** Two-letter region codes the browser can name, sorted by name; computed once. */
let countryList: Array<{ code: string; name: string }> | null = null;
export function allCountries(): Array<{ code: string; name: string }> {
  if (countryList) return countryList;
  const out: Array<{ code: string; name: string }> = [];
  try {
    const dn = new Intl.DisplayNames(["en"], { type: "region", fallback: "none" });
    const skip = new Set(["EU", "EZ", "UN", "ZZ", "XA", "XB", "QO", "AA", "XK"]);
    for (let a = 65; a <= 90; a++) {
      for (let b = 65; b <= 90; b++) {
        const code = String.fromCharCode(a, b);
        if (skip.has(code)) continue;
        const name = dn.of(code);
        if (name && name !== code && !/unknown/i.test(name)) out.push({ code, name });
      }
    }
  } catch {
    // Older browsers: no list; the field stays optional.
  }
  out.sort((x, y) => x.name.localeCompare(y.name));
  countryList = out;
  return out;
}

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const first = parts[0]?.[0] ?? "?";
  const second = parts.length > 1 ? (parts[parts.length - 1]?.[0] ?? "") : "";
  return (first + second).toUpperCase();
}

/** Occurrence keys: "once", "n2" (second of a repeatable step), "d4" (campaign day 4), or a bug id (reproductions). */
export function occurrenceLabel(key: string): string {
  if (key === "once") return "";
  const day = /^d(?:ay-)?(\d+)$/.exec(key);
  if (day) return `Day ${day[1]}`;
  const nth = /^n(\d+)$/.exec(key);
  if (nth) return `#${nth[1]}`;
  if (/^[0-9a-f-]{36}$/i.test(key)) return "Reproduction";
  return key;
}

/** Ends a status line with a full stop so it can be followed by another sentence. */
export function sentence(s: string): string {
  const t = s.trim();
  return /[.!?]$/.test(t) ? t : `${t}.`;
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}
