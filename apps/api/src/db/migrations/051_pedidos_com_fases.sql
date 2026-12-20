-- 051: Pedidos com fases (kanban de pedidos) e mais de uma venda por lead
--
-- 1) Toda proposta aceita vira um PEDIDO (tabela orders, um por proposta). O pedido anda por
--    FASES que cada empresa cadastra na aba Pedidos (order_stages = colunas do kanban de pedidos).
--    Enquanto a empresa não cadastrar as fases, a aba mostra só o aviso para cadastrar.
-- 2) O mesmo lead pode ter mais de uma venda (decisão do dono do produto): sai a regra
--    "uma proposta aceita por lead". A Carteira já registra cada proposta aceita como uma compra
--    (customer_purchases_proposal_uq continua impedindo a mesma proposta contar duas vezes).
--
-- Nada é apagado. Propostas já aceitas ganham o pedido delas, sem fase (vão para a primeira
-- coluna quando a empresa cadastrar as fases).

DROP INDEX proposals_one_accepted_per_lead_uq;

CREATE TABLE order_stages (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL REFERENCES tenants(id),
  name       text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 60),
  position   integer NOT NULL DEFAULT 0 CHECK (position BETWEEN 0 AND 1000),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);
CREATE UNIQUE INDEX order_stages_name_uq ON order_stages (tenant_id, lower(btrim(name)));

CREATE TABLE orders (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  proposal_id uuid NOT NULL,
  stage_id    uuid,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, proposal_id),
  FOREIGN KEY (tenant_id, proposal_id) REFERENCES proposals (tenant_id, id),
  FOREIGN KEY (tenant_id, stage_id) REFERENCES order_stages (tenant_id, id)
);
CREATE INDEX orders_stage_idx ON orders (tenant_id, stage_id);

ALTER TABLE order_stages ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON order_stages TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY tenant_isolation ON orders TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
-- Vendedor: só os pedidos das propostas dele (mesma regra das propostas, migration 018)
CREATE POLICY seller_own_orders ON orders AS RESTRICTIVE TO g360_app
  USING (app_current_role() <> 'seller' OR EXISTS (SELECT 1 FROM proposals p WHERE p.id = proposal_id AND p.owner_id = app_current_user()))
  WITH CHECK (app_current_role() <> 'seller' OR EXISTS (SELECT 1 FROM proposals p WHERE p.id = proposal_id AND p.owner_id = app_current_user()));

GRANT SELECT, INSERT, DELETE ON order_stages TO g360_app;
GRANT UPDATE (name, position) ON order_stages TO g360_app;
GRANT SELECT, INSERT ON orders TO g360_app;
GRANT UPDATE (stage_id, updated_at) ON orders TO g360_app;
GRANT SELECT ON order_stages, orders TO g360_platform;

-- Pedidos das propostas que já foram aceitas
INSERT INTO orders (tenant_id, proposal_id, created_at, updated_at)
SELECT tenant_id, id, coalesce(decided_at, now()), coalesce(decided_at, now())
  FROM proposals WHERE status = 'accepted'
ON CONFLICT DO NOTHING;
