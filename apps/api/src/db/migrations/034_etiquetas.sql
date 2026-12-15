-- 034_etiquetas.sql — Etiquetas dos leads (Atendimento e CRM)
--
--  * tags: etiquetas livres da empresa (ex.: VIP, urgente, indicação), com cor.
--    Nome único por empresa sem diferenciar maiúsculas. Todos criam e usam; editar e
--    excluir é do gerente ou acima (checado na API).
--  * lead_tags: quais etiquetas cada lead tem (várias por lead).
--    O vendedor só vê/põe/tira etiquetas dos leads que ele enxerga (os dele, regra 018).
--  * A etapa do funil NÃO vira linha aqui: ela é mostrada como etiqueta a partir da
--    própria etapa do lead, então muda sozinha quando o lead muda de etapa no CRM.
--
-- Dados existentes: nenhum é alterado ou apagado (só tabelas novas).

CREATE TABLE tags (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL REFERENCES tenants(id),
  name       text NOT NULL CHECK (length(name) BETWEEN 1 AND 40),
  color      text NOT NULL CHECK (color ~ '^#[0-9a-f]{6}$'),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES users (tenant_id, id) ON DELETE SET NULL (created_by)
);
CREATE UNIQUE INDEX tags_name_uq ON tags (tenant_id, lower(name));

CREATE TABLE lead_tags (
  tenant_id  uuid NOT NULL,
  lead_id    uuid NOT NULL,
  tag_id     uuid NOT NULL,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (lead_id, tag_id),
  FOREIGN KEY (tenant_id, lead_id) REFERENCES leads (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, tag_id) REFERENCES tags (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, created_by) REFERENCES users (tenant_id, id) ON DELETE SET NULL (created_by)
);
CREATE INDEX lead_tags_tag_idx ON lead_tags (tenant_id, tag_id);

ALTER TABLE tags      ENABLE ROW LEVEL SECURITY;
ALTER TABLE lead_tags ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tags TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY tenant_isolation ON lead_tags TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
-- Vendedor: só nos leads que ele enxerga (a consulta a leads já aplica a regra dele)
CREATE POLICY seller_visible_leads ON lead_tags AS RESTRICTIVE TO g360_app
  USING (app_current_role() <> 'seller' OR EXISTS (SELECT 1 FROM leads l WHERE l.id = lead_id))
  WITH CHECK (app_current_role() <> 'seller' OR EXISTS (SELECT 1 FROM leads l WHERE l.id = lead_id));

GRANT SELECT, INSERT, DELETE ON tags TO g360_app;
GRANT UPDATE (name, color) ON tags TO g360_app;
GRANT SELECT, INSERT, DELETE ON lead_tags TO g360_app;
GRANT SELECT ON tags, lead_tags TO g360_platform;
