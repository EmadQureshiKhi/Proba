import { Link } from "react-router";
import { useTitle } from "../app/guards";
import { PageHead } from "../ui/PageHead";
import { EmptyState } from "../ui/States";

export function NotFound() {
  useTitle("Not found");
  return (
    <div className="page page-narrow tp-page">
      <PageHead title="Page not found">The link may be old, or the campaign may have been removed by its builder.</PageHead>
      <div className="card">
        <EmptyState
          icon="search"
          title="We could not find that page"
          action={
            <Link className="btn" to="/">
              Back to Proba
            </Link>
          }
        >
          Check the address, or start again from Proba's home page.
        </EmptyState>
      </div>
    </div>
  );
}
