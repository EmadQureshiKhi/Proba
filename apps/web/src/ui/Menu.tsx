import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router";
import { Icon, type IconName } from "./Icon";

export type MenuItem = { label: string; icon: IconName; to: string; danger?: boolean } | { label: string; icon: IconName; onSelect: () => void; danger?: boolean } | { note: ReactNode };

/**
 * A small actions menu behind a three-dot button. Arrow keys move between items, Escape or a click outside closes it
 * and returns focus to the button.
 */
export function Menu({ label, items, className = "" }: { label: string; items: MenuItem[]; className?: string }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const first = root.current?.querySelector<HTMLElement>("[role=menuitem]");
    first?.focus();
    const away = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);

  function onKey(e: React.KeyboardEvent) {
    if (e.key === "Escape") {
      e.preventDefault();
      setOpen(false);
      button.current?.focus();
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Home" && e.key !== "End") return;
    const all = [...(root.current?.querySelectorAll<HTMLElement>("[role=menuitem]") ?? [])];
    if (!all.length) return;
    e.preventDefault();
    const at = all.indexOf(document.activeElement as HTMLElement);
    const next = e.key === "Home" ? 0 : e.key === "End" ? all.length - 1 : (at + (e.key === "ArrowDown" ? 1 : -1) + all.length) % all.length;
    all[next]!.focus();
  }

  const close = () => setOpen(false);
  return (
    <div className={`actions-menu ${className}`} ref={root} onKeyDown={onKey}>
      <button ref={button} type="button" className="btn btn-ghost btn-sm icon-btn actions-menu-button" aria-label={label} aria-haspopup="menu" aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen((o) => !o)}>
        <Icon name="more" size={18} />
      </button>
      {open ? (
        <div className="actions-menu-pop" role="menu" id={id} aria-label={label}>
          {items.map((it, i) =>
            "note" in it ? (
              <p key={i} className="actions-menu-note xsmall muted" role="none">
                {it.note}
              </p>
            ) : "to" in it ? (
              <Link key={i} to={it.to} role="menuitem" className={`actions-menu-item${it.danger ? " actions-menu-item-danger" : ""}`} onClick={close}>
                <Icon name={it.icon} size={16} />
                {it.label}
              </Link>
            ) : (
              <button
                key={i}
                type="button"
                role="menuitem"
                className={`actions-menu-item${it.danger ? " actions-menu-item-danger" : ""}`}
                onClick={() => {
                  close();
                  it.onSelect();
                }}
              >
                <Icon name={it.icon} size={16} />
                {it.label}
              </button>
            ),
          )}
        </div>
      ) : null}
    </div>
  );
}
