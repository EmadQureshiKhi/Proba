-- The Google Play run: a tester gives the Google account of their phone, the builder adds it to the closed test's list.
ALTER TABLE enrollment ADD COLUMN email_at timestamptz;
ALTER TABLE enrollment ADD COLUMN added_at timestamptz;
-- The address itself, sealed, apart from everything else: deleted with the place, and 30 days after the campaign closed.
-- `lookup` is a keyed hash, so one Google account cannot fill two places of a campaign.
CREATE TABLE tester_email (
  enrollment_id uuid PRIMARY KEY REFERENCES enrollment(id) ON DELETE CASCADE,
  campaign_id uuid NOT NULL REFERENCES campaign(id) ON DELETE CASCADE,
  sealed bytea NOT NULL,
  lookup text NOT NULL,
  UNIQUE (campaign_id, lookup)
);
