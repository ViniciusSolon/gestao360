-- 052: Números de WhatsApp da empresa liberados por vendedor (Organização › Gestão de acesso)
--
-- Cada número da empresa fica:
--  - liberado para TODOS os vendedores (sellers_restricted = false — é o que já acontece hoje, padrão); ou
--  - liberado só para os vendedores escolhidos (sellers_restricted = true + wa_number_sellers).
-- O vendedor só escolhe/usa para conversas novas os números liberados para ele (o número próprio dele
-- sempre vale). Conversas que já estão com ele continuam onde estão.
-- Gerente, administrador e proprietário usam todos os números, como hoje.
--
-- Nada é apagado; todos os números começam liberados para todos (nada muda até o administrador escolher).

ALTER TABLE wa_numbers ADD COLUMN sellers_restricted boolean NOT NULL DEFAULT false;

CREATE TABLE wa_number_sellers (
  tenant_id  uuid NOT NULL REFERENCES tenants(id),
  number_id  uuid NOT NULL,
  user_id    uuid NOT NULL,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, number_id, user_id),
  FOREIGN KEY (tenant_id, number_id) REFERENCES wa_numbers (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX wa_number_sellers_user_idx ON wa_number_sellers (tenant_id, user_id);

ALTER TABLE wa_number_sellers ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON wa_number_sellers TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
-- Vendedor só lê as próprias liberações e não altera nada (quem escolhe é o administrador)
CREATE POLICY seller_read_own ON wa_number_sellers AS RESTRICTIVE TO g360_app
  USING (app_current_role() <> 'seller' OR user_id = app_current_user())
  WITH CHECK (app_current_role() <> 'seller');

GRANT SELECT, INSERT, DELETE ON wa_number_sellers TO g360_app;
GRANT SELECT ON wa_number_sellers TO g360_platform;
