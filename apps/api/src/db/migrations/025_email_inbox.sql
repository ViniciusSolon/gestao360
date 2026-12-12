-- 025_email_inbox.sql — Caixa de e-mail do Atendimento (receber e responder clientes)
--
-- Como funciona:
--  * Os e-mails chegam num domínio de recebimento da plataforma (ex.: in.lever360.com.br),
--    configurado na Resend. A Resend avisa /api/webhooks/email; a rota confere a assinatura
--    e chama record_email_webhook, que SÓ coloca o aviso na fila (mesmo padrão do WhatsApp).
--  * Dois tipos de endereço levam à empresa certa:
--      - c-<código>@dominio : resposta do cliente a um e-mail que a empresa mandou pelo
--        sistema (vai no "Responder para"). O código é da conversa.
--      - a-<código>@dominio : endereço de encaminhamento da empresa. A empresa configura o
--        próprio e-mail de atendimento (ex.: vendas@empresa.com) para encaminhar para ele.
--    Os códigos são aleatórios (não usam e-mail, CPF nem outro dado pessoal).
--  * O worker busca o conteúdo na Resend, acha/cria a conversa do remetente na empresa,
--    liga ao lead pelo e-mail e grava a mensagem. Aviso repetido não duplica (id da Resend).
--  * A resposta sai pela conta de e-mail da empresa (Organização › Canais), com o
--    "Responder para" apontando para a conversa.
--
-- Isolamento: cada empresa só vê as suas conversas; o VENDEDOR só vê as conversas em que
-- é o responsável (mesma regra do WhatsApp, migration 022).
-- Só cria tabelas novas: não altera dados existentes.

CREATE TABLE email_inboxes (
  tenant_id  uuid PRIMARY KEY REFERENCES tenants(id),
  token      text NOT NULL UNIQUE CHECK (token ~ '^[a-z0-9]{16,32}$'),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE email_conversations (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            uuid NOT NULL REFERENCES tenants(id),
  email                text NOT NULL CHECK (email = lower(email) AND length(email) BETWEEN 3 AND 254 AND email ~ '^[^@\s]+@[^@\s]+$'),
  contact_name         text CHECK (contact_name IS NULL OR length(contact_name) <= 120),
  reply_token          text NOT NULL UNIQUE CHECK (reply_token ~ '^[a-z0-9]{16,32}$'),
  lead_id              uuid,
  assigned_to          uuid,
  status               text NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  unread_count         integer NOT NULL DEFAULT 0 CHECK (unread_count >= 0),
  last_subject         text CHECK (last_subject IS NULL OR length(last_subject) <= 998),
  last_inbound_at      timestamptz,
  last_outbound_at     timestamptz,
  last_message_at      timestamptz,
  last_message_preview text CHECK (last_message_preview IS NULL OR length(last_message_preview) <= 200),
  created_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, email),
  FOREIGN KEY (tenant_id, lead_id) REFERENCES leads (tenant_id, id) ON DELETE SET NULL (lead_id),
  FOREIGN KEY (tenant_id, assigned_to) REFERENCES users (tenant_id, id) ON DELETE SET NULL (assigned_to)
);
CREATE INDEX email_conversations_list_idx ON email_conversations (tenant_id, assigned_to, last_message_at DESC);
CREATE INDEX email_conversations_lead_idx ON email_conversations (lead_id);

