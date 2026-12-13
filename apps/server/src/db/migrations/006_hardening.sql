-- Hardening: race-free sponsorship and payment-proof reuse, custodial credit expiry, and indexes for hot queries.
-- Additive only. Sorts before 010 on a fresh database, so it references nothing 010 creates.

-- One live (not failed) sponsorship per account, enforced by the database rather than a check-then-insert.
-- Creating it fails if an account already holds two live sponsorships; resolve those rows first.
CREATE UNIQUE INDEX sponsorship_account_live ON sponsorship(account_id) WHERE status <> 'failed';

-- A make_payment proof is identified by its payment hash (lower-case, 0x-prefixed). The first submission to
-- record a hash owns it; any later submission with the same payment is duplicate evidence.
CREATE TABLE payment_proof_seen (
  payment_hash text PRIMARY KEY,
  submission_id uuid NOT NULL REFERENCES submission(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO payment_proof_seen (payment_hash, submission_id, created_at)
SELECT DISTINCT ON (lower(payment_proof->>'paymentHash')) lower(payment_proof->>'paymentHash'), id, created_at
FROM submission
WHERE payment_proof->>'paymentHash' IS NOT NULL
ORDER BY lower(payment_proof->>'paymentHash'), created_at, id;

-- The invoice expiry of a custodial entry. An open credit past it is failed (the refresher stops polling it); an open
-- debit the custody node never heard of is failed only once its invoice expired, since no send of it can start then.
ALTER TABLE custody_entry ADD COLUMN expires_at timestamptz;
UPDATE custody_entry SET expires_at = created_at + interval '7 days' WHERE kind = 'credit' AND expires_at IS NULL;
-- The refresher scans open credits and debits across all accounts.
CREATE INDEX custody_entry_open ON custody_entry(created_at) WHERE status = 'open';

CREATE INDEX payout_campaign ON payout(campaign_id);
CREATE INDEX payout_payee_pubkey ON payout(payee_pubkey, status);
CREATE INDEX payout_attempt_hash ON payout_attempt(payment_hash);
