-- 073: Trilha de auditoria da liberação do pedido pelo crédito (Lever Gestão › Cadastros › Clientes)
--
-- O pedido "é liberado" quando sai da primeira fase (a trava do crédito, migration 053). Até aqui
-- só o audit_log genérico guardava "order.stage_changed", sem o crédito do momento. Na análise de
-- crédito o disponível podia aparecer negativo sem ninguém saber o porquê.
--
-- credit_releases guarda, uma vez por pedido (a primeira saída da primeira fase):
--   quem liberou, quando, o limite, o usado e o disponível do cliente naquele instante e o tipo:
--     'no_credit'  = crédito não liberado (limite R$ 0)            → "liberado sem crédito"
--     'over_limit' = com o pedido o usado passou do limite          → "liberado acima do crédito"
--     'within'     = coube no crédito
--
-- É uma trilha: o app só insere (sem UPDATE/DELETE) e só em nome de quem está logado.
-- Vendedor vê só as liberações dos pedidos dele (mesma regra de orders, migration 051).
-- Só acrescenta uma tabela; nada é apagado e nenhum dado existente muda.

CREATE TABLE credit_releases (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL REFERENCES tenants(id),
  order_id          uuid NOT NULL,
  customer_id       uuid,
  released_by       uuid,
  released_at       timestamptz NOT NULL DEFAULT now(),
  kind              text NOT NULL CHECK (kind IN ('no_credit','over_limit','within')),
  limit_cents       bigint NOT NULL CHECK (limit_cents >= 0),
  used_cents        bigint NOT NULL,
  order_total_cents bigint NOT NULL,
  stage_name        text CHECK (stage_name IS NULL OR length(stage_name) <= 60),
  UNIQUE (tenant_id, order_id),
  FOREIGN KEY (tenant_id, order_id) REFERENCES orders (tenant_id, id),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES customers (tenant_id, id),
  FOREIGN KEY (tenant_id, released_by) REFERENCES users (tenant_id, id) ON DELETE SET NULL (released_by)
);
CREATE INDEX credit_releases_customer_idx ON credit_releases (tenant_id, customer_id, released_at);

ALTER TABLE credit_releases ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON credit_releases TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
-- Só registra em nome de quem está logado
CREATE POLICY own_insert ON credit_releases AS RESTRICTIVE FOR INSERT TO g360_app
  WITH CHECK (released_by = app_current_user());
CREATE POLICY seller_own_releases ON credit_releases AS RESTRICTIVE FOR SELECT TO g360_app
  USING (app_current_role() <> 'seller' OR EXISTS (
    SELECT 1 FROM orders o JOIN proposals p ON p.id = o.proposal_id WHERE o.id = order_id AND p.owner_id = app_current_user()));

GRANT SELECT, INSERT ON credit_releases TO g360_app;
GRANT SELECT ON credit_releases TO g360_platform;
