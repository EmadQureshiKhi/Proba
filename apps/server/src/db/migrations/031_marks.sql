-- Moments a builder marked in a recording, with a note. Only the builder reads them.
CREATE TABLE recording_mark (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id uuid NOT NULL REFERENCES campaign(id) ON DELETE CASCADE,
  submission_id uuid NOT NULL REFERENCES submission(id) ON DELETE CASCADE,
  upload_id uuid NOT NULL REFERENCES evidence_upload(id) ON DELETE CASCADE,
  at_s numeric(7,1) NOT NULL CHECK (at_s >= 0),
  note text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX recording_mark_campaign ON recording_mark(campaign_id);
CREATE INDEX recording_mark_submission ON recording_mark(submission_id);
