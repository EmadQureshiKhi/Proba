import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from "react";
import { Icon, type IconName } from "./Icon";

interface Toast {
  id: number;
  text: ReactNode;
  icon: IconName;
}

const Ctx = createContext<(text: ReactNode, icon?: IconName) => void>(() => undefined);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const next = useRef(1);
  const push = useCallback((text: ReactNode, icon: IconName = "checkCircle") => {
    const id = next.current++;
    // The same news twice in a row takes the place of the first.
    setToasts((t) => [...t.filter((x) => typeof text !== "string" || x.text !== text).slice(-2), { id, text, icon }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 4200);
  }, []);
  const value = useMemo(() => push, [push]);
  return (
    <Ctx.Provider value={value}>
      {children}
      <div className="toast-region" role="status" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className="toast">
            <Icon name={t.icon} size={18} />
            <div>{t.text}</div>
          </div>
        ))}
      </div>
    </Ctx.Provider>
  );
}

export function useToast() {
  return useContext(Ctx);
}
