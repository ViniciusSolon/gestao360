-- 057: Financeiro › Receitas e Despesas (Lever Gestão)
--
-- * fin_options: listas que cada empresa monta para os campos de seleção do título:
--   conta financeira, forma de pagamento, centro de resultado e categoria (de receita e de
--   despesa). Gerente para cima cadastra, renomeia e desativa; opção desativada some das
--   seleções mas continua nos títulos que já a usam (não se apaga para não perder histórico).
-- * suppliers: fornecedores (quem recebe as despesas). Cadastro mínimo: nome, CNPJ, contato.
-- * receivables (055) passa a aceitar receita avulsa, sem pedido (descrição obrigatória), e
--   ganha os dados do título: lançamento, conta, forma, centro, categoria, vendedor, subtotal,
--   deduções, acréscimos, documento, observações e o grupo do parcelamento/recorrência.
--   O total (amount_cents) é sempre subtotal - deduções + acréscimos.
-- * payables: despesas, espelho das receitas (com fornecedor e "agendar pagamento").
--   Baixa e cancelamento só pelas funções, com os mesmos cargos do financeiro (credit_can_set).
-- * Vendedor não vê despesas.

-- Opções personalizáveis -------------------------------------------------------
CREATE TABLE fin_options (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL REFERENCES tenants(id),
  kind       text NOT NULL CHECK (kind IN ('account', 'method', 'center', 'category_in', 'category_out')),
  name       text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 80),
  active     boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);
CREATE UNIQUE INDEX fin_options_name_uq ON fin_options (tenant_id, kind, lower(btrim(name)));
ALTER TABLE fin_options ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON fin_options TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
-- Ler: todos da empresa (aparecem nos títulos); cadastrar e alterar: gerente para cima
CREATE POLICY manager_writes_fin_options ON fin_options AS RESTRICTIVE FOR INSERT TO g360_app
  WITH CHECK (app_current_role() IN ('owner', 'admin', 'manager'));
CREATE POLICY manager_updates_fin_options ON fin_options AS RESTRICTIVE FOR UPDATE TO g360_app
  USING (app_current_role() IN ('owner', 'admin', 'manager'));
GRANT SELECT, INSERT ON fin_options TO g360_app;
GRANT UPDATE (name, active) ON fin_options TO g360_app;
GRANT SELECT ON fin_options TO g360_platform;

-- Fornecedores -------------------------------------------------------------------
CREATE TABLE suppliers (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL REFERENCES tenants(id),
  name       text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 160),
  cnpj       text CHECK (cnpj IS NULL OR cnpj ~ '^[0-9A-Z]{12}[0-9]{2}$' OR cnpj ~ '^[0-9]{11}$'),
  email      text CHECK (email IS NULL OR length(email) <= 200),
  phone      text CHECK (phone IS NULL OR length(phone) <= 40),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES users (tenant_id, id) ON DELETE SET NULL (created_by)
);
CREATE UNIQUE INDEX suppliers_cnpj_uq ON suppliers (tenant_id, cnpj) WHERE cnpj IS NOT NULL;
CREATE INDEX suppliers_name_idx ON suppliers (tenant_id, lower(name));
ALTER TABLE suppliers ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON suppliers TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY no_seller_suppliers ON suppliers AS RESTRICTIVE TO g360_app
  USING (app_current_role() <> 'seller') WITH CHECK (app_current_role() <> 'seller');
GRANT SELECT, INSERT ON suppliers TO g360_app;
GRANT UPDATE (name, cnpj, email, phone, updated_at) ON suppliers TO g360_app;
GRANT SELECT ON suppliers TO g360_platform;

-- Receitas: título completo e receita avulsa ----------------------------------
ALTER TABLE receivables
  ALTER COLUMN order_id DROP NOT NULL,
  ADD COLUMN description      text CHECK (description IS NULL OR length(btrim(description)) BETWEEN 1 AND 200),
  ADD COLUMN issue_date       date,
  ADD COLUMN account_id       uuid,
  ADD COLUMN method_id        uuid,
  ADD COLUMN center_id        uuid,
  ADD COLUMN category_id      uuid,
  ADD COLUMN seller_id        uuid,
  ADD COLUMN subtotal_cents   bigint CHECK (subtotal_cents IS NULL OR subtotal_cents BETWEEN 1 AND 100000000000),
  ADD COLUMN deductions_cents bigint NOT NULL DEFAULT 0 CHECK (deductions_cents BETWEEN 0 AND 100000000000),
  ADD COLUMN additions_cents  bigint NOT NULL DEFAULT 0 CHECK (additions_cents BETWEEN 0 AND 100000000000),
  ADD COLUMN document         text CHECK (document IS NULL OR length(document) <= 60),
  ADD COLUMN notes            text CHECK (notes IS NULL OR length(notes) <= 2000),
  ADD COLUMN group_id         uuid,
  ADD COLUMN plan             text CHECK (plan IN ('installments', 'monthly')),
  ADD CONSTRAINT receivables_manual_desc CHECK (order_id IS NOT NULL OR description IS NOT NULL),
  ADD CONSTRAINT receivables_total CHECK (subtotal_cents IS NULL OR amount_cents = subtotal_cents - deductions_cents + additions_cents),
  ADD CONSTRAINT receivables_account_fk FOREIGN KEY (tenant_id, account_id) REFERENCES fin_options (tenant_id, id),
  ADD CONSTRAINT receivables_method_fk FOREIGN KEY (tenant_id, method_id) REFERENCES fin_options (tenant_id, id),
  ADD CONSTRAINT receivables_center_fk FOREIGN KEY (tenant_id, center_id) REFERENCES fin_options (tenant_id, id),
  ADD CONSTRAINT receivables_category_fk FOREIGN KEY (tenant_id, category_id) REFERENCES fin_options (tenant_id, id),
  ADD CONSTRAINT receivables_seller_fk FOREIGN KEY (tenant_id, seller_id) REFERENCES users (tenant_id, id) ON DELETE SET NULL (seller_id);
