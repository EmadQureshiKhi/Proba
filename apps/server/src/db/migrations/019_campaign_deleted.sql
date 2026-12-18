-- A builder can delete a campaign that was never published (a draft, or one still being funded): its holds are
-- cancelled first, so no money is involved. The row stays, marked deleted, so the ledger and its chain stay whole.
ALTER TABLE campaign ADD COLUMN deleted_at timestamptz;
