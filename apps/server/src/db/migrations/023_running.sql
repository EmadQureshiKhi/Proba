-- Running a campaign: pausing, ending by itself, testers saying the app does not work, late work, and reminders.

-- True for campaigns that end at closes_at. Campaigns published before this rule stay open until their builder closes them.
ALTER TABLE campaign ADD COLUMN auto_end boolean NOT NULL DEFAULT false;
ALTER TABLE campaign ADD COLUMN paused_at timestamptz;
ALTER TABLE campaign ADD COLUMN pause_note text;

-- Every pause, so the days of a daily step do not run while nobody can do it.
CREATE TABLE campaign_pause (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id uuid NOT NULL REFERENCES campaign(id) ON DELETE CASCADE,
  started_at timestamptz NOT NULL,
  ended_at timestamptz
);
CREATE INDEX campaign_pause_campaign ON campaign_pause(campaign_id);
CREATE UNIQUE INDEX campaign_pause_open ON campaign_pause(campaign_id) WHERE ended_at IS NULL;

-- While a campaign is paused: the time this claim had left.
ALTER TABLE claim ADD COLUMN frozen_left_ms integer;

-- When this try began: starting an expired step again keeps the claim, and what the page kept of the old try is void.
ALTER TABLE claim ADD COLUMN started_at timestamptz;
UPDATE claim SET started_at = created_at;
ALTER TABLE claim ALTER COLUMN started_at SET DEFAULT now(), ALTER COLUMN started_at SET NOT NULL;

-- Seconds after its time ran out that the work was handed in; null for work in time.
ALTER TABLE submission ADD COLUMN late_by_s integer;

CREATE TABLE app_problem (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id uuid NOT NULL REFERENCES campaign(id) ON DELETE CASCADE,
  step_def_id uuid NOT NULL REFERENCES step_def(id) ON DELETE CASCADE,
  tester_id uuid NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  kind text NOT NULL,
  note text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  answer text
);
CREATE INDEX app_problem_campaign ON app_problem(campaign_id, created_at DESC);
-- A tester says it once per step; saying it again updates what they said.
CREATE UNIQUE INDEX app_problem_open ON app_problem(step_def_id, tester_id) WHERE resolved_at IS NULL;

-- Browsers that asked for reminders. One browser belongs to one account: the last that turned them on in it.
CREATE TABLE push_subscription (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  endpoint text NOT NULL UNIQUE,
  p256dh text NOT NULL,
  auth text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_ok_at timestamptz,
  failures integer NOT NULL DEFAULT 0
);
CREATE INDEX push_subscription_account ON push_subscription(account_id);

-- What was sent, so a reminder is not sent again after a restart.
CREATE TABLE reminder (
  account_id uuid NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  kind text NOT NULL,
  ref text NOT NULL,
  sent_at timestamptz NOT NULL,
  PRIMARY KEY (account_id, kind, ref)
);

-- The same reconciliation finding used to be written down again every five minutes: keep the newest.
UPDATE ops_alert SET resolved_at = now()
 WHERE kind = 'reconciliation' AND resolved_at IS NULL
   AND id <> (SELECT id FROM ops_alert WHERE kind = 'reconciliation' AND resolved_at IS NULL ORDER BY created_at DESC LIMIT 1);