CREATE INDEX receivables_group_idx ON receivables (tenant_id, group_id) WHERE group_id IS NOT NULL;
GRANT INSERT (description, issue_date, account_id, method_id, center_id, category_id, seller_id, subtotal_cents,
              deductions_cents, additions_cents, document, notes, group_id, plan) ON receivables TO g360_app;
GRANT UPDATE (customer_id, description, issue_date, due_date, account_id, method_id, center_id, category_id, seller_id,
              subtotal_cents, deductions_cents, additions_cents, amount_cents, document, notes, updated_at) ON receivables TO g360_app;

-- Despesas -------------------------------------------------------------------------
CREATE TABLE payables (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id),
  supplier_id      uuid NOT NULL,
  description      text NOT NULL CHECK (length(btrim(description)) BETWEEN 1 AND 200),
  number           smallint NOT NULL DEFAULT 1 CHECK (number BETWEEN 1 AND 60),
  installments     smallint NOT NULL DEFAULT 1 CHECK (installments BETWEEN 1 AND 60 AND number <= installments),
  issue_date       date NOT NULL,
  due_date         date NOT NULL,
  account_id       uuid,
  method_id        uuid,
  center_id        uuid,
  category_id      uuid,
  seller_id        uuid,
  subtotal_cents   bigint NOT NULL CHECK (subtotal_cents BETWEEN 1 AND 100000000000),
  deductions_cents bigint NOT NULL DEFAULT 0 CHECK (deductions_cents BETWEEN 0 AND 100000000000),
  additions_cents  bigint NOT NULL DEFAULT 0 CHECK (additions_cents BETWEEN 0 AND 100000000000),
  amount_cents     bigint NOT NULL CHECK (amount_cents BETWEEN 1 AND 100000000000),
  paid_cents       bigint NOT NULL DEFAULT 0 CHECK (paid_cents >= 0 AND paid_cents <= amount_cents),
  paid_on          date,
  status           text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'paid', 'canceled')),
  scheduled        boolean NOT NULL DEFAULT false,
  document         text CHECK (document IS NULL OR length(document) <= 60),
  notes            text CHECK (notes IS NULL OR length(notes) <= 2000),
  group_id         uuid,
  plan             text CHECK (plan IN ('installments', 'monthly')),
  canceled_at      timestamptz,
  canceled_by      uuid,
  created_by       uuid,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CHECK (amount_cents = subtotal_cents - deductions_cents + additions_cents),
  CHECK (status = 'canceled' OR (status = 'paid') = (paid_cents = amount_cents)),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, supplier_id) REFERENCES suppliers (tenant_id, id),
  FOREIGN KEY (tenant_id, account_id) REFERENCES fin_options (tenant_id, id),
  FOREIGN KEY (tenant_id, method_id) REFERENCES fin_options (tenant_id, id),
  FOREIGN KEY (tenant_id, center_id) REFERENCES fin_options (tenant_id, id),
  FOREIGN KEY (tenant_id, category_id) REFERENCES fin_options (tenant_id, id),
  FOREIGN KEY (tenant_id, seller_id) REFERENCES users (tenant_id, id) ON DELETE SET NULL (seller_id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES users (tenant_id, id) ON DELETE SET NULL (created_by),
  FOREIGN KEY (tenant_id, canceled_by) REFERENCES users (tenant_id, id) ON DELETE SET NULL (canceled_by)
);
CREATE INDEX payables_due_idx ON payables (tenant_id, status, due_date);
CREATE INDEX payables_supplier_idx ON payables (tenant_id, supplier_id, due_date);
CREATE INDEX payables_group_idx ON payables (tenant_id, group_id) WHERE group_id IS NOT NULL;

CREATE TABLE payable_payments (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id),
  payable_id   uuid NOT NULL,
  amount_cents bigint NOT NULL CHECK (amount_cents > 0),
  paid_on      date NOT NULL,
  note         text CHECK (note IS NULL OR length(note) <= 300),
  created_by   uuid,
  created_at   timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, payable_id) REFERENCES payables (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES users (tenant_id, id) ON DELETE SET NULL (created_by)
);
CREATE INDEX payable_payments_idx ON payable_payments (tenant_id, payable_id);
CREATE INDEX payable_payments_paid_on_idx ON payable_payments (tenant_id, paid_on);

