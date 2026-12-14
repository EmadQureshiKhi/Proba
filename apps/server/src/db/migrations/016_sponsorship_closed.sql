-- A wallet's deposit lives in its channel. Once that channel is closed (cash-out, or a new channel after this
-- browser lost the old one's data), the deposit is spent: the account may receive another, again from earnings on
-- mainnet rules. 'closed' sponsorships no longer count as the account's live one.
ALTER TABLE sponsorship DROP CONSTRAINT IF EXISTS sponsorship_status_check;
ALTER TABLE sponsorship ADD CONSTRAINT sponsorship_status_check CHECK (status IN ('pending', 'sent', 'committed', 'failed', 'closed'));
DROP INDEX IF EXISTS sponsorship_account_live;
CREATE UNIQUE INDEX sponsorship_account_live ON sponsorship(account_id) WHERE status NOT IN ('failed', 'closed');
