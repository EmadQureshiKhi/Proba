-- Fair places and steps: unused places move on, one browser brings few accounts, builders stop testers they do not trust.

-- released: the tester handed in nothing for a day and somebody else took the place. They can join again while there is one.
ALTER TABLE enrollment DROP CONSTRAINT enrollment_status_check;
ALTER TABLE enrollment ADD CONSTRAINT enrollment_status_check CHECK (status IN ('active', 'released', 'removed'));
-- When this place was taken (again); created_at stays the first time.
ALTER TABLE enrollment ADD COLUMN active_since timestamptz;
-- Testers of a running campaign get a full day from now: nobody told them before that an unused place moves on.
UPDATE enrollment e SET active_since = CASE WHEN e.status = 'active' AND c.status = 'live' THEN now() ELSE e.created_at END FROM campaign c WHERE c.id = e.campaign_id;
ALTER TABLE enrollment ALTER COLUMN active_since SET DEFAULT now(), ALTER COLUMN active_since SET NOT NULL;
ALTER TABLE enrollment ADD COLUMN released_at timestamptz;

-- How often this step was started without being handed in, one try after another.
ALTER TABLE claim ADD COLUMN starts integer NOT NULL DEFAULT 1;

-- Browsers an account has signed in from: a random cookie, stored as its hash.
CREATE TABLE account_device (
  account_id uuid NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  device_hash text NOT NULL,
  first_seen timestamptz NOT NULL DEFAULT now(),
  last_seen timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, device_hash)
);
CREATE INDEX account_device_hash ON account_device(device_hash);

-- Testers a builder takes no new steps from, in any of their campaigns.
CREATE TABLE tester_block (
  builder_id uuid NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  tester_id uuid NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (builder_id, tester_id)
);

CREATE INDEX submission_tester ON submission(tester_id, campaign_id);
CREATE INDEX app_problem_tester ON app_problem(tester_id, campaign_id);
CREATE INDEX app_confirmation_enrollment ON app_confirmation(enrollment_id, created_at);
