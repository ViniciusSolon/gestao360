-- 028_product_cost.sql — Custo do produto, invisível para vendedores
--
-- O custo fica numa tabela própria (product_costs), e não numa coluna de products,
-- para o próprio banco esconder o custo do vendedor: a regra RESTRICTIVE abaixo só
-- deixa ler/gravar quando a pessoa da sessão é gerente, administrador ou proprietário.
-- Mesmo que alguma tela ou rota esqueça o filtro, o vendedor recebe "nenhuma linha".
--
-- O custo é só informativo (margem na tela de produtos). Não altera preço, proposta,
-- imposto nem cobrança.
--
-- Dados existentes: nenhum é alterado. Produtos começam sem custo cadastrado.

CREATE TABLE product_costs (
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  product_id  uuid NOT NULL,
  cost_cents  bigint NOT NULL CHECK (cost_cents BETWEEN 0 AND 1000000000000),
  updated_by  uuid,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, product_id),
  FOREIGN KEY (tenant_id, product_id) REFERENCES products (tenant_id, id) ON DELETE CASCADE
);

ALTER TABLE product_costs ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON product_costs TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY managers_only ON product_costs AS RESTRICTIVE TO g360_app
  USING (app_current_role() IN ('manager','admin','owner'))
  WITH CHECK (app_current_role() IN ('manager','admin','owner'));

GRANT SELECT, INSERT, UPDATE, DELETE ON product_costs TO g360_app;
GRANT SELECT ON product_costs TO g360_platform;
