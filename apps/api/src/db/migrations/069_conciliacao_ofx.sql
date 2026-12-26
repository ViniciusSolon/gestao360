-- Financeiro › Conciliação bancária (OFX): o extrato do banco é importado linha a linha e cada
-- linha é casada com um movimento do sistema (baixa de receita/despesa, lançamento avulso ou
-- perna de transferência) da mesma conta e do mesmo valor. Também dá para ignorar a linha.

CREATE TABLE bank_imports (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  account_id    uuid NOT NULL,
  file_name     text NOT NULL CHECK (length(file_name) BETWEEN 1 AND 200),
  bank_id       text CHECK (length(bank_id) <= 40),
  acct_ref      text CHECK (length(acct_ref) <= 60),
  date_start    date,
  date_end      date,
  ledger_cents  bigint,
  ledger_date   date,
  lines_total   integer NOT NULL CHECK (lines_total >= 0),
  lines_new     integer NOT NULL CHECK (lines_new >= 0),
  created_by    uuid,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, account_id) REFERENCES fin_options (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES users (tenant_id, id) ON DELETE SET NULL (created_by)
);
CREATE INDEX bank_imports_account_idx ON bank_imports (tenant_id, account_id, created_at DESC);

CREATE TABLE bank_lines (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  import_id     uuid NOT NULL,
  account_id    uuid NOT NULL,
  -- identificador da transação no banco: importar o mesmo arquivo de novo não duplica
  fitid         text NOT NULL CHECK (length(fitid) BETWEEN 1 AND 255),
  posted_on     date NOT NULL,
  -- com sinal: crédito (entrou) positivo, débito (saiu) negativo
  amount_cents  bigint NOT NULL CHECK (amount_cents <> 0 AND abs(amount_cents) <= 100000000000),
  description   text NOT NULL CHECK (length(description) <= 400),
  doc           text CHECK (length(doc) <= 60),
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'matched', 'ignored')),
  match_kind    text CHECK (match_kind IN ('receivable_payment', 'payable_payment', 'cash_entry', 'transfer')),
  match_id      uuid,
  matched_by    uuid,
  matched_at    timestamptz,
  ignore_note   text CHECK (length(ignore_note) <= 300),
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'matched') = (match_kind IS NOT NULL AND match_id IS NOT NULL)),
  CHECK (match_kind IS NULL = (match_id IS NULL)),
  CHECK (status = 'ignored' OR ignore_note IS NULL),
  UNIQUE (tenant_id, account_id, fitid),
  FOREIGN KEY (tenant_id, import_id) REFERENCES bank_imports (tenant_id, id),
  FOREIGN KEY (tenant_id, account_id) REFERENCES fin_options (tenant_id, id),
  FOREIGN KEY (tenant_id, matched_by) REFERENCES users (tenant_id, id) ON DELETE SET NULL (matched_by)
);
CREATE INDEX bank_lines_account_idx ON bank_lines (tenant_id, account_id, status, posted_on);
-- um movimento concilia com uma linha só (a transferência, uma por perna: conta de saída e de entrada)
CREATE UNIQUE INDEX bank_lines_match_uq ON bank_lines (tenant_id, match_kind, match_id, account_id) WHERE status = 'matched';

/**
 * Garantia no banco: a linha só casa com um movimento da mesma empresa, da mesma conta, ainda
 * valendo, e do mesmo valor com o mesmo sentido (crédito = entrada, débito = saída).
 */
