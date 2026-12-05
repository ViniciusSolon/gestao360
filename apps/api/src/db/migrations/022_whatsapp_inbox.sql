-- 022_whatsapp_inbox.sql — Atendimento por WhatsApp (API oficial da Meta)
--
-- Como funciona:
--  * A Meta envia cada mensagem recebida para /api/webhooks/whatsapp. A rota confere a
--    assinatura (segredo do app Meta) e chama record_whatsapp_webhook, que SÓ coloca o
--    aviso numa fila (mesmo padrão do webhook de pagamento, migration 005).
--  * O worker processa a fila: descobre a empresa pelo número (phone_number_id), liga a
--    conversa ao lead pelo telefone (ou cria o lead), grava a mensagem e define o
--    responsável. Mensagem repetida pela Meta não duplica (id único por empresa).
--  * O vendedor responde pela tela; a resposta sai pela conta de WhatsApp da empresa.
--
-- Isolamento: cada empresa só vê as suas conversas; o VENDEDOR só vê as conversas em
-- que é o responsável (mesma regra dos leads, migration 018).
-- Não altera dados existentes.

CREATE TABLE wa_conversations (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            uuid NOT NULL REFERENCES tenants(id),
  phone                text NOT NULL CHECK (phone ~ '^[0-9]{10,15}$'),  -- número do cliente, só dígitos
  contact_name         text CHECK (contact_name IS NULL OR length(contact_name) <= 120),
  lead_id              uuid,
  assigned_to          uuid,
  status               text NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  unread_count         integer NOT NULL DEFAULT 0 CHECK (unread_count >= 0),
  last_inbound_at      timestamptz,   -- abre a janela de 24 h para responder livremente
  last_outbound_at     timestamptz,
  last_message_at      timestamptz,
  last_message_preview text CHECK (last_message_preview IS NULL OR length(last_message_preview) <= 200),
  created_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, phone),
  FOREIGN KEY (tenant_id, lead_id) REFERENCES leads (tenant_id, id) ON DELETE SET NULL (lead_id),
  FOREIGN KEY (tenant_id, assigned_to) REFERENCES users (tenant_id, id) ON DELETE SET NULL (assigned_to)
);
CREATE INDEX wa_conversations_list_idx ON wa_conversations (tenant_id, assigned_to, last_message_at DESC);
CREATE INDEX wa_conversations_lead_idx ON wa_conversations (lead_id);

CREATE TABLE wa_messages (
  id              bigserial PRIMARY KEY,
  tenant_id       uuid NOT NULL,
  conversation_id uuid NOT NULL,
  direction       text NOT NULL CHECK (direction IN ('in','out')),
  wa_message_id   text CHECK (wa_message_id IS NULL OR length(wa_message_id) <= 200),
  type            text NOT NULL CHECK (type IN ('text','template','image','audio','video','document','sticker','location','contacts','other')),
  body            text CHECK (body IS NULL OR length(body) <= 4096),
  template        text CHECK (template IS NULL OR (template ~ '^[a-z0-9_]+$' AND length(template) <= 512)),
  status          text NOT NULL CHECK (status IN ('received','sending','sent','delivered','read','failed')),
  error           text CHECK (error IS NULL OR length(error) <= 500),
  sent_by         uuid,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, wa_message_id),   -- a Meta pode reenviar o mesmo aviso: não duplica
  FOREIGN KEY (tenant_id, conversation_id) REFERENCES wa_conversations (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, sent_by) REFERENCES users (tenant_id, id) ON DELETE SET NULL (sent_by)
);
CREATE INDEX wa_messages_conv_idx ON wa_messages (conversation_id, id);
CREATE INDEX wa_messages_out_idx ON wa_messages (tenant_id, sent_by, created_at) WHERE direction = 'out';

-- Achar o lead pelo telefone (últimos 8 dígitos, depois confere o número inteiro)
CREATE INDEX leads_phone_tail_idx ON leads (tenant_id, right(regexp_replace(coalesce(phone, ''), '\D', '', 'g'), 8));

ALTER TABLE wa_conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE wa_messages      ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON wa_conversations TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY tenant_isolation ON wa_messages TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY seller_own_conversations ON wa_conversations AS RESTRICTIVE TO g360_app
  USING (app_current_role() <> 'seller' OR assigned_to = app_current_user())
  WITH CHECK (app_current_role() <> 'seller' OR assigned_to = app_current_user());
CREATE POLICY seller_own_messages ON wa_messages AS RESTRICTIVE TO g360_app
  USING (app_current_role() <> 'seller' OR EXISTS (SELECT 1 FROM wa_conversations c WHERE c.id = conversation_id))
  WITH CHECK (app_current_role() <> 'seller' OR EXISTS (SELECT 1 FROM wa_conversations c WHERE c.id = conversation_id));

-- API: lê, responde (grava a mensagem de saída), marca como lida, transfere e encerra.
-- Quem grava as mensagens RECEBIDAS é o worker (papel da plataforma).
GRANT SELECT ON wa_conversations, wa_messages TO g360_app;
GRANT UPDATE (assigned_to, status, unread_count, last_outbound_at, last_message_at, last_message_preview) ON wa_conversations TO g360_app;
GRANT INSERT ON wa_messages TO g360_app;
GRANT UPDATE (status, error, wa_message_id) ON wa_messages TO g360_app;
GRANT USAGE ON SEQUENCE wa_messages_id_seq TO g360_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON wa_conversations, wa_messages TO g360_platform;
GRANT USAGE ON SEQUENCE wa_messages_id_seq TO g360_platform;

-- Webhook da Meta (sem login): só enfileira o aviso para o worker. Não lê nada, não
-- escolhe o tipo do job e recusa corpo grande. A assinatura é conferida antes, na API.
CREATE FUNCTION record_whatsapp_webhook(p_payload jsonb) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_inserted integer;
BEGIN
  IF p_payload IS NULL OR octet_length(p_payload::text) > 524288 THEN
    RAISE EXCEPTION 'payload inválido' USING ERRCODE = '22023';
  END IF;
  INSERT INTO jobs (tenant_id, type, payload, dedupe_key)
  VALUES (NULL, 'whatsapp.webhook', p_payload, 'wa:' || md5(p_payload::text))
  ON CONFLICT (dedupe_key) DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  RETURN v_inserted > 0;
END $$;
REVOKE ALL ON FUNCTION record_whatsapp_webhook(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION record_whatsapp_webhook(jsonb) TO g360_app;
