-- A payment the hub calls under way for good, although the closing transaction of its channel left it out: nobody can
-- ever claim it, so the payout is sent again with a new invoice (services/payouts.ts, leftOut).
ALTER TABLE payout_attempt DROP CONSTRAINT payout_attempt_outcome_check;
ALTER TABLE payout_attempt ADD CONSTRAINT payout_attempt_outcome_check CHECK (outcome IN ('success', 'failed', 'unknown', 'refused', 'lost'));