ALTER TABLE payables ENABLE ROW LEVEL SECURITY;
ALTER TABLE payable_payments ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON payables TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY tenant_isolation ON payable_payments TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY no_seller_payables ON payables AS RESTRICTIVE TO g360_app
  USING (app_current_role() <> 'seller') WITH CHECK (app_current_role() <> 'seller');
CREATE POLICY no_seller_payable_payments ON payable_payments AS RESTRICTIVE TO g360_app
  USING (app_current_role() <> 'seller') WITH CHECK (app_current_role() <> 'seller');
-- Lançar e editar despesa: só o financeiro (o mesmo da baixa)
CREATE POLICY finance_inserts_payables ON payables AS RESTRICTIVE FOR INSERT TO g360_app
  WITH CHECK (credit_can_set());

GRANT SELECT ON payables, payable_payments TO g360_app;
GRANT INSERT (tenant_id, supplier_id, description, number, installments, issue_date, due_date, account_id, method_id,
              center_id, category_id, seller_id, subtotal_cents, deductions_cents, additions_cents, amount_cents,
              scheduled, document, notes, group_id, plan, created_by) ON payables TO g360_app;
GRANT UPDATE (supplier_id, description, issue_date, due_date, account_id, method_id, center_id, category_id, seller_id,
              subtotal_cents, deductions_cents, additions_cents, amount_cents, scheduled, document, notes, updated_at) ON payables TO g360_app;
GRANT SELECT ON payables, payable_payments TO g360_platform;

-- Edição pelo app: só o financeiro, só título em aberto, e valores só sem pagamento ------
CREATE FUNCTION fin_title_guard_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- baixa e cancelamento chegam pelas funções SECURITY DEFINER (dono do banco); o resto é o app
  IF current_user = 'g360_app' THEN
    IF NOT credit_can_set() THEN
      RAISE EXCEPTION 'sem permissão para alterar título' USING ERRCODE = '42501';
    END IF;
    IF OLD.status <> 'open' THEN
      RAISE EXCEPTION 'título não está em aberto' USING ERRCODE = '55000';
    END IF;
    IF OLD.paid_cents > 0 AND (NEW.amount_cents, NEW.subtotal_cents, NEW.deductions_cents, NEW.additions_cents)
       IS DISTINCT FROM (OLD.amount_cents, OLD.subtotal_cents, OLD.deductions_cents, OLD.additions_cents) THEN
      RAISE EXCEPTION 'título com pagamento não muda de valor' USING ERRCODE = '55000';
    END IF;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER receivables_guard_update BEFORE UPDATE ON receivables FOR EACH ROW EXECUTE FUNCTION fin_title_guard_update();
CREATE TRIGGER payables_guard_update BEFORE UPDATE ON payables FOR EACH ROW EXECUTE FUNCTION fin_title_guard_update();

-- Baixa da despesa (total ou parcial)
CREATE FUNCTION payable_settle(p_id uuid, p_cents bigint, p_paid_on date, p_note text)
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
  INSERT INTO payable_payments (tenant_id, payable_id, amount_cents, paid_on, note, created_by)
  VALUES (v_tenant, p_id, p_cents, p_paid_on, nullif(btrim(p_note), ''), app_current_user());
  UPDATE payables x SET paid_cents = x.paid_cents + p_cents,
         paid_on = greatest(coalesce(x.paid_on, p_paid_on), p_paid_on),
         status = CASE WHEN x.paid_cents + p_cents = x.amount_cents THEN 'paid' ELSE 'open' END
   WHERE x.id = p_id AND x.tenant_id = v_tenant;
  RETURN QUERY SELECT x.id, x.status, x.paid_cents, x.amount_cents, x.paid_on FROM payables x WHERE x.id = p_id AND x.tenant_id = v_tenant;
END $$;
REVOKE ALL ON FUNCTION payable_settle(uuid, bigint, date, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION payable_settle(uuid, bigint, date, text) TO g360_app;

CREATE FUNCTION payable_cancel(p_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_tenant uuid := app_current_tenant();
  v_status text;
BEGIN
  IF v_tenant IS NULL OR NOT credit_can_set() THEN
    RAISE EXCEPTION 'sem permissão para cancelar parcela' USING ERRCODE = '42501';
  END IF;
  SELECT x.status INTO v_status FROM payables x WHERE x.id = p_id AND x.tenant_id = v_tenant FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'parcela não encontrada' USING ERRCODE = 'P0002';
  END IF;
  IF v_status <> 'open' THEN
    RAISE EXCEPTION 'parcela não está em aberto' USING ERRCODE = '55000';
  END IF;
  UPDATE payables x SET status = 'canceled', canceled_at = now(), canceled_by = app_current_user()
   WHERE x.id = p_id AND x.tenant_id = v_tenant;
END $$;
REVOKE ALL ON FUNCTION payable_cancel(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION payable_cancel(uuid) TO g360_app;
