-- A settle the hub accepted is not money received: while the builder's node is offline the TLC stays
-- pending. "settling" covers that window; "settled" means the hub reports the invoice Paid.
ALTER TABLE tranche DROP CONSTRAINT tranche_status_check;
ALTER TABLE tranche ADD CONSTRAINT tranche_status_check
  CHECK (status IN ('requested', 'received', 'settling', 'settled', 'cancelled', 'expired', 'failed'));
ALTER TABLE tranche ADD COLUMN settle_requested_at timestamptz;

-- One refund per campaign.
CREATE UNIQUE INDEX payout_one_refund ON payout(campaign_id) WHERE kind = 'refund';

-- The payee invoice's final TLC delta, so every payout is sent with a pinned tlc_expiry_limit.
ALTER TABLE payout ADD COLUMN invoice_final_delta_ms int8;
