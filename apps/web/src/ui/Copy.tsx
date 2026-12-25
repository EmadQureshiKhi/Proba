import { useEffect, useRef, useState } from "react";
import { shortHash } from "../lib/format";
import { Icon } from "./Icon";

export async function writeClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Fallback for browsers that block the async clipboard.
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  }
}

export function useCopy(): [boolean, (text: string) => void] {
  const [copied, setCopied] = useState(false);
  const t = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (t.current) clearTimeout(t.current);
  }, []);
  return [
    copied,
    (text: string) => {
      void writeClipboard(text).then((ok) => {
        if (!ok) return;
        setCopied(true);
        if (t.current) clearTimeout(t.current);
        t.current = setTimeout(() => setCopied(false), 1600);
      });
    },
  ];
}

export function CopyButton({ value, label }: { value: string; label: string }) {
  const [copied, copy] = useCopy();
  return (
    <button type="button" className={`copy-btn${copied ? " copied" : ""}`} onClick={() => copy(value)} aria-label={copied ? `${label} copied` : `Copy ${label}`} title={copied ? "Copied" : `Copy ${label}`}>
      <Icon name={copied ? "check" : "copy"} size={16} />
      <span className="visually-hidden" aria-live="polite">
        {copied ? "Copied" : ""}
      </span>
    </button>
  );
}

/** A shortened hash with a copy button; the full value is in the title and copied on click. */
export function Hash({ value, label = "hash", keep = 6 }: { value: string | null | undefined; label?: string; keep?: number }) {
  if (!value) return <span className="muted">-</span>;
  return (
    <span className="hash">
      <span className="hash-text" title={value}>
        {shortHash(value, keep)}
      </span>
      <CopyButton value={value} label={label} />
    </span>
  );
}

/** The whole hash, wrapped, for receipts where every character matters. */
export function HashFull({ value, label = "hash" }: { value: string | null | undefined; label?: string }) {
  if (!value) return <span className="muted">-</span>;
  return (
    <span className="row row-nowrap" style={{ alignItems: "flex-start", gap: 4 }}>
      <span className="hash-full grow">{value}</span>
      <CopyButton value={value} label={label} />
    </span>
  );
}
