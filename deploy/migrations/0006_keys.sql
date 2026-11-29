-- An idempotency key belongs to one endpoint.
--
-- Otherwise whoever may create customers could use up the keys of payouts that somebody
-- else is about to request. Keys from before keep applying everywhere.
ALTER TABLE idempotency_keys
  ADD COLUMN route TEXT NOT NULL DEFAULT '',
  DROP CONSTRAINT idempotency_keys_pkey,
  ADD PRIMARY KEY (tenant_id, key, route);

-- API keys can be made to run out by themselves.
ALTER TABLE api_keys ADD COLUMN expires_at TIMESTAMPTZ;
