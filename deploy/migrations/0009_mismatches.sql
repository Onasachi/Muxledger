-- Mismatches are rare and looked for often.
CREATE INDEX reconciliations_mismatch ON reconciliations (tenant_id, id DESC) WHERE status = 'mismatch';
