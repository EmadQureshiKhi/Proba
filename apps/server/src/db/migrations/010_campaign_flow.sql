-- Campaign, review and appeal flow additions. Additive only.

-- Set by the campaign closer, under the campaign row lock, once nothing is undecided and it commits to
-- calling finalize; appeals are refused from then on so no undecided submission can appear after it.
ALTER TABLE campaign ADD COLUMN finalizing_at timestamptz;

-- The tester node the submission's payout invoice was validated against. On approval the stored invoice
-- is only reused if the tester's active node is still this one.
ALTER TABLE submission ADD COLUMN payout_payee_pubkey text;

-- Private note from the reviewer to the tester. Never on the public report or the ledger.
ALTER TABLE submission ADD COLUMN decision_note text;

-- Reproduction claims are keyed by the bug submission id they reproduce.
CREATE INDEX claim_step_occurrence ON claim(step_def_id, occurrence_key);
CREATE INDEX appeal_open_due ON appeal(status, due_at);
CREATE INDEX submission_upload ON submission(evidence_upload_id) WHERE evidence_upload_id IS NOT NULL;
CREATE INDEX enrollment_tester ON enrollment(tester_id);
