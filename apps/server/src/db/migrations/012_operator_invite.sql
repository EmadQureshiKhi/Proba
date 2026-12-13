-- One-time operator invites: the link's token is stored only as its SHA-256, used once, and expires.
CREATE TABLE operator_invite (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_sha256 text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  account_id uuid REFERENCES account(id)
);