CREATE TABLE email_messages (
  id              bigserial PRIMARY KEY,
  tenant_id       uuid NOT NULL,
  conversation_id uuid NOT NULL,
  direction       text NOT NULL CHECK (direction IN ('in','out')),
  provider_id     text CHECK (provider_id IS NULL OR length(provider_id) <= 200),   -- id da Resend
  message_id      text CHECK (message_id IS NULL OR length(message_id) <= 998),     -- cabeçalho Message-ID (encadear respostas)
  from_email      text NOT NULL CHECK (length(from_email) <= 254),
  from_name       text CHECK (from_name IS NULL OR length(from_name) <= 120),
  to_emails       text[] NOT NULL DEFAULT '{}' CHECK (cardinality(to_emails) <= 50),
  cc_emails       text[] NOT NULL DEFAULT '{}' CHECK (cardinality(cc_emails) <= 50),
  subject         text CHECK (subject IS NULL OR length(subject) <= 998),
  body_text       text CHECK (body_text IS NULL OR length(body_text) <= 100000),
  body_html       text CHECK (body_html IS NULL OR length(body_html) <= 300000),
  attachments     jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(attachments) = 'array'),  -- só nome, tipo e tamanho
  status          text NOT NULL CHECK (status IN ('received','sending','sent','failed')),
  error           text CHECK (error IS NULL OR length(error) <= 500),
  sent_by         uuid,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, provider_id),   -- a Resend pode reenviar o mesmo aviso: não duplica
  FOREIGN KEY (tenant_id, conversation_id) REFERENCES email_conversations (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, sent_by) REFERENCES users (tenant_id, id) ON DELETE SET NULL (sent_by)
);
CREATE INDEX email_messages_conv_idx ON email_messages (conversation_id, id);
CREATE INDEX email_messages_out_idx ON email_messages (tenant_id, sent_by, created_at) WHERE direction = 'out';

-- Achar o lead pelo e-mail
CREATE INDEX leads_email_lower_idx ON leads (tenant_id, lower(email)) WHERE email IS NOT NULL;

ALTER TABLE email_inboxes       ENABLE ROW LEVEL SECURITY;
ALTER TABLE email_conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE email_messages      ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON email_inboxes TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY tenant_isolation ON email_conversations TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY tenant_isolation ON email_messages TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY seller_own_conversations ON email_conversations AS RESTRICTIVE TO g360_app
  USING (app_current_role() <> 'seller' OR assigned_to = app_current_user())
  WITH CHECK (app_current_role() <> 'seller' OR assigned_to = app_current_user());
CREATE POLICY seller_own_messages ON email_messages AS RESTRICTIVE TO g360_app
  USING (app_current_role() <> 'seller' OR EXISTS (SELECT 1 FROM email_conversations c WHERE c.id = conversation_id))
  WITH CHECK (app_current_role() <> 'seller' OR EXISTS (SELECT 1 FROM email_conversations c WHERE c.id = conversation_id));

-- API: lê, cria o endereço de encaminhamento, abre conversa com um lead (e-mail novo), liga a conversa
-- ao lead criado pela tela,
-- responde, marca como lida, transfere e encerra.
-- Quem grava os e-mails RECEBIDOS é o worker (papel da plataforma).
GRANT SELECT, INSERT ON email_inboxes TO g360_app;
GRANT SELECT, INSERT ON email_conversations TO g360_app;
GRANT UPDATE (lead_id, assigned_to, status, unread_count, last_subject, last_outbound_at, last_message_at, last_message_preview) ON email_conversations TO g360_app;
GRANT SELECT, INSERT ON email_messages TO g360_app;
GRANT UPDATE (status, error, provider_id) ON email_messages TO g360_app;
GRANT USAGE ON SEQUENCE email_messages_id_seq TO g360_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON email_inboxes, email_conversations, email_messages TO g360_platform;
GRANT USAGE ON SEQUENCE email_messages_id_seq TO g360_platform;

-- Webhook da Resend (sem login): só enfileira o aviso para o worker. Não lê nada, não
-- escolhe o tipo do job e recusa corpo grande. A assinatura é conferida antes, na API.
-- A chave de repetição é o id do e-mail na Resend (não usa dado pessoal).
CREATE FUNCTION record_email_webhook(p_email_id text, p_payload jsonb) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_inserted integer;
BEGIN
  IF p_email_id IS NULL OR p_email_id !~ '^[A-Za-z0-9_-]{1,100}$' THEN
    RAISE EXCEPTION 'id inválido' USING ERRCODE = '22023';
  END IF;
  IF p_payload IS NULL OR octet_length(p_payload::text) > 262144 THEN
    RAISE EXCEPTION 'payload inválido' USING ERRCODE = '22023';
  END IF;
  INSERT INTO jobs (tenant_id, type, payload, dedupe_key)
  VALUES (NULL, 'email.received', p_payload, 'em:' || p_email_id)
  ON CONFLICT (dedupe_key) DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  RETURN v_inserted > 0;
END $$;
REVOKE ALL ON FUNCTION record_email_webhook(text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION record_email_webhook(text, jsonb) TO g360_app;
