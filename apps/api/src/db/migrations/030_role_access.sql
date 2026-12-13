-- 030_role_access.sql — Gestão de acesso: o que cada cargo vê no menu e em que ordem
--
-- Uma linha por empresa e cargo (vendedor, gerente, administrador). O proprietário não tem
-- linha: vê tudo, sempre (ninguém tranca a empresa para fora da própria configuração).
--   * items: { "<chave do item>": true/false } — só o que difere do padrão do cargo.
--     "true" pode LIBERAR para o cargo um item que hoje é de gerente (lista fechada no
--     servidor: Saúde da carteira, Indicadores › Gestão, Campanhas). Itens sensíveis
--     (Usuários, Canais, Gestão de acesso, Gestão de metas) nunca descem de cargo.
--   * menu_order: ordem das chaves do menu (grupos e abas) para este cargo.
-- O servidor valida tudo isso antes de gravar e confere de novo a cada requisição
-- das telas liberadas/escondidas; as regras de visibilidade do banco (vendedor só vê os
-- próprios leads/clientes) continuam valendo para qualquer tela liberada.
--
-- Só cria tabela nova: não altera dados existentes.

CREATE TABLE role_access (
  tenant_id  uuid NOT NULL REFERENCES tenants(id),
  role       text NOT NULL CHECK (role IN ('seller','manager','admin')),
  items      jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(items) = 'object'),
  menu_order jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(menu_order) = 'array' AND jsonb_array_length(menu_order) <= 100),
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, role),
  FOREIGN KEY (tenant_id, updated_by) REFERENCES users (tenant_id, id) ON DELETE SET NULL (updated_by)
);

ALTER TABLE role_access ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON role_access TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
-- Todos da empresa leem (cada um precisa da config do próprio cargo); só administrador ou proprietário grava
CREATE POLICY admins_write ON role_access AS RESTRICTIVE FOR INSERT TO g360_app
  WITH CHECK (app_current_role() IN ('admin','owner'));
CREATE POLICY admins_update ON role_access AS RESTRICTIVE FOR UPDATE TO g360_app
  USING (app_current_role() IN ('admin','owner')) WITH CHECK (app_current_role() IN ('admin','owner'));

GRANT SELECT, INSERT ON role_access TO g360_app;
GRANT UPDATE (items, menu_order, updated_by, updated_at) ON role_access TO g360_app;
GRANT SELECT ON role_access TO g360_platform;
