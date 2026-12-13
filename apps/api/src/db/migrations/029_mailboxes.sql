-- 029_mailboxes.sql — Caixas de e-mail próprias: uma por vendedor + uma de marketing
--
-- Como funciona:
--  * Cada vendedor conecta o PRÓPRIO e-mail da empresa (ex.: lucas@empresa.com.br) por
--    IMAP (receber) e SMTP (enviar), com a senha da caixa (ou "senha de app" no Google).
--  * A empresa conecta UMA caixa de marketing (ex.: marketing@empresa.com.br), usada só
--    pelas campanhas: as respostas dos clientes caem nela e vão para o dono do lead.
--  * O worker lê a caixa de entrada (INBOX) de cada caixa a cada ~1 min, a partir do
--    momento da conexão (não importa o histórico antigo). Cada e-mail lido vira mensagem
--    da conversa do remetente; não duplica (id = caixa + UIDVALIDITY + UID, na coluna
--    provider_id que já é única por empresa).
--  * A resposta do vendedor sai pelo SMTP da caixa dele; sem caixa conectada, continua
--    saindo como hoje (Organização › Canais).
--  * A senha fica cifrada (AES-256-GCM, chave CHANNEL_SECRETS_KEY fora do banco) e nunca
--    volta para o navegador.
--  * Concorrência entre workers: "sync_locked_until" (o worker reserva a caixa com
--    FOR UPDATE SKIP LOCKED). Sem infraestrutura nova.
--
-- Isolamento: cada empresa só vê as suas caixas; o VENDEDOR só vê a própria.
-- Só cria tabela nova e uma coluna nova (vazia) em email_messages: não altera dados existentes.

CREATE TABLE user_mailboxes (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL REFERENCES tenants(id),
  kind              text NOT NULL CHECK (kind IN ('seller','marketing')),
  user_id           uuid,                       -- dono da caixa (vendedor); NULL na de marketing
  email             text NOT NULL CHECK (email = lower(email) AND length(email) BETWEEN 3 AND 254 AND email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  display_name      text NOT NULL CHECK (length(display_name) BETWEEN 1 AND 80),
  imap_host         text NOT NULL CHECK (imap_host ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$' AND imap_host !~ '^[0-9.]+$' AND length(imap_host) <= 253),
  imap_port         integer NOT NULL CHECK (imap_port = 993),
  smtp_host         text NOT NULL CHECK (smtp_host ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$' AND smtp_host !~ '^[0-9.]+$' AND length(smtp_host) <= 253),
  smtp_port         integer NOT NULL CHECK (smtp_port IN (465, 587)),
  username          text NOT NULL CHECK (length(username) BETWEEN 1 AND 254),
  secret_enc        text NOT NULL,              -- senha cifrada
  secret_hint       text,
  status            text NOT NULL DEFAULT 'active' CHECK (status IN ('active','error')),
  last_error        text CHECK (last_error IS NULL OR length(last_error) <= 500),
  -- Leitura da caixa (só o worker grava)
  uid_validity      text CHECK (uid_validity IS NULL OR uid_validity ~ '^\d{1,20}$'),
  last_uid          bigint NOT NULL DEFAULT 0 CHECK (last_uid >= 0),
  last_sync_at      timestamptz,
  sync_locked_until timestamptz,
  created_by        uuid,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK ((kind = 'seller') = (user_id IS NOT NULL)),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, created_by) REFERENCES users (tenant_id, id) ON DELETE SET NULL (created_by)
);
-- Uma caixa por vendedor, uma de marketing por empresa, e o mesmo endereço não entra duas vezes na empresa
CREATE UNIQUE INDEX user_mailboxes_seller_uq ON user_mailboxes (tenant_id, user_id) WHERE kind = 'seller';
CREATE UNIQUE INDEX user_mailboxes_marketing_uq ON user_mailboxes (tenant_id) WHERE kind = 'marketing';
CREATE UNIQUE INDEX user_mailboxes_email_uq ON user_mailboxes (tenant_id, email);
CREATE INDEX user_mailboxes_sync_idx ON user_mailboxes (last_sync_at NULLS FIRST);

-- De qual caixa o e-mail veio / saiu (NULL = Resend, como hoje)
ALTER TABLE email_messages ADD COLUMN mailbox_id uuid;
ALTER TABLE email_messages
  ADD CONSTRAINT email_messages_mailbox_fk FOREIGN KEY (tenant_id, mailbox_id)
  REFERENCES user_mailboxes (tenant_id, id) ON DELETE SET NULL (mailbox_id);

ALTER TABLE user_mailboxes ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON user_mailboxes TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
-- Vendedor: só a própria caixa (nem vê que a de marketing existe)
CREATE POLICY seller_own_mailbox ON user_mailboxes AS RESTRICTIVE TO g360_app
  USING (app_current_role() <> 'seller' OR user_id = app_current_user())
  WITH CHECK (app_current_role() <> 'seller' OR (kind = 'seller' AND user_id = app_current_user()));

-- API: conectar, trocar senha/servidor, desconectar. A leitura (uid/last_sync) é só do worker.
GRANT SELECT, INSERT, DELETE ON user_mailboxes TO g360_app;
GRANT UPDATE (email, display_name, imap_host, imap_port, smtp_host, smtp_port, username, secret_enc, secret_hint,
              status, last_error, uid_validity, last_uid, last_sync_at, updated_at) ON user_mailboxes TO g360_app;
GRANT SELECT, UPDATE ON user_mailboxes TO g360_platform;
