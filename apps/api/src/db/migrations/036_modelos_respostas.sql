-- 036_modelos_respostas.sql — Respostas rápidas e catálogo de modelos do WhatsApp
--
--  * wa_quick_replies: textos prontos da equipe, chamados no Atendimento digitando
--    "/atalho". Aceitam {nome} (primeiro nome do contato) e {vendedor} (quem atende),
--    trocados na tela antes de enviar; a pessoa sempre revisa o texto.
--  * wa_templates: modelos já aprovados na Meta, cadastrados aqui com um nome amigável e
--    o texto (com {{1}}, {{2}}...), para o vendedor escolher numa lista e preencher as
--    variáveis em vez de digitar o nome técnico. O envio continua pela rota de modelo.
--  Todos usam; criar, editar e excluir é do gerente ou acima (checado na API).
--
-- Dados existentes: nenhum é alterado (só tabelas novas).

CREATE TABLE wa_quick_replies (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL REFERENCES tenants(id),
  shortcut   text NOT NULL CHECK (shortcut ~ '^[a-z0-9_-]{1,30}$'),
  body       text NOT NULL CHECK (length(body) BETWEEN 1 AND 1000),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, shortcut),
  FOREIGN KEY (tenant_id, created_by) REFERENCES users (tenant_id, id) ON DELETE SET NULL (created_by)
);

CREATE TABLE wa_templates (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL REFERENCES tenants(id),
  name       text NOT NULL CHECK (name ~ '^[a-z0-9_]+$' AND length(name) <= 512),
  language   text NOT NULL CHECK (language ~ '^[a-z]{2,3}(_[A-Z]{2})?$'),
  label      text NOT NULL CHECK (length(label) BETWEEN 1 AND 80),
  body       text NOT NULL CHECK (length(body) BETWEEN 1 AND 1024),
  params     int  NOT NULL CHECK (params BETWEEN 0 AND 10),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name, language),
  FOREIGN KEY (tenant_id, created_by) REFERENCES users (tenant_id, id) ON DELETE SET NULL (created_by)
);

ALTER TABLE wa_quick_replies ENABLE ROW LEVEL SECURITY;
ALTER TABLE wa_templates     ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON wa_quick_replies TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY tenant_isolation ON wa_templates TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());

GRANT SELECT, INSERT, DELETE ON wa_quick_replies, wa_templates TO g360_app;
GRANT UPDATE (shortcut, body, updated_at) ON wa_quick_replies TO g360_app;
GRANT UPDATE (label, body, params) ON wa_templates TO g360_app;
GRANT SELECT ON wa_quick_replies, wa_templates TO g360_platform;
