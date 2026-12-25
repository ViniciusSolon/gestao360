-- 055: Títulos a receber (Lever Gestão › Financeiro › Receitas)
--
-- * receivables: parcelas a receber de cada pedido (e do cliente dele), geradas a partir da
--   condição de pagamento (ex.: 30/60/90). Guardam vencimento, valor, valor pago e a data do
--   último pagamento. A situação gravada é só 'open' | 'paid' | 'canceled'; "vencida" é
--   CALCULADA (aberta e vencimento antes de hoje, no horário de Brasília), nunca gravada.
-- * receivable_payments: cada baixa (total ou parcial). O app não altera parcelas direto:
--   baixa e cancelamento passam pelas funções abaixo, que conferem quem pode.
-- * Quem dá baixa e cancela: os mesmos cargos que liberam crédito (proprietário sempre e os
--   perfis marcados em Organização › Gestão de acesso, migration 053) — o "financeiro".
-- * Crédito usado do cliente (053) passa a ser o que ainda não foi recebido: pedido sem parcelas
--   conta o total; com parcelas, o saldo das parcelas em aberto (decisão do dono do produto em
--   25/12/2026). Isso fica em apps/api/src/modules/credit.ts.
--
-- Só cria tabelas e funções; nada existente é apagado ou alterado.

CREATE TABLE receivables (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id),
  order_id     uuid NOT NULL,
  customer_id  uuid NOT NULL,
  number       smallint NOT NULL CHECK (number BETWEEN 1 AND 60),
  installments smallint NOT NULL CHECK (installments BETWEEN 1 AND 60 AND number <= installments),
  due_date     date NOT NULL,
  amount_cents bigint NOT NULL CHECK (amount_cents BETWEEN 1 AND 100000000000),
  paid_cents   bigint NOT NULL DEFAULT 0 CHECK (paid_cents >= 0 AND paid_cents <= amount_cents),
  paid_on      date,
  status       text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'paid', 'canceled')),
  canceled_at  timestamptz,
  canceled_by  uuid,
  created_by   uuid,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  -- paga = quitada; aberta = ainda tem saldo; cancelada guarda o que já tinha sido pago
  CHECK (status = 'canceled' OR (status = 'paid') = (paid_cents = amount_cents)),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, order_id) REFERENCES orders (tenant_id, id),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES customers (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES users (tenant_id, id) ON DELETE SET NULL (created_by),
  FOREIGN KEY (tenant_id, canceled_by) REFERENCES users (tenant_id, id) ON DELETE SET NULL (canceled_by)
);
-- Uma parcela "n" ativa por pedido (canceladas não contam: o pedido pode ganhar parcelas novas)
CREATE UNIQUE INDEX receivables_order_number_uq ON receivables (tenant_id, order_id, number) WHERE status <> 'canceled';
CREATE INDEX receivables_customer_idx ON receivables (tenant_id, customer_id, due_date);
CREATE INDEX receivables_due_idx ON receivables (tenant_id, status, due_date);

CREATE TABLE receivable_payments (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  receivable_id uuid NOT NULL,
  amount_cents  bigint NOT NULL CHECK (amount_cents > 0),
  paid_on       date NOT NULL,
  note          text CHECK (note IS NULL OR length(note) <= 300),
  created_by    uuid,
  created_at    timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, receivable_id) REFERENCES receivables (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES users (tenant_id, id) ON DELETE SET NULL (created_by)
);
CREATE INDEX receivable_payments_idx ON receivable_payments (tenant_id, receivable_id);
CREATE INDEX receivable_payments_paid_on_idx ON receivable_payments (tenant_id, paid_on);

ALTER TABLE receivables ENABLE ROW LEVEL SECURITY;
ALTER TABLE receivable_payments ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON receivables TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY tenant_isolation ON receivable_payments TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
-- Vendedor: só lê as parcelas dos pedidos dele (mesma regra dos pedidos, 051) e não gera parcelas
CREATE POLICY seller_own_receivables ON receivables AS RESTRICTIVE TO g360_app
  USING (app_current_role() <> 'seller' OR EXISTS (
    SELECT 1 FROM orders o JOIN proposals p ON p.id = o.proposal_id WHERE o.id = order_id AND p.owner_id = app_current_user()))
  WITH CHECK (app_current_role() <> 'seller');
CREATE POLICY seller_own_receivable_payments ON receivable_payments AS RESTRICTIVE TO g360_app
  USING (app_current_role() <> 'seller' OR EXISTS (SELECT 1 FROM receivables r WHERE r.id = receivable_id))
  WITH CHECK (app_current_role() <> 'seller');

-- O app só cria parcelas em aberto (sem valor pago) e lê; baixa e cancelamento só pelas funções
GRANT SELECT ON receivables, receivable_payments TO g360_app;
GRANT INSERT (tenant_id, order_id, customer_id, number, installments, due_date, amount_cents, created_by) ON receivables TO g360_app;
GRANT SELECT ON receivables, receivable_payments TO g360_platform;

-- Hoje no horário de Brasília (base do "vencida")
CREATE FUNCTION receivable_today() RETURNS date
LANGUAGE sql STABLE AS $$ SELECT (now() AT TIME ZONE 'America/Sao_Paulo')::date $$;
GRANT EXECUTE ON FUNCTION receivable_today() TO g360_app, g360_platform;

-- Baixa (total ou parcial). Devolve a parcela atualizada.
CREATE FUNCTION receivable_settle(p_id uuid, p_cents bigint, p_paid_on date, p_note text)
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
  INSERT INTO receivable_payments (tenant_id, receivable_id, amount_cents, paid_on, note, created_by)
  VALUES (v_tenant, p_id, p_cents, p_paid_on, nullif(btrim(p_note), ''), app_current_user());
  UPDATE receivables x SET paid_cents = x.paid_cents + p_cents,
         paid_on = greatest(coalesce(x.paid_on, p_paid_on), p_paid_on),
         status = CASE WHEN x.paid_cents + p_cents = x.amount_cents THEN 'paid' ELSE 'open' END,
         updated_at = now()
   WHERE x.id = p_id AND x.tenant_id = v_tenant;
  RETURN QUERY SELECT x.id, x.status, x.paid_cents, x.amount_cents, x.paid_on FROM receivables x WHERE x.id = p_id AND x.tenant_id = v_tenant;
END $$;
REVOKE ALL ON FUNCTION receivable_settle(uuid, bigint, date, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION receivable_settle(uuid, bigint, date, text) TO g360_app;

-- Cancela o saldo da parcela em aberto (o que já foi pago continua registrado)
CREATE FUNCTION receivable_cancel(p_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_tenant uuid := app_current_tenant();
  v_status text;
BEGIN
  IF v_tenant IS NULL OR NOT credit_can_set() THEN
    RAISE EXCEPTION 'sem permissão para cancelar parcela' USING ERRCODE = '42501';
  END IF;
  SELECT x.status INTO v_status FROM receivables x WHERE x.id = p_id AND x.tenant_id = v_tenant FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'parcela não encontrada' USING ERRCODE = 'P0002';
  END IF;
  IF v_status <> 'open' THEN
    RAISE EXCEPTION 'parcela não está em aberto' USING ERRCODE = '55000';
  END IF;
  UPDATE receivables x SET status = 'canceled', canceled_at = now(), canceled_by = app_current_user(), updated_at = now()
   WHERE x.id = p_id AND x.tenant_id = v_tenant;
END $$;
REVOKE ALL ON FUNCTION receivable_cancel(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION receivable_cancel(uuid) TO g360_app;
