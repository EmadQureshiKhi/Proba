import { isPlayRun, type PublicCampaignDto, type StepDto } from "@proba/shared";
import { useState } from "react";
import { tester } from "../../api/endpoints";
import { errorCode, errorMessage } from "../../api/errors";
import { plural } from "../../lib/format";
import { Dialog } from "../../ui/Dialog";
import { Icon } from "../../ui/Icon";
import { useToast } from "../../ui/Toast";

/** Whether a step can be started again after it is stopped, which decides if stopping is a good idea. */
export function startAgain(c: Pick<PublicCampaignDto, "status" | "pause" | "place" | "builderName" | "closesAt" | "template" | "demo">, step: Pick<StepDto, "daily" | "kind">, startsLeft: number | undefined, now = Date.now()): string {
  const daily = step.daily || step.kind === "daily_open";
  const over = c.status !== "live" || (c.closesAt && Date.parse(c.closesAt) <= now && !isPlayRun(c));
  if (over) return "The campaign has ended, so you cannot start it again.";
  // Daily steps they began go on for a tester the builder blocked.
  if (c.place?.state === "blocked" && !daily) return `${c.builderName} takes no new steps from you, so you cannot start it again.`;
  if (startsLeft === 0) return daily ? "You started it as often as a day allows, so you cannot start it again today." : "You started it as often as a step allows, so you have to wait up to a day before you can start it again.";
  const times = startsLeft === undefined ? "" : ` ${plural(startsLeft, "more time")}`;
  return c.pause ? `You can start it again${times} when the campaign goes on.` : `You can start it again${times}.`;
}

/** Giving a running step back, so its pay is free for others and it no longer counts as one of the tester's running steps. */
export function StopStep({ claimId, again, started, onStopped }: { claimId: string; again: string; started: boolean; onStopped: () => Promise<void> }) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const toast = useToast();

  async function stop() {
    setBusy(true);
    setError(null);
    try {
      await tester.stop(claimId);
      toast("Step stopped.", "check");
      setAsking(false);
      await onStopped();
    } catch (err) {
      // Handed in or run out in the meantime: the page catches up by itself.
      if (errorCode(err) === "claim_not_active") {
        setAsking(false);
        await onStopped();
      } else setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <button
        type="button"
        className="link-btn small"
        onClick={() => {
          setError(null);
          setAsking(true);
        }}
      >
        <Icon name="x" size={15} />
        Stop this step
      </button>
      <Dialog
        open={asking}
        onClose={() => !busy && setAsking(false)}
        title="Stop this step?"
        actions={
          <>
            <button type="button" className="btn" onClick={() => setAsking(false)} disabled={busy}>
              Keep going
            </button>
            <button type="button" className="btn btn-danger" onClick={() => void stop()} disabled={busy}>
              {busy ? <span className="spinner" aria-hidden="true" /> : null}
              Stop the step
            </button>
          </>
        }
      >
        <p className="ink-2">
          {started ? "What you added so far is deleted, and the pay reserved for you goes back to the campaign." : "The pay reserved for you goes back to the campaign."} {again}
        </p>
        {error ? (
          <div className="form-error" role="alert">
            {error}
          </div>
        ) : null}
      </Dialog>
    </>
  );
}
