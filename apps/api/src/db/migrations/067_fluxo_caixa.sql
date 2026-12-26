-- Lever Gestão › Financeiro › Fluxo de caixa (e filtros da DRE por conta).
--  1. Conta financeira em cada baixa (sem conta informada, vale a conta do título).
--  2. Saldo inicial por conta: "saldo em dd/mm" (o saldo no começo daquele dia).
--  3. Transferências entre contas (Resgates): mudam o saldo de cada conta, não o total.
--  4. Lançamentos avulsos de caixa (tarifa, sangria, suprimento): entrada ou saída já realizada.

-- 1. Conta na baixa ----------------------------------------------------------------
ALTER TABLE receivable_payments
  ADD COLUMN account_id uuid,
  ADD CONSTRAINT receivable_payments_account_fk FOREIGN KEY (tenant_id, account_id) REFERENCES fin_options (tenant_id, id);
ALTER TABLE payable_payments
  ADD COLUMN account_id uuid,
  ADD CONSTRAINT payable_payments_account_fk FOREIGN KEY (tenant_id, account_id) REFERENCES fin_options (tenant_id, id);
UPDATE receivable_payments p SET account_id = t.account_id FROM receivables t WHERE t.id = p.receivable_id AND p.account_id IS NULL;
UPDATE payable_payments p SET account_id = t.account_id FROM payables t WHERE t.id = p.payable_id AND p.account_id IS NULL;
CREATE INDEX receivable_payments_account_idx ON receivable_payments (tenant_id, account_id, paid_on);
CREATE INDEX payable_payments_account_idx ON payable_payments (tenant_id, account_id, paid_on);

