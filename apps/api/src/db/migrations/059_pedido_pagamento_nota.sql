-- 059: Condição de pagamento na proposta e a tela do pedido (preparação para a nota fiscal)
--
-- 1) proposals: a forma de cobrança já nasce na proposta — conta financeira, forma de pagamento,
--    centro de resultado e categoria (listas da empresa, 057), data de lançamento, à vista ou a
--    prazo e a "ocorrência" (ex.: "2x" = mensal; "30/40/51" = prazos em dias). As parcelas
--    são calculadas dessa regra; nada é gravado em Receitas antes da nota.
-- 2) customers: inscrição estadual (ou ISENTO) e celular, que a nota pede.
-- 3) orders: dados da nota (modelo, finalidade, presença, CFOP principal, rastreio, informação
--    complementar, observação interna) e o registro da nota emitida (número, série, chave).
--    Com a nota registrada, as parcelas entram em Receitas e os dados ficam travados.
--
-- Só acrescenta colunas; nada é apagado e nenhum dado existente muda.

ALTER TABLE proposals
  ADD COLUMN pay_mode       text CHECK (pay_mode IS NULL OR pay_mode IN ('cash', 'term')),
  ADD COLUMN pay_occurrence text CHECK (pay_occurrence IS NULL OR length(pay_occurrence) <= 60),
  ADD COLUMN pay_base_date  date,
  ADD COLUMN pay_account_id uuid,
  ADD COLUMN pay_method_id  uuid,
  ADD COLUMN pay_center_id  uuid,
  ADD COLUMN pay_category_id uuid,
  ADD CONSTRAINT proposals_pay_term_needs_occurrence CHECK (pay_mode IS DISTINCT FROM 'term' OR pay_occurrence IS NOT NULL),
  ADD FOREIGN KEY (tenant_id, pay_account_id) REFERENCES fin_options (tenant_id, id),
  ADD FOREIGN KEY (tenant_id, pay_method_id) REFERENCES fin_options (tenant_id, id),
  ADD FOREIGN KEY (tenant_id, pay_center_id) REFERENCES fin_options (tenant_id, id),
  ADD FOREIGN KEY (tenant_id, pay_category_id) REFERENCES fin_options (tenant_id, id);

GRANT UPDATE (pay_mode, pay_occurrence, pay_base_date, pay_account_id, pay_method_id, pay_center_id, pay_category_id, payment_terms)
  ON proposals TO g360_app;

ALTER TABLE customers
  ADD COLUMN state_registration text CHECK (state_registration IS NULL OR state_registration = 'ISENTO' OR state_registration ~ '^[0-9]{2,14}$'),
  ADD COLUMN mobile text CHECK (mobile IS NULL OR length(mobile) <= 40);
GRANT UPDATE (state_registration, mobile) ON customers TO g360_app;

ALTER TABLE orders
  ADD COLUMN nf_model       text NOT NULL DEFAULT 'nfe' CHECK (nf_model IN ('nfe', 'nfce')),
  ADD COLUMN nf_purpose     smallint NOT NULL DEFAULT 1 CHECK (nf_purpose BETWEEN 1 AND 4),
  ADD COLUMN nf_presence    smallint NOT NULL DEFAULT 1 CHECK (nf_presence IN (0, 1, 2, 3, 4, 5, 9)),
  ADD COLUMN cfop           text CHECK (cfop IS NULL OR cfop ~ '^[1-7][0-9]{3}$'),
  ADD COLUMN tracking       text CHECK (tracking IS NULL OR length(tracking) <= 80),
  ADD COLUMN extra_info     text CHECK (extra_info IS NULL OR length(extra_info) <= 5000),
  ADD COLUMN internal_notes text CHECK (internal_notes IS NULL OR length(internal_notes) <= 5000),
  ADD COLUMN nf_status      text NOT NULL DEFAULT 'pending' CHECK (nf_status IN ('pending', 'issued')),
  ADD COLUMN nf_number      integer CHECK (nf_number IS NULL OR nf_number BETWEEN 1 AND 999999999),
  ADD COLUMN nf_series      smallint CHECK (nf_series IS NULL OR nf_series BETWEEN 0 AND 999),
  ADD COLUMN nf_key         text CHECK (nf_key IS NULL OR nf_key ~ '^[0-9]{44}$'),
  ADD COLUMN nf_issued_on   date,
  ADD COLUMN nf_issued_at   timestamptz,
  ADD COLUMN nf_issued_by   uuid,
  ADD CONSTRAINT orders_nf_issued_complete CHECK (
    nf_status = 'pending' OR (nf_number IS NOT NULL AND nf_series IS NOT NULL AND nf_key IS NOT NULL AND nf_issued_on IS NOT NULL)),
  ADD FOREIGN KEY (tenant_id, nf_issued_by) REFERENCES users (tenant_id, id) ON DELETE SET NULL (nf_issued_by);
CREATE UNIQUE INDEX orders_nf_key_uq ON orders (tenant_id, nf_key) WHERE nf_key IS NOT NULL;

GRANT UPDATE (nf_model, nf_purpose, nf_presence, cfop, tracking, extra_info, internal_notes,
              nf_status, nf_number, nf_series, nf_key, nf_issued_on, nf_issued_at, nf_issued_by)
  ON orders TO g360_app;

-- Nota registrada: dados da nota e a cobrança da proposta não mudam mais (rastreio,
-- informação complementar e observação interna continuam editáveis).
CREATE FUNCTION orders_nf_lock() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.nf_status = 'issued' AND (
       NEW.nf_status IS DISTINCT FROM OLD.nf_status OR NEW.nf_number IS DISTINCT FROM OLD.nf_number
    OR NEW.nf_series IS DISTINCT FROM OLD.nf_series OR NEW.nf_key IS DISTINCT FROM OLD.nf_key
    OR NEW.nf_issued_on IS DISTINCT FROM OLD.nf_issued_on OR NEW.nf_model IS DISTINCT FROM OLD.nf_model
    OR NEW.nf_purpose IS DISTINCT FROM OLD.nf_purpose OR NEW.nf_presence IS DISTINCT FROM OLD.nf_presence
    OR NEW.cfop IS DISTINCT FROM OLD.cfop) THEN
    RAISE EXCEPTION 'pedido com nota emitida não muda os dados da nota' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER orders_nf_lock BEFORE UPDATE ON orders FOR EACH ROW EXECUTE FUNCTION orders_nf_lock();

CREATE FUNCTION proposals_pay_lock() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.pay_mode, NEW.pay_occurrence, NEW.pay_base_date, NEW.pay_account_id, NEW.pay_method_id, NEW.pay_center_id, NEW.pay_category_id)
     IS DISTINCT FROM (OLD.pay_mode, OLD.pay_occurrence, OLD.pay_base_date, OLD.pay_account_id, OLD.pay_method_id, OLD.pay_center_id, OLD.pay_category_id)
     AND EXISTS (SELECT 1 FROM orders o WHERE o.proposal_id = NEW.id AND o.nf_status = 'issued') THEN
    RAISE EXCEPTION 'pedido com nota emitida não muda a cobrança' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER proposals_pay_lock BEFORE UPDATE ON proposals FOR EACH ROW EXECUTE FUNCTION proposals_pay_lock();
