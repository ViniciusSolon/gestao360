-- 027_carteira.sql — Carteira de clientes (recompra mensal)
--
-- 1) customers: a BASE MESTRA. Um cliente por CNPJ dentro da empresa (cliente sem CNPJ
--    é permitido, ex.: pessoa física). Cada cliente tem UM dono (owner_id); sem dono =
--    fila "sem dono", que só gerente/administrador/proprietário vê.
--    Ciclo de compra em dias (padrão 30), curva ABC fixada à mão (opcional; sem ela a
--    curva é calculada pelo faturamento) e o motivo de atraso/perda do ciclo atual.
--    Não há DELETE: cliente nunca some (a carteira é transferida, não apagada).
-- 2) customer_purchases: as compras faturadas. Origem: proposta aceita (automático),
--    registro manual, planilha do ERP ou lead ganho antigo. Proteções contra duplicar:
--    uma compra por proposta, uma por lead antigo e um número de pedido/NF por cliente.
-- 3) customer_events: histórico do cliente (transferências, motivos, ciclo, curva...).
-- 4) leads.customer_id: a oportunidade fica ligada ao cliente.
--    activities.customer_id: tarefa/ligação ligada ao cliente (próxima ação).
--    activities.auto_key: chave das tarefas automáticas (D-5, D-1, D+1, 30/60 dias,
--    pós-venda). Única por empresa: a mesma tarefa nunca é criada duas vezes.
-- 5) carteira_register_sale(proposta): ao aceitar uma proposta, registra a compra no
--    cliente certo (acha pelo vínculo do lead ou pelo CNPJ; se não existir, cria o
--    cliente na carteira de quem vendeu). Roda como dono do banco porque o vendedor
--    não enxerga clientes de outros vendedores (evita criar o mesmo CNPJ duas vezes);
--    só age dentro da empresa da sessão e só em proposta já aceita.
--
-- Vendedor: vê e altera só os clientes em que ELE é o dono (regra no próprio banco),
-- e só as compras e o histórico desses clientes.
--
-- Dados existentes: nenhum é alterado ou apagado. As colunas novas nascem vazias.
-- Os leads ganhos de hoje NÃO viram clientes nesta migration: o gestor faz isso pela
-- tela ("Trazer leads ganhos"), vendo antes os casos de mesmo CNPJ com donos diferentes.

CREATE TABLE customers (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  name            text NOT NULL CHECK (length(name) BETWEEN 1 AND 160),
  cnpj            text CHECK (cnpj IS NULL OR cnpj ~ '^[0-9A-Z]{12}[0-9]{2}$'),
  email           text CHECK (email IS NULL OR length(email) <= 200),
  phone           text CHECK (phone IS NULL OR length(phone) <= 40),
  owner_id        uuid,
  cycle_days      integer NOT NULL DEFAULT 30 CHECK (cycle_days BETWEEN 7 AND 365),
  abc_manual      text CHECK (abc_manual IN ('A','B','C')),
  delay_reason    text CHECK (delay_reason IN ('estoque','preco','prazo','concorrente','financeiro','insatisfacao','outro')),
  delay_note      text CHECK (delay_note IS NULL OR length(delay_note) <= 300),
  delay_reason_at timestamptz,
  notes           text CHECK (notes IS NULL OR length(notes) <= 2000),
  created_by      uuid,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, owner_id) REFERENCES users (tenant_id, id)
);
CREATE UNIQUE INDEX customers_tenant_cnpj_uq ON customers (tenant_id, cnpj) WHERE cnpj IS NOT NULL;
CREATE INDEX customers_tenant_owner_idx ON customers (tenant_id, owner_id);

CREATE TABLE customer_purchases (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id),
  customer_id  uuid NOT NULL,
  purchased_on date NOT NULL,
  amount_cents bigint NOT NULL CHECK (amount_cents BETWEEN 0 AND 10000000000000),
  source       text NOT NULL CHECK (source IN ('proposal','manual','import','lead')),
  reference    text CHECK (reference IS NULL OR length(reference) BETWEEN 1 AND 60),
  proposal_id  uuid,
  lead_id      uuid,
  seller_id    uuid,
  created_by   uuid,
  created_at   timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES customers (tenant_id, id),
  FOREIGN KEY (tenant_id, proposal_id) REFERENCES proposals (tenant_id, id),
  FOREIGN KEY (tenant_id, lead_id) REFERENCES leads (tenant_id, id)
);
CREATE UNIQUE INDEX customer_purchases_proposal_uq ON customer_purchases (tenant_id, proposal_id) WHERE proposal_id IS NOT NULL;
CREATE UNIQUE INDEX customer_purchases_lead_uq ON customer_purchases (tenant_id, lead_id) WHERE source = 'lead';
CREATE UNIQUE INDEX customer_purchases_ref_uq ON customer_purchases (tenant_id, customer_id, reference) WHERE reference IS NOT NULL;
CREATE INDEX customer_purchases_customer_idx ON customer_purchases (tenant_id, customer_id, purchased_on DESC);

