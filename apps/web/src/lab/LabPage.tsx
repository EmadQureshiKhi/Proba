import { useEffect, useState } from "react";
import * as lab from "./killtest";

declare global {
  interface Window {
    probaLab?: typeof lab;
  }
}

/** Lab page for automated drills. Exposes the driver to Playwright and shows its log. */
export function LabPage() {
  const [lines, setLines] = useState<string[]>([]);
  useEffect(() => {
    window.probaLab = lab;
    const t = setInterval(() => setLines([...lab.logs()]), 500);
    return () => clearInterval(t);
  }, []);
  return (
    <main style={{ fontFamily: "ui-monospace, monospace", padding: 24 }}>
      <h1>Proba lab: Fiber kill test driver</h1>
      <p>Lab mode only. Driven by tests/e2e/killtest.ts.</p>
      <pre data-testid="lab-log">{lines.join("\n")}</pre>
    </main>
  );
}
