-- What an operator undoes can be undone, and what it leaves behind is not paid.

-- An event that was voided by mistake is booked again when it is read again.
ALTER TABLE chain_events ADD COLUMN void_lifted BOOLEAN NOT NULL DEFAULT false;

-- Of the hold of a payout: what turned out not to be there when a deposit was undone.
ALTER TABLE withdrawals ADD COLUMN unfunded NUMERIC(39,0) NOT NULL DEFAULT 0
  CHECK (unfunded >= 0 AND unfunded <= amount + fee);

CREATE OR REPLACE FUNCTION chain_event_guard() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.event_id, NEW.direction, NEW.event_type, NEW.ledger_seq,
      NEW.tx_hash, NEW.op_index, NEW.event_index, NEW.token_c, NEW.asset_id, NEW.from_addr,
      NEW.to_addr, NEW.amount, NEW.to_muxed_id, NEW.withdrawal_id, NEW.spent_nonces)
       IS DISTINCT FROM
     (OLD.id, OLD.tenant_id, OLD.event_id, OLD.direction, OLD.event_type, OLD.ledger_seq,
      OLD.tx_hash, OLD.op_index, OLD.event_index, OLD.token_c, OLD.asset_id, OLD.from_addr,
      OLD.to_addr, OLD.amount, OLD.to_muxed_id, OLD.withdrawal_id, OLD.spent_nonces) THEN
    RAISE EXCEPTION 'chain events cannot change' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF (NEW.status, NEW.customer_id) IS DISTINCT FROM (OLD.status, OLD.customer_id)
     AND NOT (OLD.status = 'suspense' AND NEW.status = 'credited' AND NEW.customer_id IS NOT NULL
              AND NEW.resolved_at IS NOT NULL)
     AND NOT (OLD.status IN ('credited','suspense','settled','unexpected')
              AND NEW.status = 'void' AND NEW.customer_id IS NOT DISTINCT FROM OLD.customer_id
              -- That takes somebody at the command line, who asks the chain.
              AND session_user <> 'muxledger_api')
  THEN
    RAISE EXCEPTION 'chain event % is %, and stays so', OLD.id, OLD.status
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.void_lifted <> OLD.void_lifted AND NOT (OLD.status = 'void' AND NEW.void_lifted) THEN
    RAISE EXCEPTION 'chain event % cannot be reinstated', OLD.id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;
