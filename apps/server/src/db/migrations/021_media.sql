-- Screenshots, recordings measured on the server, copies every browser plays, and uploads that survive a lost connection.
-- copy_state: remux and convert are waiting for the media job; the file as handed in is always kept, its hash is the evidence.
ALTER TABLE evidence_upload ADD COLUMN copy_state text NOT NULL DEFAULT 'none' CHECK (copy_state IN ('none', 'remux', 'convert', 'ready', 'failed'));
ALTER TABLE evidence_upload ADD COLUMN copy_mime text;
ALTER TABLE evidence_upload ADD COLUMN copy_tries int4 NOT NULL DEFAULT 0;
ALTER TABLE evidence_upload ADD COLUMN width int4;
ALTER TABLE evidence_upload ADD COLUMN height int4;
-- A 32 by 32 grey thumbnail, to notice a picture that is another one saved again. Deleted with the file.
ALTER TABLE evidence_upload ADD COLUMN look bytea;
CREATE INDEX evidence_upload_copies ON evidence_upload(created_at) WHERE copy_state IN ('remux', 'convert') AND deleted_at IS NULL;

-- A large file arriving in parts. The row goes once the file is whole and stored as an evidence_upload with the same id.
CREATE TABLE upload_session (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  claim_id uuid NOT NULL REFERENCES claim(id) ON DELETE CASCADE,
  proof_id text,
  sha256 text NOT NULL,
  bytes int8 NOT NULL CHECK (bytes > 0),
  received int8 NOT NULL DEFAULT 0,
  duration_s numeric,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX upload_session_file ON upload_session(claim_id, coalesce(proof_id, ''), sha256);
