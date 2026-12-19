-- 042_meta_embedded_signup.sql — Conectar com a Meta (cadastro incorporado) e modelos da Meta
--
--  * wa_numbers.waba_id: conta do WhatsApp Business (WABA) do número. Vem sozinha no
--    "Conectar com a Meta"; nos números manuais pode ser informada para sincronizar modelos.
--  * wa_numbers.pin_enc: PIN de verificação em duas etapas que a Lever define ao registrar o
--    número na Cloud API (cifrado como o token; nunca volta para a tela).
--  * wa_templates: dados da Meta (id, status de aprovação, categoria, motivo da recusa).
--    Modelo com meta_id NULL = cadastrado à mão, como antes (continua valendo).
--    sendable = false: o modelo tem partes que a Lever ainda não preenche no envio
--    (cabeçalho com mídia/variável, botão com variável, mais de 10 variáveis).
--
-- Dados existentes: nada é apagado nem alterado; as colunas novas começam vazias.

ALTER TABLE wa_numbers ADD COLUMN waba_id text CHECK (waba_id IS NULL OR waba_id ~ '^\d{5,30}$');
ALTER TABLE wa_numbers ADD COLUMN pin_enc text;

ALTER TABLE wa_templates
  ADD COLUMN waba_id         text CHECK (waba_id IS NULL OR waba_id ~ '^\d{5,30}$'),
  ADD COLUMN meta_id         text CHECK (meta_id IS NULL OR meta_id ~ '^\d{1,30}$'),
  ADD COLUMN status          text CHECK (status IS NULL OR status ~ '^[A-Z_]{1,30}$'),
  ADD COLUMN category        text CHECK (category IS NULL OR category IN ('MARKETING', 'UTILITY', 'AUTHENTICATION')),
  ADD COLUMN rejected_reason text CHECK (rejected_reason IS NULL OR length(rejected_reason) <= 500),
  ADD COLUMN sendable        boolean NOT NULL DEFAULT true,
  ADD COLUMN synced_at       timestamptz;

-- o mesmo modelo da Meta só uma vez por empresa
CREATE UNIQUE INDEX wa_templates_meta_uq ON wa_templates (tenant_id, meta_id) WHERE meta_id IS NOT NULL;
-- o aviso de aprovação/recusa da Meta (webhook) acha o modelo pelo id
CREATE INDEX wa_templates_meta_idx ON wa_templates (meta_id) WHERE meta_id IS NOT NULL;

-- A sincronização (sessão do gerente) atualiza os dados vindos da Meta
GRANT UPDATE (waba_id, meta_id, status, category, rejected_reason, sendable, synced_at) ON wa_templates TO g360_app;
-- O aviso de aprovação/recusa (webhook, no worker) só mexe no status
GRANT UPDATE (status, rejected_reason, synced_at) ON wa_templates TO g360_platform;
