import type { ReactNode } from "react";
import { useLocation } from "react-router";
import { groupOf } from "../app/nav";
import { useShellData } from "../app/shell-context";

/**
 * A page's header: the numbered sidebar group it belongs to, the title, one line on what the page is for, and
 * the page's actions. `eyebrow` replaces the group label (for pages outside the sidebar, or a campaign's name).
 */
export function PageHead({ title, eyebrow, actions, children, titleClass }: { title: ReactNode; eyebrow?: ReactNode; actions?: ReactNode; children?: ReactNode; titleClass?: string }) {
  const { groups } = useShellData();
  const { pathname } = useLocation();
  const group = groupOf(pathname, groups);
  return (
    <div className="page-head">
      <div className="page-head-text">
        {eyebrow || group ? (
          <p className="page-eyebrow caps">
            {group ? <span className="num">{group.n}</span> : null}
            {group ? <span className="rule" aria-hidden="true" /> : null}
            <span>{eyebrow ?? group?.label}</span>
          </p>
        ) : null}
        <h1 className={titleClass}>{title}</h1>
        {children ? <div className="page-lede">{children}</div> : null}
      </div>
      {actions ? <div className="page-head-actions">{actions}</div> : null}
    </div>
  );
}
