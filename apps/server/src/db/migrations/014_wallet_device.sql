-- Mainnet rules derive a wallet's keys from the passkey alone, so the same wallet can start on two devices.
-- The device that last reported it holds it; another device is refused until it has been quiet for 90 s.
ALTER TABLE fiber_node ADD COLUMN active_device text;
ALTER TABLE fiber_node ADD COLUMN active_device_seen timestamptz;
-- One recovery close per wallet at a time (a browser that lost its channel data).
ALTER TABLE fiber_node ADD COLUMN recovery_requested_at timestamptz;
