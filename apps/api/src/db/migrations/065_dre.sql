-- Lever Gestão › Financeiro › DRE.
-- Cada categoria de receita e de despesa (fin_options) cai numa linha do demonstrativo; a empresa
-- escolhe qual (vazio = padrão: receita bruta para receitas, despesas operacionais para despesas).
-- "outside" = fora do resultado (aporte, empréstimo, retirada de sócio, compra de equipamento).

ALTER TABLE fin_options
  ADD COLUMN dre_group text,
  ADD CONSTRAINT fin_options_dre_group CHECK (
    dre_group IS NULL
    OR (kind = 'category_in' AND dre_group IN ('revenue', 'financial_in', 'other_in', 'outside'))
    OR (kind = 'category_out' AND dre_group IN ('deduction', 'cogs', 'opex', 'financial_out', 'other_out', 'income_tax', 'outside'))
  );
GRANT UPDATE (dre_group) ON fin_options TO g360_app;

-- Categorias iniciais com linha própria (as que a empresa ainda tem com o nome padrão)
UPDATE fin_options SET dre_group = 'cogs' WHERE kind = 'category_out' AND lower(btrim(name)) = 'fornecedores';
UPDATE fin_options SET dre_group = 'deduction' WHERE kind = 'category_out' AND lower(btrim(name)) = 'impostos e taxas';
UPDATE fin_options SET dre_group = 'other_in' WHERE kind = 'category_in' AND lower(btrim(name)) = 'outras receitas';

-- Custo das vendas: pelo estoque (quantidade vendida × custo do produto; as compras de mercadoria
-- ficam fora do resultado) ou pelas despesas das categorias de custo.
CREATE TABLE dre_settings (
  tenant_id    uuid PRIMARY KEY REFERENCES tenants(id),
  cogs_source  text NOT NULL DEFAULT 'stock' CHECK (cogs_source IN ('stock', 'expenses')),
  updated_by   uuid,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, updated_by) REFERENCES users (tenant_id, id) ON DELETE SET NULL (updated_by)
);
ALTER TABLE dre_settings ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON dre_settings TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY manager_writes ON dre_settings AS RESTRICTIVE FOR INSERT TO g360_app
  WITH CHECK (app_current_role() IN ('owner', 'admin', 'manager'));
CREATE POLICY manager_updates ON dre_settings AS RESTRICTIVE FOR UPDATE TO g360_app
  USING (app_current_role() IN ('owner', 'admin', 'manager'));
GRANT SELECT, INSERT ON dre_settings TO g360_app;
GRANT UPDATE (cogs_source, updated_by, updated_at) ON dre_settings TO g360_app;
GRANT SELECT ON dre_settings TO g360_platform;
