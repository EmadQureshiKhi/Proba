-- The public list of campaigns: what is on it, the tags testers look for, and reports that something is wrong.

-- Campaigns published before the list existed stay reachable by their link only, until their builder lists them.
ALTER TABLE campaign ADD COLUMN listed boolean NOT NULL DEFAULT false;
-- An operator took it off the list, and told the builder why.
ALTER TABLE campaign ADD COLUMN hidden_at timestamptz;
ALTER TABLE campaign ADD COLUMN hidden_note text;
-- An operator closed it, and told everybody why.
ALTER TABLE campaign ADD COLUMN stopped_at timestamptz;
ALTER TABLE campaign ADD COLUMN stopped_note text;
CREATE INDEX campaign_listed ON campaign(published_at DESC) WHERE listed AND status = 'live';

-- One row per tag in use, suggested or a builder's own. merged_into: every use of it is that tag.
CREATE TABLE tag (
  slug text PRIMARY KEY,
  label text NOT NULL,
  -- The category an operator filed an own tag under; suggested tags have theirs in the code.
  category text,
  merged_into text REFERENCES tag(slug),
  removed_at timestamptz,
  created_by uuid REFERENCES account(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (merged_into <> slug)
);
CREATE INDEX tag_merged ON tag(merged_into) WHERE merged_into IS NOT NULL;

CREATE TABLE campaign_tag (
  campaign_id uuid NOT NULL REFERENCES campaign(id) ON DELETE CASCADE,
  slug text NOT NULL REFERENCES tag(slug),
  position smallint NOT NULL,
  PRIMARY KEY (campaign_id, slug)
);
CREATE INDEX campaign_tag_slug ON campaign_tag(slug);

CREATE TABLE campaign_report (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id uuid NOT NULL REFERENCES campaign(id) ON DELETE CASCADE,
  -- Null for a visitor without an account.
  reporter_id uuid REFERENCES account(id) ON DELETE SET NULL,
  -- The account, or a visitor's address as a hash for 30 days: one open report each.
  reporter_key text NOT NULL,
  reason text NOT NULL,
  note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  resolution text CHECK (resolution IN ('hidden', 'stopped', 'dismissed'))
);
CREATE UNIQUE INDEX campaign_report_once ON campaign_report(campaign_id, reporter_key) WHERE resolved_at IS NULL;
CREATE INDEX campaign_report_open ON campaign_report(created_at) WHERE resolved_at IS NULL;
