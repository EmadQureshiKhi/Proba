-- A hold cancelled at the moment the watcher looked at it was written down a second time, as lost. The cancellation came
-- first and is what happened: put the status right and close the alerts about it. The ledger keeps both lines.
UPDATE tranche t SET status = 'cancelled'
WHERE t.status = 'failed' AND EXISTS (SELECT 1 FROM ledger_event l WHERE l.ref_id = t.id::text AND l.type = 'tranche.cancelled');

UPDATE ops_alert a SET resolved_at = now()
FROM tranche t
WHERE a.kind = 'tranche_lost' AND a.resolved_at IS NULL AND a.data->>'trancheId' = t.id::text AND t.status = 'cancelled';
