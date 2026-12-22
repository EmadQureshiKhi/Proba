-- "Your app confirms it": the app's server tells Proba, with a signed message, that a tester finished a step.
-- The signing key of a campaign, sealed like tranche preimages. Made when the builder first asks for it.
ALTER TABLE campaign ADD COLUMN app_key_sealed bytea;
ALTER TABLE campaign ADD COLUMN app_key_made_at timestamptz;
-- Event name -> when a signed test for it arrived. Every event is tested before the campaign can be published.
ALTER TABLE campaign ADD COLUMN app_tests jsonb NOT NULL DEFAULT '{}';
-- The last calls from the app, newest first, so a builder can see why one was refused.
ALTER TABLE campaign ADD COLUMN app_calls jsonb NOT NULL DEFAULT '[]';

CREATE TABLE app_confirmation (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id uuid NOT NULL REFERENCES campaign(id) ON DELETE CASCADE,
  enrollment_id uuid NOT NULL REFERENCES enrollment(id) ON DELETE CASCADE,
  step_def_id uuid NOT NULL REFERENCES step_def(id) ON DELETE CASCADE,
  -- Null while the tester has not started the step: the app can finish it for them early.
  claim_id uuid REFERENCES claim(id) ON DELETE CASCADE,
  code text NOT NULL,
  event text NOT NULL,
  note text,
  -- What the app signed, kept as the evidence.
  signature text NOT NULL,
  signed_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- A repeated or replayed message changes nothing: a code confirms an event once.
CREATE UNIQUE INDEX app_confirmation_once ON app_confirmation(campaign_id, code, event);
CREATE UNIQUE INDEX app_confirmation_claim ON app_confirmation(claim_id) WHERE claim_id IS NOT NULL;
CREATE UNIQUE INDEX app_confirmation_early ON app_confirmation(enrollment_id, step_def_id) WHERE claim_id IS NULL;
