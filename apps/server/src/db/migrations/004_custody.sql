-- Custodial fallback wallets: several accounts share Proba's custody node, so pubkeys are unique only
-- among browser (non-custodial) nodes.
ALTER TABLE fiber_node DROP CONSTRAINT fiber_node_pubkey_key;
CREATE UNIQUE INDEX fiber_node_pubkey_browser ON fiber_node(pubkey) WHERE NOT custodial;

-- Per-account ledger of a custodial wallet held on the custody node.
CREATE TABLE custody_entry (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES account(id),
  kind text NOT NULL CHECK (kind IN ('credit', 'debit')),
  amount_shannons int8 NOT NULL CHECK (amount_shannons > 0),
  fee_shannons int8 NOT NULL DEFAULT 0,
  payment_hash text NOT NULL UNIQUE,
  invoice text NOT NULL,
  description text,
  preimage text,
  status text NOT NULL CHECK (status IN ('open', 'settled', 'failed')),
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz
);
CREATE INDEX custody_entry_account ON custody_entry(account_id, status);
