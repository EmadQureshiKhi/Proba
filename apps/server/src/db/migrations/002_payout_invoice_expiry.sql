-- Keep the payee invoice's expiry with the payout so the outbox need not re-parse the invoice per attempt.
ALTER TABLE payout ADD COLUMN invoice_expires_at timestamptz;
