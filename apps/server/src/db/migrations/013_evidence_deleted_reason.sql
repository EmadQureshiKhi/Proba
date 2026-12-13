-- Why a recording was deleted, so every screen can say "deleted on request" or "deleted after retention",
-- and an index for the operator's lookup by evidence hash.
ALTER TABLE evidence_upload ADD COLUMN deleted_reason text CHECK (deleted_reason IN ('retention', 'request', 'orphan'));

-- Recordings deleted before this migration: the reason is on the submission's evidence.deleted ledger event.
UPDATE evidence_upload u
SET deleted_reason = l.data->>'reason'
FROM submission s
JOIN ledger_event l ON l.type = 'evidence.deleted' AND l.ref_id = s.id::text
WHERE s.evidence_upload_id = u.id
  AND u.deleted_at IS NOT NULL
  AND u.deleted_reason IS NULL
  AND l.data->>'reason' IN ('retention', 'request', 'orphan');

CREATE INDEX evidence_upload_sha256 ON evidence_upload(sha256);