/** A conta informada precisa ser uma conta financeira ativa da empresa. */
CREATE FUNCTION fin_account_ok(p_account uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT p_account IS NULL OR EXISTS (
    SELECT 1 FROM fin_options o WHERE o.id = p_account AND o.tenant_id = app_current_tenant() AND o.kind = 'account' AND o.active)
$$;
REVOKE ALL ON FUNCTION fin_account_ok(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fin_account_ok(uuid) TO g360_app;

-- Baixa com conta: mesma regra de antes (055/057) + a conta (opcional; padrão = a do título)
DROP FUNCTION receivable_settle(uuid, bigint, date, text);
CREATE FUNCTION receivable_settle(p_id uuid, p_cents bigint, p_paid_on date, p_note text, p_account uuid DEFAULT NULL)
RETURNS TABLE (id uuid, status text, paid_cents bigint, amount_cents bigint, paid_on date)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_tenant uuid := app_current_tenant();
  r receivables%ROWTYPE;
BEGIN
  IF v_tenant IS NULL OR NOT credit_can_set() THEN
    RAISE EXCEPTION 'sem permissão para dar baixa' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO r FROM receivables x WHERE x.id = p_id AND x.tenant_id = v_tenant FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'parcela não encontrada' USING ERRCODE = 'P0002';
  END IF;
  IF r.status <> 'open' THEN
    RAISE EXCEPTION 'parcela não está em aberto' USING ERRCODE = '55000';
  END IF;
  IF p_cents IS NULL OR p_cents <= 0 OR p_cents > r.amount_cents - r.paid_cents THEN
    RAISE EXCEPTION 'valor maior que o saldo da parcela' USING ERRCODE = '22023';
  END IF;
  IF p_paid_on IS NULL OR p_paid_on > receivable_today() THEN
    RAISE EXCEPTION 'data de pagamento inválida' USING ERRCODE = '22023';
  END IF;
  IF NOT fin_account_ok(p_account) THEN
    RAISE EXCEPTION 'conta financeira inválida' USING ERRCODE = '22023';
  END IF;
  INSERT INTO receivable_payments (tenant_id, receivable_id, amount_cents, paid_on, note, created_by, account_id)
  VALUES (v_tenant, p_id, p_cents, p_paid_on, nullif(btrim(p_note), ''), app_current_user(), coalesce(p_account, r.account_id));
  UPDATE receivables x SET paid_cents = x.paid_cents + p_cents,
         paid_on = greatest(coalesce(x.paid_on, p_paid_on), p_paid_on),
         status = CASE WHEN x.paid_cents + p_cents = x.amount_cents THEN 'paid' ELSE 'open' END,
         updated_at = now()
   WHERE x.id = p_id AND x.tenant_id = v_tenant;
  RETURN QUERY SELECT x.id, x.status, x.paid_cents, x.amount_cents, x.paid_on FROM receivables x WHERE x.id = p_id AND x.tenant_id = v_tenant;
END $$;
REVOKE ALL ON FUNCTION receivable_settle(uuid, bigint, date, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION receivable_settle(uuid, bigint, date, text, uuid) TO g360_app;

DROP FUNCTION payable_settle(uuid, bigint, date, text);
CREATE FUNCTION payable_settle(p_id uuid, p_cents bigint, p_paid_on date, p_note text, p_account uuid DEFAULT NULL)
RETURNS TABLE (id uuid, status text, paid_cents bigint, amount_cents bigint, paid_on date)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_tenant uuid := app_current_tenant();
  r payables%ROWTYPE;
BEGIN
  IF v_tenant IS NULL OR NOT credit_can_set() THEN
    RAISE EXCEPTION 'sem permissão para dar baixa' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO r FROM payables x WHERE x.id = p_id AND x.tenant_id = v_tenant FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'parcela não encontrada' USING ERRCODE = 'P0002';
  END IF;
  IF r.status <> 'open' THEN
    RAISE EXCEPTION 'parcela não está em aberto' USING ERRCODE = '55000';
  END IF;
  IF p_cents IS NULL OR p_cents <= 0 OR p_cents > r.amount_cents - r.paid_cents THEN
    RAISE EXCEPTION 'valor maior que o saldo da parcela' USING ERRCODE = '22023';
  END IF;
  IF p_paid_on IS NULL OR p_paid_on > receivable_today() THEN
    RAISE EXCEPTION 'data de pagamento inválida' USING ERRCODE = '22023';
  END IF;
  IF NOT fin_account_ok(p_account) THEN
    RAISE EXCEPTION 'conta financeira inválida' USING ERRCODE = '22023';
  END IF;
  INSERT INTO payable_payments (tenant_id, payable_id, amount_cents, paid_on, note, created_by, account_id)
  VALUES (v_tenant, p_id, p_cents, p_paid_on, nullif(btrim(p_note), ''), app_current_user(), coalesce(p_account, r.account_id));
  UPDATE payables x SET paid_cents = x.paid_cents + p_cents,
         paid_on = greatest(coalesce(x.paid_on, p_paid_on), p_paid_on),
         status = CASE WHEN x.paid_cents + p_cents = x.amount_cents THEN 'paid' ELSE 'open' END
   WHERE x.id = p_id AND x.tenant_id = v_tenant;
  RETURN QUERY SELECT x.id, x.status, x.paid_cents, x.amount_cents, x.paid_on FROM payables x WHERE x.id = p_id AND x.tenant_id = v_tenant;
END $$;
REVOKE ALL ON FUNCTION payable_settle(uuid, bigint, date, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION payable_settle(uuid, bigint, date, text, uuid) TO g360_app;

-- 2. Saldo inicial por conta ---------------------------------------------------------
ALTER TABLE fin_options
  ADD COLUMN opening_cents bigint CHECK (opening_cents IS NULL OR abs(opening_cents) <= 100000000000000),
  ADD COLUMN opening_date  date,
  ADD CONSTRAINT fin_options_opening CHECK (
    (opening_cents IS NULL AND opening_date IS NULL) OR (kind = 'account' AND opening_cents IS NOT NULL AND opening_date IS NOT NULL));
GRANT UPDATE (opening_cents, opening_date) ON fin_options TO g360_app;
-- saldo inicial é do financeiro (quem dá baixa), não de qualquer gerente
CREATE FUNCTION fin_opening_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.opening_cents, NEW.opening_date) IS DISTINCT FROM (OLD.opening_cents, OLD.opening_date) AND NOT credit_can_set() THEN
    RAISE EXCEPTION 'sem permissão para alterar o saldo inicial' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER fin_options_opening_guard BEFORE UPDATE OF opening_cents, opening_date ON fin_options
  FOR EACH ROW WHEN (current_user = 'g360_app') EXECUTE FUNCTION fin_opening_guard();

-- 3. Transferências entre contas -----------------------------------------------------
CREATE TABLE fin_transfers (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  from_account_id uuid NOT NULL,
  to_account_id   uuid NOT NULL,
  amount_cents    bigint NOT NULL CHECK (amount_cents BETWEEN 1 AND 100000000000),
  transfer_date   date NOT NULL,
  note            text CHECK (note IS NULL OR length(note) <= 300),
  status          text NOT NULL DEFAULT 'done' CHECK (status IN ('done', 'canceled')),
  canceled_at     timestamptz,
  canceled_by     uuid,
  created_by      uuid,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (from_account_id <> to_account_id),
  CHECK ((status = 'canceled') = (canceled_at IS NOT NULL)),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, from_account_id) REFERENCES fin_options (tenant_id, id),
  FOREIGN KEY (tenant_id, to_account_id) REFERENCES fin_options (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES users (tenant_id, id) ON DELETE SET NULL (created_by),
  FOREIGN KEY (tenant_id, canceled_by) REFERENCES users (tenant_id, id) ON DELETE SET NULL (canceled_by)
);
CREATE INDEX fin_transfers_date_idx ON fin_transfers (tenant_id, transfer_date);

-- 4. Lançamentos avulsos de caixa ----------------------------------------------------
CREATE TABLE cash_entries (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id),
  direction    text NOT NULL CHECK (direction IN ('in', 'out')),
  account_id   uuid NOT NULL,
  entry_date   date NOT NULL,
  amount_cents bigint NOT NULL CHECK (amount_cents BETWEEN 1 AND 100000000000),
  description  text NOT NULL CHECK (length(btrim(description)) BETWEEN 1 AND 200),
  category_id  uuid,
  center_id    uuid,
  status       text NOT NULL DEFAULT 'done' CHECK (status IN ('done', 'canceled')),
  canceled_at  timestamptz,
  canceled_by  uuid,
  created_by   uuid,
  created_at   timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'canceled') = (canceled_at IS NOT NULL)),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, account_id) REFERENCES fin_options (tenant_id, id),
  FOREIGN KEY (tenant_id, category_id) REFERENCES fin_options (tenant_id, id),
  FOREIGN KEY (tenant_id, center_id) REFERENCES fin_options (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES users (tenant_id, id) ON DELETE SET NULL (created_by),
  FOREIGN KEY (tenant_id, canceled_by) REFERENCES users (tenant_id, id) ON DELETE SET NULL (canceled_by)
);
CREATE INDEX cash_entries_date_idx ON cash_entries (tenant_id, entry_date);