CREATE FUNCTION bank_line_match_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v bigint;
BEGIN
  IF NEW.status <> 'matched' THEN
    RETURN NEW;
  END IF;
  IF NEW.match_kind = 'receivable_payment' THEN
    SELECT pp.amount_cents INTO v FROM receivable_payments pp JOIN receivables t ON t.id = pp.receivable_id
      LEFT JOIN orders o ON o.id = t.order_id LEFT JOIN proposals pr ON pr.id = o.proposal_id
     WHERE pp.id = NEW.match_id AND pp.tenant_id = NEW.tenant_id
       AND coalesce(pp.account_id, t.account_id, pr.pay_account_id) = NEW.account_id;
  ELSIF NEW.match_kind = 'payable_payment' THEN
    SELECT -pp.amount_cents INTO v FROM payable_payments pp JOIN payables t ON t.id = pp.payable_id
     WHERE pp.id = NEW.match_id AND pp.tenant_id = NEW.tenant_id AND coalesce(pp.account_id, t.account_id) = NEW.account_id;
  ELSIF NEW.match_kind = 'cash_entry' THEN
    SELECT CASE e.direction WHEN 'in' THEN e.amount_cents ELSE -e.amount_cents END INTO v FROM cash_entries e
     WHERE e.id = NEW.match_id AND e.tenant_id = NEW.tenant_id AND e.account_id = NEW.account_id AND e.status = 'done';
  ELSE
    SELECT CASE WHEN x.to_account_id = NEW.account_id THEN x.amount_cents ELSE -x.amount_cents END INTO v FROM fin_transfers x
     WHERE x.id = NEW.match_id AND x.tenant_id = NEW.tenant_id AND x.status = 'done'
       AND NEW.account_id IN (x.from_account_id, x.to_account_id);
  END IF;
  IF v IS NULL OR v <> NEW.amount_cents THEN
    RAISE EXCEPTION 'conciliação inválida' USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER bank_lines_match_guard BEFORE INSERT OR UPDATE ON bank_lines FOR EACH ROW EXECUTE FUNCTION bank_line_match_guard();

-- Lançamento avulso ou transferência cancelados: a linha do banco volta a ficar pendente
CREATE FUNCTION bank_lines_release() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.status = 'canceled' AND OLD.status <> 'canceled' THEN
    UPDATE bank_lines SET status = 'pending', match_kind = NULL, match_id = NULL, matched_by = NULL, matched_at = NULL
     WHERE tenant_id = NEW.tenant_id AND status = 'matched' AND match_id = NEW.id
       AND match_kind = CASE TG_TABLE_NAME WHEN 'cash_entries' THEN 'cash_entry' ELSE 'transfer' END;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER cash_entries_release_bank AFTER UPDATE OF status ON cash_entries FOR EACH ROW EXECUTE FUNCTION bank_lines_release();
CREATE TRIGGER fin_transfers_release_bank AFTER UPDATE OF status ON fin_transfers FOR EACH ROW EXECUTE FUNCTION bank_lines_release();

ALTER TABLE bank_imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE bank_lines ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON bank_imports TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY tenant_isolation ON bank_lines TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
-- Vendedor não vê; importar e conciliar: o financeiro (o mesmo da baixa)
CREATE POLICY no_seller ON bank_imports AS RESTRICTIVE TO g360_app
  USING (app_current_role() <> 'seller') WITH CHECK (app_current_role() <> 'seller');
CREATE POLICY no_seller ON bank_lines AS RESTRICTIVE TO g360_app
  USING (app_current_role() <> 'seller') WITH CHECK (app_current_role() <> 'seller');
CREATE POLICY finance_inserts ON bank_imports AS RESTRICTIVE FOR INSERT TO g360_app WITH CHECK (credit_can_set());
CREATE POLICY finance_inserts ON bank_lines AS RESTRICTIVE FOR INSERT TO g360_app WITH CHECK (credit_can_set());
CREATE POLICY finance_updates ON bank_lines AS RESTRICTIVE FOR UPDATE TO g360_app USING (credit_can_set());
CREATE POLICY finance_updates ON bank_imports AS RESTRICTIVE FOR UPDATE TO g360_app USING (credit_can_set());
GRANT SELECT, INSERT ON bank_imports, bank_lines TO g360_app;
GRANT UPDATE (status, match_kind, match_id, matched_by, matched_at, ignore_note) ON bank_lines TO g360_app;
-- só a contagem de linhas novas, preenchida na própria importação
GRANT UPDATE (lines_new) ON bank_imports TO g360_app;
GRANT SELECT ON bank_imports, bank_lines TO g360_platform;
