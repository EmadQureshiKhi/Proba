/**
 * The demo site's bar (VITE_PROBA_DEMO=1 only, inside the mock layer): says the data is sample data, switches between
 * the builder, tester, operator and signed-out views, and links to the live site.
 */
const VIEWS: Array<[string, string, string]> = [
  ["builder", "Builder", "/build"],
  ["tester", "Tester", "/overview"],
  ["operator", "Operator", "/ops"],
  ["guest", "Visitor", "/"],
];

const CSS = `
.demo-bar{position:fixed;z-index:80;left:50%;bottom:16px;transform:translateX(-50%);display:flex;align-items:center;gap:6px;
padding:6px 6px 6px 14px;border-radius:999px;background:#121110;color:#f4f1ea;font:500 13px/1.2 "Geist",system-ui,sans-serif;
box-shadow:0 12px 40px -12px rgba(0,0,0,.55);max-width:calc(100vw - 16px);overflow-x:auto;scrollbar-width:none}
.demo-bar b{color:#ff7a45;font-weight:600;white-space:nowrap;margin-right:4px}
.demo-bar .demo-note{white-space:nowrap;opacity:.75}
body:has(.sidebar) .demo-bar{left:calc(50% + 132px)}
.demo-bar a{color:inherit;text-decoration:none;white-space:nowrap;padding:7px 12px;border-radius:999px}
.demo-bar a:hover{background:rgba(255,255,255,.1)}
.demo-bar a[aria-current="true"]{background:#ff5a1f;color:#121110}
.demo-bar .demo-live{border:1px solid rgba(255,255,255,.25);margin-left:4px}
.demo-bar a:focus-visible{outline:2px solid #ff7a45;outline-offset:2px}
body{padding-bottom:72px}
@media (max-width:720px){.demo-bar{bottom:84px}.demo-bar .demo-note{display:none}}`;

export function mountDemoBar(currentView: string | null, liveUrl: string): void {
  const style = document.createElement("style");
  style.textContent = CSS;
  document.head.appendChild(style);
  const bar = document.createElement("nav");
  bar.className = "demo-bar";
  bar.setAttribute("aria-label", "Demo views");
  const label = document.createElement("b");
  label.textContent = "Sample data";
  const note = document.createElement("span");
  note.className = "demo-note";
  note.textContent = "View as";
  bar.append(label, note);
  for (const [as, text, path] of VIEWS) {
    const a = document.createElement("a");
    a.href = `${path}?mock-as=${as}`;
    a.textContent = text;
    if (as === currentView) a.setAttribute("aria-current", "true");
    bar.append(a);
  }
  if (liveUrl) {
    const live = document.createElement("a");
    live.href = liveUrl;
    live.className = "demo-live";
    live.textContent = "Live site";
    bar.append(live);
  }
  document.body.appendChild(bar);
}
