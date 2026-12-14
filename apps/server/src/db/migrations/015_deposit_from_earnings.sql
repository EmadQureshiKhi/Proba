-- Mainnet rules: a tester's wallet deposit is paid from their own approved earnings, never given. The on-chain
-- deposit pays the oldest unpaid payouts first; deposit_shannons is the part of a payout it covered, and only the
-- rest (amount_shannons - deposit_shannons) is sent over Fiber.
ALTER TABLE payout ADD COLUMN deposit_shannons bigint NOT NULL DEFAULT 0 CHECK (deposit_shannons >= 0 AND deposit_shannons <= amount_shannons);
ALTER TABLE payout ADD COLUMN deposit_sponsorship_id uuid REFERENCES sponsorship(id);
