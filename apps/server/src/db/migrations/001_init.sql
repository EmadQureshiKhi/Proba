-- Proba initial schema. Amounts are shannons (1 CKB = 10^8) in int8.

CREATE TABLE account (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role text NOT NULL CHECK (role IN ('builder', 'tester', 'operator')),
  display_name text NOT NULL,
  country_declared text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE passkey (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  credential_id text NOT NULL UNIQUE,
  public_key bytea NOT NULL,
  sign_count int8 NOT NULL DEFAULT 0,
  transports text[] NOT NULL DEFAULT '{}',
  prf_salt bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz
);
CREATE INDEX passkey_account ON passkey(account_id);

CREATE TABLE webauthn_challenge (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  challenge text NOT NULL UNIQUE,
  purpose text NOT NULL CHECK (purpose IN ('register', 'login')),
  data jsonb NOT NULL DEFAULT '{}',
  expires_at timestamptz NOT NULL
);

CREATE TABLE session (
  token_hash text PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX session_account ON session(account_id);

CREATE TABLE fiber_node (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  pubkey text NOT NULL UNIQUE,
  ckb_address text NOT NULL,
  network text NOT NULL DEFAULT 'testnet',
  custodial boolean NOT NULL DEFAULT false,
  last_seen_online timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  retired_at timestamptz
);
-- One active node per account; a cleared browser registers a new node and retires the old one.
CREATE UNIQUE INDEX fiber_node_active ON fiber_node(account_id) WHERE retired_at IS NULL;

CREATE TABLE sponsorship (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  node_id uuid NOT NULL REFERENCES fiber_node(id),
  account_id uuid NOT NULL REFERENCES account(id),
  amount_shannons int8 NOT NULL CHECK (amount_shannons > 0),
  tx_hash text,
  status text NOT NULL CHECK (status IN ('pending', 'sent', 'committed', 'failed')),
  ip text,
  error text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sponsorship_account ON sponsorship(account_id);
CREATE INDEX sponsorship_ip ON sponsorship(ip, created_at);

CREATE TABLE channel (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  node_id uuid NOT NULL REFERENCES fiber_node(id),
  channel_id text NOT NULL UNIQUE,
  state text NOT NULL,
  hub_local_shannons int8 NOT NULL DEFAULT 0,
  hub_remote_shannons int8 NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX channel_node ON channel(node_id);

CREATE TABLE campaign (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL UNIQUE,
  builder_id uuid NOT NULL REFERENCES account(id),
  template text NOT NULL CHECK (template IN ('validation_pack', 'bug_bash', 'play_pass')),
  title text NOT NULL,
  app_url text NOT NULL,
  app_node_pubkey text,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'funding', 'live', 'closing', 'closed')),
  ckb_usd_rate numeric(20, 12) NOT NULL,
  tester_cap int4 NOT NULL CHECK (tester_cap > 0),
  -- Demo clock: one real second counts as clock_speed seconds for timeouts. 1 = real time.
  clock_speed int4 NOT NULL DEFAULT 1 CHECK (clock_speed >= 1),
  demo boolean NOT NULL DEFAULT false,
  policy_attested_at timestamptz,
  tranche_count int4 NOT NULL DEFAULT 0,
  tranche_shannons int8 NOT NULL DEFAULT 0,
  hold_ms int8 NOT NULL DEFAULT 0,
  closes_at timestamptz,
  published_at timestamptz,
  closed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX campaign_builder ON campaign(builder_id);

CREATE TABLE step_def (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id uuid NOT NULL REFERENCES campaign(id) ON DELETE CASCADE,
  position int4 NOT NULL,
  kind text NOT NULL CHECK (kind IN ('first_run', 'make_payment', 'daily_open', 'bug_report', 'think_aloud', 'reproduction')),
  title text NOT NULL,
  instructions text NOT NULL,
  builder_price_usd numeric(12, 2) NOT NULL CHECK (builder_price_usd >= 0),
  tester_payout_shannons int8 NOT NULL CHECK (tester_payout_shannons >= 0),
  reviewer text NOT NULL,
  dispute_rule text NOT NULL,
  timeout_s int4,
  max_per_tester int4 NOT NULL DEFAULT 1 CHECK (max_per_tester >= 1),
  min_duration_s int4,
  max_duration_s int4,
  UNIQUE (campaign_id, position)
);

CREATE TABLE tranche (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id uuid NOT NULL REFERENCES campaign(id) ON DELETE CASCADE,
  idx int4 NOT NULL,
  amount_shannons int8 NOT NULL CHECK (amount_shannons > 0),
  payment_hash text NOT NULL UNIQUE,
  preimage_enc bytea NOT NULL,
  invoice text,
  final_expiry_delta_ms int8 NOT NULL,
  tlc_expiry_limit_ms int8 NOT NULL,
  hold_ms int8 NOT NULL,
  status text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'received', 'settled', 'cancelled', 'expired', 'failed')),
  tlc_expiry_at timestamptz,
  settle_deadline_at timestamptz,
  received_at timestamptz,
  settled_at timestamptz,
  cancelled_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (campaign_id, idx)
);
CREATE INDEX tranche_status ON tranche(status);

CREATE TABLE enrollment (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id uuid NOT NULL REFERENCES campaign(id) ON DELETE CASCADE,
  tester_id uuid NOT NULL REFERENCES account(id),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'removed')),
  ip_country text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (campaign_id, tester_id)
);

