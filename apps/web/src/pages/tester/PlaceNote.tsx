import type { LostPlaceDto, PublicCampaignDto } from "@proba/shared";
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

/** Why a place went to somebody else. `final`: there is no coming back to this Play run. */
export function lostText(l: Pick<LostPlaceDto, "final">): string {
  if (l.final === "refused") return "Your first step was not approved, and the days in the test start with it, so the place is open to somebody else.";
  return l.final ? "Nothing was handed in for three days, and Google counts days in a row, so the next tester starts afresh. What you handed in is still decided and paid." : "Nothing was handed in for too long, so the next tester took it.";
}
