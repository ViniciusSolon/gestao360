-- 017_lead_recurring.sql — classificar o lead como cliente recorrente (compra de novo) ou não
-- Dados existentes: todos os leads começam como "não recorrente". Nada é apagado.
-- A API já tem permissão de UPDATE na tabela leads (002), então não há GRANT novo.
ALTER TABLE leads ADD COLUMN is_recurring boolean NOT NULL DEFAULT false;
CREATE INDEX leads_tenant_recurring_idx ON leads (tenant_id) WHERE is_recurring;