CREATE TABLE customer_events (
  id          bigserial PRIMARY KEY,
  tenant_id   uuid NOT NULL,
  customer_id uuid NOT NULL,
  user_id     uuid,
  type        text NOT NULL CHECK (length(type) BETWEEN 1 AND 40),
  data        jsonb NOT NULL DEFAULT '{}',
  created_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES customers (tenant_id, id)
);
CREATE INDEX customer_events_customer_idx ON customer_events (tenant_id, customer_id, created_at);

ALTER TABLE leads ADD COLUMN customer_id uuid;
ALTER TABLE leads ADD CONSTRAINT leads_customer_fk FOREIGN KEY (tenant_id, customer_id) REFERENCES customers (tenant_id, id);
CREATE INDEX leads_customer_idx ON leads (tenant_id, customer_id) WHERE customer_id IS NOT NULL;

ALTER TABLE activities ADD COLUMN customer_id uuid;
ALTER TABLE activities ADD COLUMN auto_key text CHECK (auto_key IS NULL OR length(auto_key) BETWEEN 1 AND 120);
ALTER TABLE activities ADD CONSTRAINT activities_customer_fk FOREIGN KEY (tenant_id, customer_id) REFERENCES customers (tenant_id, id);
CREATE INDEX activities_customer_idx ON activities (tenant_id, customer_id, done_at) WHERE customer_id IS NOT NULL;
CREATE UNIQUE INDEX activities_auto_key_uq ON activities (tenant_id, auto_key) WHERE auto_key IS NOT NULL;

-- Isolamento por empresa + vendedor só no que é dele
ALTER TABLE customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE customer_purchases ENABLE ROW LEVEL SECURITY;
ALTER TABLE customer_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON customers TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY tenant_isolation ON customer_purchases TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY tenant_isolation ON customer_events TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY seller_own_customers ON customers AS RESTRICTIVE TO g360_app
  USING (app_current_role() <> 'seller' OR owner_id = app_current_user())
  WITH CHECK (app_current_role() <> 'seller' OR owner_id = app_current_user());
CREATE POLICY seller_own_purchases ON customer_purchases AS RESTRICTIVE TO g360_app
  USING (app_current_role() <> 'seller' OR EXISTS (SELECT 1 FROM customers cu WHERE cu.id = customer_id AND cu.owner_id = app_current_user()))
  WITH CHECK (app_current_role() <> 'seller' OR EXISTS (SELECT 1 FROM customers cu WHERE cu.id = customer_id AND cu.owner_id = app_current_user()));
CREATE POLICY seller_own_customer_events ON customer_events AS RESTRICTIVE TO g360_app
  USING (app_current_role() <> 'seller' OR EXISTS (SELECT 1 FROM customers cu WHERE cu.id = customer_id AND cu.owner_id = app_current_user()))
  WITH CHECK (app_current_role() <> 'seller' OR EXISTS (SELECT 1 FROM customers cu WHERE cu.id = customer_id AND cu.owner_id = app_current_user()));

GRANT SELECT, INSERT, UPDATE (name, cnpj, email, phone, owner_id, cycle_days, abc_manual, delay_reason, delay_note, delay_reason_at, notes, updated_at)
  ON customers TO g360_app;
-- DELETE de compra: só gerente+ (checado na API), para corrigir lançamento manual errado
GRANT SELECT, INSERT, DELETE ON customer_purchases TO g360_app;
GRANT SELECT, INSERT ON customer_events TO g360_app;
GRANT USAGE ON SEQUENCE customer_events_id_seq TO g360_app;
-- Worker (tarefas automáticas)
GRANT SELECT, INSERT, UPDATE ON customers, customer_purchases, customer_events TO g360_platform;
GRANT USAGE ON SEQUENCE customer_events_id_seq TO g360_platform;

