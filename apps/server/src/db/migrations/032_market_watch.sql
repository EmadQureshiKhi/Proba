-- Testers who want to hear about new campaigns on the public list, with the filters they had chosen. One per account.
CREATE TABLE market_watch (
  account_id uuid PRIMARY KEY REFERENCES account(id) ON DELETE CASCADE,
  filters jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
-- When a campaign was put on the public list for the first time: it is news once, however often it is taken off and put back.
ALTER TABLE campaign ADD COLUMN listed_at timestamptz;
UPDATE campaign SET listed_at = coalesce(published_at, created_at) WHERE listed;
