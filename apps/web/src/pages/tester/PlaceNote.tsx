import type { PublicCampaignDto } from "@proba/shared";
import { fmtWhen } from "../../lib/format";
import { Icon } from "../../ui/Icon";

/** Until when an unused place is kept, or that the builder takes no new steps from this tester. */
export function PlaceNote({ c }: { c: PublicCampaignDto }) {
  if (c.place?.state === "blocked") {
    return (
      <p className="small ink-2 place-note">
        <Icon name="users" size={15} />
        <span>{c.builderName} takes no new steps from you. What you handed in is still decided and paid.</span>
      </p>
    );
  }
  const until = c.place?.keptUntil;
  if (!until || c.status !== "live" || c.pause) return null;
  return (
    <p className="small ink-2 place-note">
      <Icon name="clock" size={15} />
      <span>{Date.parse(until) > Date.now() ? `Your place is kept until ${fmtWhen(until)}. Start a step to keep it.` : "Somebody else can take your place now. Start a step to keep it."}</span>
    </p>
  );
}