CREATE FUNCTION carteira_register_sale(p_proposal uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_tenant   uuid := app_current_tenant();
  v_user     uuid := app_current_user();
  v_prop     proposals%ROWTYPE;
  v_lead     leads%ROWTYPE;
  v_customer uuid;
  v_seller   uuid;
BEGIN
  IF v_tenant IS NULL THEN
    RAISE EXCEPTION 'sessão sem empresa' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_prop FROM proposals WHERE id = p_proposal AND tenant_id = v_tenant AND status = 'accepted';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'proposta não encontrada ou não aceita' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_lead FROM leads WHERE id = v_prop.lead_id AND tenant_id = v_tenant;
  v_seller := coalesce(v_prop.owner_id, v_lead.owner_id);
  v_customer := v_lead.customer_id;
  IF v_customer IS NULL AND v_lead.cnpj IS NOT NULL THEN
    SELECT id INTO v_customer FROM customers WHERE tenant_id = v_tenant AND cnpj = v_lead.cnpj;
  END IF;
  IF v_customer IS NULL THEN
    INSERT INTO customers (tenant_id, name, cnpj, email, phone, owner_id, created_by)
    VALUES (v_tenant, left(coalesce(nullif(btrim(v_lead.company), ''), v_lead.name), 160), v_lead.cnpj,
            CASE WHEN length(v_lead.email) <= 200 THEN v_lead.email END, left(v_lead.phone, 40), v_seller, v_user)
    ON CONFLICT (tenant_id, cnpj) WHERE cnpj IS NOT NULL DO NOTHING
    RETURNING id INTO v_customer;
    IF v_customer IS NULL THEN
      SELECT id INTO v_customer FROM customers WHERE tenant_id = v_tenant AND cnpj = v_lead.cnpj;
    ELSE
      INSERT INTO customer_events (tenant_id, customer_id, user_id, type, data)
      VALUES (v_tenant, v_customer, v_user, 'created', jsonb_build_object('from', 'proposal', 'proposalId', v_prop.id));
    END IF;
  ELSE
    -- Cliente que estava sem dono volta para a carteira de quem vendeu
    UPDATE customers SET owner_id = v_seller, updated_at = now()
     WHERE id = v_customer AND owner_id IS NULL AND v_seller IS NOT NULL;
  END IF;
  UPDATE leads SET customer_id = v_customer WHERE id = v_lead.id AND customer_id IS NULL;
  INSERT INTO customer_purchases (tenant_id, customer_id, purchased_on, amount_cents, source, reference, proposal_id, lead_id, seller_id, created_by)
  VALUES (v_tenant, v_customer, (now() AT TIME ZONE 'America/Sao_Paulo')::date, v_prop.total_cents, 'proposal',
          'Proposta ' || v_prop.number, v_prop.id, v_lead.id, v_seller, v_user)
  ON CONFLICT DO NOTHING;
  RETURN v_customer;
END $$;
REVOKE ALL ON FUNCTION carteira_register_sale(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION carteira_register_sale(uuid) TO g360_app;

-- Curva ABC automática: faturamento dos últimos 12 meses de TODOS os clientes da
-- empresa (A = os que somam os primeiros 80%, B = os próximos 15%, C = o resto e
-- quem não comprou). Calculada sobre a empresa inteira, mas cada pessoa só recebe a
-- curva dos clientes que ela pode ver (vendedor: os dele). Não devolve valores de
-- clientes de outros vendedores.
CREATE FUNCTION carteira_abc() RETURNS TABLE (customer_id uuid, abc_auto text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  WITH rev AS (
    SELECT cu.id, cu.owner_id,
           coalesce(sum(p.amount_cents) FILTER (
             WHERE p.purchased_on > (now() AT TIME ZONE 'America/Sao_Paulo')::date - 365), 0)::numeric AS r
      FROM customers cu
      LEFT JOIN customer_purchases p ON p.customer_id = cu.id AND p.tenant_id = cu.tenant_id
     WHERE cu.tenant_id = app_current_tenant()
     GROUP BY cu.id, cu.owner_id),
  ranked AS (
    SELECT id, owner_id, r,
           sum(r) OVER (ORDER BY r DESC, id ROWS UNBOUNDED PRECEDING) - r AS before,
           sum(r) OVER () AS total
      FROM rev)
  SELECT id,
         CASE WHEN r = 0 OR total = 0 THEN 'C'
              WHEN before < total * 0.80 THEN 'A'
              WHEN before < total * 0.95 THEN 'B'
              ELSE 'C' END
    FROM ranked
   WHERE app_current_role() <> 'seller' OR owner_id = app_current_user()
$$;
REVOKE ALL ON FUNCTION carteira_abc() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION carteira_abc() TO g360_app;
