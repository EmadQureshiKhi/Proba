-- Channels that were closed by one side alone, and whether the wallet has its balance back.
-- The hub closes a channel alone when its wallet leaves a payment unanswered (services/closed-channels.ts), or on the
-- owner's word after a browser lost its channel data (POST /api/me/channel/recover).
CREATE TABLE closed_channel (
  channel_id text PRIMARY KEY,
  node_id uuid NOT NULL REFERENCES fiber_node(id),
  -- What comes back to the wallet: its side, the 100 CKB reserve included, without what was locked in payments.
  shannons bigint NOT NULL,
  -- What was locked in payments then (a builder's tranches), and when the last payment of either side ends. The hub settles
  -- the channel only after that, and what was not spent comes back with the balance.
  held_shannons bigint NOT NULL DEFAULT 0,
  held_until timestamptz,
  -- found: noticed on the hub. restore: asked for by the owner, with a key backup. forfeit: without one, so nothing comes back.
  reason text NOT NULL CHECK (reason IN ('found', 'restore', 'forfeit')),
  claim_tx_hash text,
  claimed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX closed_channel_node ON closed_channel(node_id);

-- A budget hold whose builder's channel closed. The hub can still collect it on chain, so testers are still paid from it.
ALTER TABLE tranche ADD COLUMN channel_closed_at timestamptz;

INSERT INTO closed_channel (channel_id, node_id, shannons, reason, claim_tx_hash, claimed_at, created_at)
SELECT DISTINCT ON (c->>'channelId') c->>'channelId', n.id, (c->>'shannons')::bigint, 'restore', r.data->>'txHash', r.created_at, e.created_at
FROM ledger_event e
JOIN fiber_node n ON n.id::text = e.ref_id
CROSS JOIN LATERAL jsonb_array_elements(e.data->'channels') c
LEFT JOIN ledger_event r ON r.type = 'wallet.channel_restored' AND r.ref_id = e.ref_id AND r.data->>'channelId' = c->>'channelId'
WHERE e.type = 'wallet.channel_restoring'
ORDER BY c->>'channelId', e.id;

INSERT INTO closed_channel (channel_id, node_id, shannons, reason, created_at)
SELECT DISTINCT ON (c.id) c.id, n.id, 0, 'forfeit', e.created_at
FROM ledger_event e
JOIN fiber_node n ON n.id::text = e.ref_id
CROSS JOIN LATERAL jsonb_array_elements_text(e.data->'channels') c(id)
WHERE e.type = 'wallet.channel_abandoned'
ORDER BY c.id, e.id
ON CONFLICT DO NOTHING;
