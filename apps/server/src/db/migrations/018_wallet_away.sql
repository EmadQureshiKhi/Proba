-- When a browser wallet's page goes away (closed, reloaded, navigated off) it says goodbye before its node stops.
-- fnn force-closes a channel whose peer leaves a payment unacknowledged for 30 s, so the payout outbox never starts a
-- payment to a browser wallet that has said goodbye since its last presence, or that has gone quiet.
ALTER TABLE fiber_node ADD COLUMN away_at timestamptz;
