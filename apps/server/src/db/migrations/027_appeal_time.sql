-- A rejected step can be appealed for a day, and until then its money and its place stay set aside: appeal_until is that
-- time. Cleared when the appeal comes, when the time is over, or when nothing is left to appeal on.
ALTER TABLE submission ADD COLUMN appeal_until timestamptz;
CREATE INDEX submission_appeal_until ON submission(appeal_until) WHERE appeal_until IS NOT NULL;

UPDATE submission s SET appeal_until = s.decided_at + interval '1 day'
FROM campaign c, step_def d
WHERE c.id = s.campaign_id AND d.id = s.step_def_id AND s.status = 'rejected' AND s.decided_by <> 'automatic'
  AND (d.dispute_rule IN ('one_appeal_operator', 'one_appeal_reproduction') OR s.late_by_s IS NOT NULL)
  AND c.status IN ('live', 'closing') AND c.finalizing_at IS NULL AND c.clock_speed = 1 AND s.decided_at > now() - interval '1 day'
  AND NOT EXISTS (SELECT 1 FROM appeal a WHERE a.submission_id = s.id)
  AND NOT EXISTS (SELECT 1 FROM evidence_upload u WHERE u.submission_id = s.id AND u.deleted_at IS NOT NULL);

-- When a campaign ended by itself, for the message to its builder.
ALTER TABLE campaign ADD COLUMN ended_itself_at timestamptz;

-- A deposit's transaction is written down before it is sent. earned: it was paid from the tester's own earnings, so
-- those payouts are marked paid when it is recorded.
ALTER TABLE sponsorship ADD COLUMN earned boolean NOT NULL DEFAULT false;

-- How long a browser's push service has been failing, so an hour's outage never ends a tester's reminders.
ALTER TABLE push_subscription ADD COLUMN failing_since timestamptz;
