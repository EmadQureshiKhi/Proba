-- The tester's node issues its payout invoice at submission time (while online); it is validated then and
-- becomes the payout's invoice on approval.
ALTER TABLE submission ADD COLUMN payout_invoice text;
ALTER TABLE submission ADD COLUMN payout_payment_hash text UNIQUE;
ALTER TABLE submission ADD COLUMN payout_invoice_expires_at timestamptz;
ALTER TABLE submission ADD COLUMN payout_amount_shannons int8;
ALTER TABLE enrollment ADD COLUMN ip text;
