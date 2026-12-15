-- Encrypted per-channel key backups. A Fiber channel's signing keys come from a random seed kept in the node's own
-- store, so a browser that loses its data cannot claim its side of the channel. At channel open the browser encrypts
-- the channel's four 32-byte keys with a key only the wallet's passkey can derive, and Proba keeps the ciphertext.
-- The keys never change during a channel's life, so a backup never goes stale. Proba never sees them in the clear.
CREATE TABLE channel_backup (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  node_id uuid NOT NULL REFERENCES fiber_node(id),
  channel_id text NOT NULL CHECK (channel_id ~ '^0x[0-9a-f]{64}$'),
  ciphertext text NOT NULL CHECK (length(ciphertext) BETWEEN 16 AND 1024),
  iv text NOT NULL CHECK (length(iv) BETWEEN 8 AND 64),
  version int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (node_id, channel_id)
);
