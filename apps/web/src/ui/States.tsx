import type { CSSProperties, ReactNode } from "react";
import { errorMessage } from "../api/errors";
import { Icon, type IconName } from "./Icon";

export function Skeleton({ w = "100%", h = 16, r, style }: { w?: number | string; h?: number | string; r?: number; style?: CSSProperties }) {
  return <span className="skeleton" aria-hidden="true" style={{ display: "block", width: w, height: h, borderRadius: r, ...style }} />;
}

/** A card-shaped placeholder with the same footprint as the content it stands in for. */
export function SkeletonCard({ lines = 3, height }: { lines?: number; height?: number }) {
  return (
    <div className="card card-pad" style={{ minHeight: height }} aria-hidden="true">
      <div className="stack stack-3">
        <Skeleton w="40%" h={20} />
        {Array.from({ length: lines }, (_, i) => (
          <Skeleton key={i} w={i === lines - 1 ? "70%" : "100%"} h={14} />
        ))}
      </div>
    </div>
  );
}

export function PageLoading({ label = "Loading" }: { label?: string }) {
  return (
    <div className="stack stack-4" role="status" aria-live="polite">
      <span className="visually-hidden">{label}</span>
      <Skeleton w={220} h={30} />
      <Skeleton w="60%" h={16} />
      <div className="grid-2" style={{ marginTop: 8 }}>
        <SkeletonCard lines={4} />
        <SkeletonCard lines={4} />
      </div>
    </div>
  );
}

export function EmptyState({ icon = "inbox", title, children, action }: { icon?: IconName; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="state">
      <div className="state-icon">
        <Icon name={icon} size={22} />
      </div>
      <h3>{title}</h3>
      {children ? <p>{children}</p> : null}
      {action}
    </div>
  );
}

export function ErrorState({ error, onRetry, title = "This did not load" }: { error: unknown; onRetry?: () => void; title?: string }) {
  return (
    <div className="state state-error" role="alert">
      <div className="state-icon">
        <Icon name="alert" size={22} />
      </div>
      <h3>{title}</h3>
      <p>{errorMessage(error)}</p>
      {onRetry ? (
        <button type="button" className="btn" onClick={onRetry}>
          <Icon name="refresh" size={16} />
          Try again
        </button>
      ) : null}
    </div>
  );
}

export function Banner({
  tone = "info",
  icon,
  title,
  children,
  actions,
}: {
  tone?: "info" | "warn" | "danger" | "success" | "neutral";
  icon?: IconName;
  title?: ReactNode;
  children?: ReactNode;
  actions?: ReactNode;
}) {
  const ic: IconName = icon ?? (tone === "danger" ? "alert" : tone === "success" ? "checkCircle" : tone === "warn" ? "alertCircle" : "info");
  return (
    <div className={`banner banner-${tone}`} role={tone === "danger" ? "alert" : "status"}>
      <Icon name={ic} size={18} />
      <div className="banner-body">
        {title ? <div className="banner-title">{title}</div> : null}
        {children ? <div>{children}</div> : null}
      </div>
      {actions ? <div className="banner-actions">{actions}</div> : null}
    </div>
  );
}
