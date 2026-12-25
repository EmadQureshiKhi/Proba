import { useEffect, type ReactNode } from "react";
import { Link, Navigate, useLocation } from "react-router";
import { useAuth } from "../auth/AuthProvider";
import { EmptyState, PageLoading } from "../ui/States";

type Role = "builder" | "tester" | "operator";

/** Signed-in gate, optionally for one role. Signed-out visitors go to sign-in and come back. */
export function RequireRole({ role, operators = false, children }: { role?: Role; /** Operators may open it too. */ operators?: boolean; children: ReactNode }) {
  const { status, me } = useAuth();
  const loc = useLocation();
  if (status === "loading") {
    return (
      <div className="page">
        <PageLoading />
      </div>
    );
  }
  if (status === "signed_out" || !me) {
    const next = encodeURIComponent(loc.pathname + loc.search);
    return <Navigate to={`/signin?next=${next}`} replace />;
  }
  if (role && me.account.role !== role && !(operators && me.account.role === "operator")) {
    const home = homeFor(me.account.role);
    return (
      <div className="page page-narrow">
        <EmptyState
          icon="lock"
          title={role === "builder" ? "This page is for builders" : role === "tester" ? "This page is for testers" : "This page is for Proba's operator"}
          action={
            <Link className="btn" to={home}>
              Go to your home
            </Link>
          }
        >
          You are signed in as a {me.account.role}. One account holds one role, so use a second browser profile to try the other side.
        </EmptyState>
      </div>
    );
  }
  return <>{children}</>;
}

export function homeFor(role: Role): string {
  return role === "builder" ? "/build" : role === "tester" ? "/overview" : "/ops";
}

export function useTitle(title: string | null | undefined): void {
  useEffect(() => {
    document.title = title ? `${title} · Proba` : "Proba: pay testers per verified step";
  }, [title]);
}