CREATE TABLE claim (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  enrollment_id uuid NOT NULL REFERENCES enrollment(id) ON DELETE CASCADE,
  step_def_id uuid NOT NULL REFERENCES step_def(id) ON DELETE CASCADE,
  occurrence_key text NOT NULL,
  reserved_shannons int8 NOT NULL CHECK (reserved_shannons >= 0),
  session_code text NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'submitted', 'released', 'expired')),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (enrollment_id, step_def_id, occurrence_key)
);
CREATE INDEX claim_status ON claim(status, expires_at);

CREATE TABLE evidence_upload (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  claim_id uuid NOT NULL REFERENCES claim(id) ON DELETE CASCADE,
  sha256 text NOT NULL,
  object_key text,
  bytes int8 NOT NULL,
  mime text NOT NULL,
  duration_s numeric(10, 2),
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX evidence_upload_claim ON evidence_upload(claim_id);

CREATE TABLE submission (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  claim_id uuid NOT NULL UNIQUE REFERENCES claim(id),
  campaign_id uuid NOT NULL REFERENCES campaign(id),
  tester_id uuid NOT NULL REFERENCES account(id),
  step_def_id uuid NOT NULL REFERENCES step_def(id),
  evidence_sha256 text NOT NULL,
  evidence_upload_id uuid REFERENCES evidence_upload(id),
  duration_s numeric(10, 2),
  form jsonb NOT NULL DEFAULT '{}',
  payment_proof jsonb,
  status text NOT NULL CHECK (status IN ('pending_review', 'approved', 'rejected', 'appealed')),
  decided_by text CHECK (decided_by IN ('builder', 'automatic', 'timeout', 'operator', 'reproduction')),
  reason_code text,
  review_due_at timestamptz,
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- Duplicates are recorded (rejected, reason duplicate_evidence) so they show on the public report;
-- evidence_hash_seen below is what guarantees a hash is accepted only once platform-wide.
CREATE INDEX submission_evidence ON submission(evidence_sha256);
CREATE INDEX submission_campaign ON submission(campaign_id, status);
CREATE INDEX submission_due ON submission(status, review_due_at);

CREATE TABLE evidence_hash_seen (
  sha256 text PRIMARY KEY,
  first_submission_id uuid NOT NULL REFERENCES submission(id),
  seen_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE appeal (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  submission_id uuid NOT NULL UNIQUE REFERENCES submission(id),
  note text NOT NULL DEFAULT '',
  route text NOT NULL CHECK (route IN ('reproduction', 'operator')),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'upheld', 'overturned', 'expired_for_tester')),
  due_at timestamptz NOT NULL,
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE payout (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id uuid REFERENCES campaign(id),
  submission_id uuid REFERENCES submission(id),
  tranche_id uuid REFERENCES tranche(id),
  payee_account_id uuid REFERENCES account(id),
  payee_pubkey text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('base', 'bonus', 'repro_fee', 'refund', 'probe')),
  amount_shannons int8 NOT NULL CHECK (amount_shannons > 0),
  description text,
  invoice text,
  payment_hash text UNIQUE,
  status text NOT NULL CHECK (status IN ('needs_invoice', 'ready', 'sending', 'waiting_payee', 'needs_capacity', 'paid', 'failed_final', 'superseded', 'frozen')),
  attempts int4 NOT NULL DEFAULT 0,
  last_error text,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  preimage text,
  fee_shannons int8,
  approved_at timestamptz NOT NULL DEFAULT now(),
  first_sent_at timestamptz,
  paid_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- One payout of each kind per submission; probes and refunds carry no submission.
CREATE UNIQUE INDEX payout_submission_kind ON payout(submission_id, kind) WHERE submission_id IS NOT NULL;
CREATE INDEX payout_work ON payout(status, next_attempt_at);
CREATE INDEX payout_payee ON payout(payee_account_id, status);

-- Every send attempt, written before the RPC call, so a crash between send and record is detectable.
CREATE TABLE payout_attempt (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payout_id uuid NOT NULL REFERENCES payout(id),
  payment_hash text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  outcome text CHECK (outcome IN ('success', 'failed', 'unknown', 'refused')),
  error text,
  finished_at timestamptz
);
CREATE INDEX payout_attempt_payout ON payout_attempt(payout_id);

CREATE TABLE ledger_event (
  id bigserial PRIMARY KEY,
  campaign_id uuid REFERENCES campaign(id),
  seq int4 NOT NULL,
  type text NOT NULL,
  ref_id text,
  data jsonb NOT NULL DEFAULT '{}',
  prev_hash text NOT NULL,
  hash text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX ledger_event_seq ON ledger_event(coalesce(campaign_id, '00000000-0000-0000-0000-000000000000'::uuid), seq);

CREATE TABLE ops_alert (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL,
  message text NOT NULL,
  data jsonb NOT NULL DEFAULT '{}',
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE system_flag (
  key text PRIMARY KEY,
  value jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
