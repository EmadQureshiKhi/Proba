/**
 * Ways out of a campaign that is not published yet, shared by the editor, the funding page and the campaign list:
 * change the budget (cancel every hold and edit again) and delete. A published campaign is closed instead.
 */
import type { BuilderCampaignDto } from "@proba/shared";
import { useState } from "react";
import { useNavigate } from "react-router";
import { campaigns as api } from "../../api/endpoints";
import { errorMessage } from "../../api/errors";
import { fmtDateTime, toBig } from "../../lib/format";
import { Dialog } from "../../ui/Dialog";
import { Icon } from "../../ui/Icon";
import { Money } from "../../ui/Money";
import { useToast } from "../../ui/Toast";

/** What the campaign's holds hold right now: paid holds (money locked) and invoices the wallet has not paid yet. */
export function holdsOf(c: BuilderCampaignDto) {
  const open = c.tranches.filter((t) => t.status === "requested" || t.status === "received");
  const locked = open.filter((t) => t.status === "received").reduce((a, t) => a + toBig(t.amountShannons), 0n);
  // Those whose channel closed run out on chain first; the others are free again the moment they are cancelled.
  const onChain = open.filter((t) => t.status === "received" && t.channelClosed);
  const backBy = onChain.reduce<string | null>((a, t) => (t.tlcExpiryAt && (!a || t.tlcExpiryAt > a) ? t.tlcExpiryAt : a), null);
  return { open: open.length, locked, onChain: onChain.length > 0, backBy };
}

export const canDelete = (c: BuilderCampaignDto) => c.status === "draft" || c.status === "funding";

function HoldsNote({ c }: { c: BuilderCampaignDto }) {
  const { open, locked, onChain, backBy } = holdsOf(c);
  if (open === 0) return <li>Nothing is locked yet, so no money moves.</li>;
  return (
    <li>
      Its {open === 1 ? "hold invoice is" : `${open} hold invoices are`} cancelled first.{" "}
      {locked > 0n ? (
        <>
          The <Money shannons={locked} rate={c.ckbUsdRate} inline /> already locked {onChain ? `is in a channel that closed, and comes back to your wallet on chain${backBy ? ` after ${fmtDateTime(backBy)}` : ""}.` : "never left your channel and is free again at once."}
        </>
      ) : (
        "Your wallet had not paid any of them, so no money moves."
      )}
    </li>
  );
}

/** "Delete campaign" button with its confirmation. Only for campaigns that were never published. */
export function DeleteCampaign({ c, className = "btn btn-ghost btn-danger", onDeleted }: { c: BuilderCampaignDto; className?: string; onDeleted?: () => void }) {
  const [open, setOpen] = useState(false);
  if (!canDelete(c)) return null;
  return (
    <>
      <button type="button" className={className} onClick={() => setOpen(true)}>
        <Icon name="trash" size={16} />
        Delete campaign
      </button>
      <DeleteCampaignDialog c={c} open={open} onClose={() => setOpen(false)} onDeleted={onDeleted} />
    </>
  );
}

export function DeleteCampaignDialog({ c, open, onClose, onDeleted }: { c: BuilderCampaignDto; open: boolean; onClose: () => void; onDeleted?: () => void }) {
  const navigate = useNavigate();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function remove() {
    setBusy(true);
    setError(null);
    try {
      await api.remove(c.id);
      onClose();
      toast(`Deleted "${c.title}"`, "trash");
      if (onDeleted) onDeleted();
      else navigate("/build");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      onClose={() => !busy && onClose()}
      title="Delete this campaign?"
      actions={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            Keep it
          </button>
          <button type="button" className="btn btn-danger-solid" onClick={() => void remove()} disabled={busy}>
            {busy ? <span className="spinner" aria-hidden="true" /> : null}
            Delete campaign
          </button>
        </>
      }
    >
      <ul className="explain-list ink-2">
        <li>
          <span className="strong">{c.title}</span> and its steps are removed. It was never published, so no tester has seen it.
        </li>
        <HoldsNote c={c} />
      </ul>
      {error ? (
        <div className="form-error" role="alert">
          {error}
        </div>
      ) : null}
    </Dialog>
  );
}

/**
 * Confirmation for changing a funded campaign before it is published: every hold is cancelled and the campaign is a
 * draft again, so the steps, places and tranches can change. `then` runs with the draft afterwards.
 */
export function ChangeBudgetDialog({
  c,
  open,
  onClose,
  then,
  title = "Change the budget?",
  saving = false,
}: {
  c: BuilderCampaignDto;
  open: boolean;
  onClose: () => void;
  then: (draft: BuilderCampaignDto) => void;
  title?: string;
  /** From the editor: the builder's changes are saved right after. */
  saving?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function release() {
    setBusy(true);
    setError(null);
    try {
      const draft = await api.unfund(c.id);
      then(draft);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      onClose={() => !busy && onClose()}
      title={title}
      actions={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="button" className="btn btn-primary" onClick={() => void release()} disabled={busy}>
            {busy ? <span className="spinner" aria-hidden="true" /> : null}
            {saving ? "Cancel the holds and save" : "Cancel the holds and continue"}
          </button>
        </>
      }
    >
      <ul className="explain-list ink-2">
        <HoldsNote c={c} />
        {saving ? <li>Then your changes are saved.</li> : <li>Your steps, prices and testers stay as they are.</li>}
        <li>You choose the number of tranches again and your wallet locks the new budget.</li>
      </ul>
      {error ? (
        <div className="form-error" role="alert">
          {error}
        </div>
      ) : null}
    </Dialog>
  );
}
