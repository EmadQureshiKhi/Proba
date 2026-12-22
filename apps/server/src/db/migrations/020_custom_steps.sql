-- Custom steps: the builder's own proofs, reviewer, times and definition of done, and campaigns built from scratch.
ALTER TABLE campaign DROP CONSTRAINT campaign_template_check;
ALTER TABLE campaign ADD CONSTRAINT campaign_template_check CHECK (template IN ('validation_pack', 'bug_bash', 'play_pass', 'custom'));
-- Set for the custom template; the others run for their template's days.
ALTER TABLE campaign ADD COLUMN duration_days int4 CHECK (duration_days BETWEEN 1 AND 14);

ALTER TABLE step_def DROP CONSTRAINT step_def_kind_check;
ALTER TABLE step_def ADD CONSTRAINT step_def_kind_check CHECK (kind IN ('first_run', 'make_payment', 'daily_open', 'bug_report', 'think_aloud', 'reproduction', 'custom'));
-- The proofs to hand in. Null: a built-in step with its built-in rules, exactly as before this migration.
ALTER TABLE step_def ADD COLUMN proofs jsonb;
ALTER TABLE step_def ADD COLUMN done_rule text;
ALTER TABLE step_def ADD COLUMN claim_window_s int4;
ALTER TABLE step_def ADD COLUMN device text NOT NULL DEFAULT 'any' CHECK (device IN ('any', 'phone', 'desktop'));
ALTER TABLE step_def ADD COLUMN daily boolean NOT NULL DEFAULT false;
ALTER TABLE step_def ADD CONSTRAINT step_def_custom_complete CHECK (kind <> 'custom' OR (proofs IS NOT NULL AND done_rule IS NOT NULL));

-- Wrong answers to a checked question, counted per claim so an answer cannot be found by trying.
ALTER TABLE claim ADD COLUMN wrong_answers int4 NOT NULL DEFAULT 0;

-- What was handed in for each proof, and what Proba checked.
ALTER TABLE submission ADD COLUMN proofs jsonb;

-- A submission may have several files: each points at the proof it answers and the submission that used it.
ALTER TABLE evidence_upload ADD COLUMN proof_id text;
ALTER TABLE evidence_upload ADD COLUMN submission_id uuid REFERENCES submission(id);
UPDATE evidence_upload u SET submission_id = s.id FROM submission s WHERE s.evidence_upload_id = u.id;
CREATE INDEX evidence_upload_submission ON evidence_upload(submission_id);

-- A single-use code counts once per step.
CREATE TABLE step_code_used (
  step_def_id uuid NOT NULL REFERENCES step_def(id) ON DELETE CASCADE,
  code text NOT NULL,
  submission_id uuid NOT NULL REFERENCES submission(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (step_def_id, code)
);