-- Contas, categoria e centro do tipo certo (a API também confere; aqui é a garantia)
CREATE FUNCTION fin_movement_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  bad boolean;
BEGIN
  IF TG_TABLE_NAME = 'fin_transfers' THEN
    SELECT count(*) <> 2 INTO bad FROM fin_options o WHERE o.tenant_id = NEW.tenant_id AND o.kind = 'account' AND o.id IN (NEW.from_account_id, NEW.to_account_id);
  ELSE
    bad := NOT EXISTS (SELECT 1 FROM fin_options o WHERE o.id = NEW.account_id AND o.tenant_id = NEW.tenant_id AND o.kind = 'account')
        OR (NEW.category_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM fin_options o WHERE o.id = NEW.category_id AND o.tenant_id = NEW.tenant_id
                AND o.kind = CASE NEW.direction WHEN 'in' THEN 'category_in' ELSE 'category_out' END))
        OR (NEW.center_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM fin_options o WHERE o.id = NEW.center_id AND o.tenant_id = NEW.tenant_id AND o.kind = 'center'));
  END IF;
  IF bad THEN
    RAISE EXCEPTION 'conta, categoria ou centro inválido' USING ERRCODE = '22023';
  END IF;
  -- já aconteceu: não vale data no futuro (como a baixa)
  IF TG_TABLE_NAME = 'fin_transfers' THEN
    IF NEW.transfer_date > receivable_today() THEN
      RAISE EXCEPTION 'data no futuro' USING ERRCODE = '22023';
    END IF;
  ELSIF NEW.entry_date > receivable_today() THEN
    RAISE EXCEPTION 'data no futuro' USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER fin_transfers_guard BEFORE INSERT ON fin_transfers FOR EACH ROW EXECUTE FUNCTION fin_movement_guard();
CREATE TRIGGER cash_entries_guard BEFORE INSERT ON cash_entries FOR EACH ROW EXECUTE FUNCTION fin_movement_guard();

ALTER TABLE fin_transfers ENABLE ROW LEVEL SECURITY;
ALTER TABLE cash_entries ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON fin_transfers TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY tenant_isolation ON cash_entries TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
-- Vendedor não vê; lançar e cancelar: o financeiro (o mesmo da baixa)
CREATE POLICY no_seller ON fin_transfers AS RESTRICTIVE TO g360_app
  USING (app_current_role() <> 'seller') WITH CHECK (app_current_role() <> 'seller');
CREATE POLICY no_seller ON cash_entries AS RESTRICTIVE TO g360_app
  USING (app_current_role() <> 'seller') WITH CHECK (app_current_role() <> 'seller');
CREATE POLICY finance_inserts ON fin_transfers AS RESTRICTIVE FOR INSERT TO g360_app WITH CHECK (credit_can_set());
CREATE POLICY finance_inserts ON cash_entries AS RESTRICTIVE FOR INSERT TO g360_app WITH CHECK (credit_can_set());
CREATE POLICY finance_updates ON fin_transfers AS RESTRICTIVE FOR UPDATE TO g360_app USING (credit_can_set());
CREATE POLICY finance_updates ON cash_entries AS RESTRICTIVE FOR UPDATE TO g360_app USING (credit_can_set());
GRANT SELECT, INSERT ON fin_transfers, cash_entries TO g360_app;
GRANT UPDATE (status, canceled_at, canceled_by) ON fin_transfers, cash_entries TO g360_app;
GRANT SELECT ON fin_transfers, cash_entries TO g360_platform;
