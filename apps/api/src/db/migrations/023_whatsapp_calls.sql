-- 023_whatsapp_calls.sql — Ligações pelo WhatsApp (API de chamadas da Meta), recebidas
--
-- Como funciona:
--  * O cliente liga para o número da empresa no WhatsApp. A Meta manda o aviso "connect"
--    para o mesmo webhook das mensagens (campo "calls"); o worker grava a ligação como
--    "tocando" com a oferta de conexão (SDP) e a liga à conversa/lead do número.
--  * Quem pode ver a conversa vê a ligação tocando. O PRIMEIRO que atender fica com ela
--    (UPDATE ... WHERE status = 'ringing': o banco garante que só um consegue).
--  * O áudio vai do navegador direto para a Meta (WebRTC). O servidor só sinaliza.
--  * O aviso "terminate" fecha a ligação (perdida, encerrada com duração, ou falha) e
--    apaga a oferta de conexão, que só serve durante o toque.
--
-- Isolamento: igual às conversas (migration 022): cada empresa só vê as suas ligações e o
-- VENDEDOR só vê as das conversas em que é o responsável.
-- Não altera dados existentes.

CREATE TABLE wa_calls (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id),
  conversation_id  uuid NOT NULL,
  wa_call_id       text NOT NULL CHECK (length(wa_call_id) BETWEEN 1 AND 200),
  direction        text NOT NULL CHECK (direction IN ('in','out')),
  status           text NOT NULL CHECK (status IN ('ringing','answering','active','ended','missed','rejected','failed')),
  sdp_offer        text CHECK (sdp_offer IS NULL OR length(sdp_offer) <= 20000),
  answered_by      uuid,
  started_at       timestamptz,
  ended_at         timestamptz,
  duration_seconds integer CHECK (duration_seconds IS NULL OR duration_seconds >= 0),
  error            text CHECK (error IS NULL OR length(error) <= 500),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, wa_call_id),   -- a Meta pode reenviar o mesmo aviso: não duplica
  FOREIGN KEY (tenant_id, conversation_id) REFERENCES wa_conversations (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, answered_by) REFERENCES users (tenant_id, id) ON DELETE SET NULL (answered_by)
);
CREATE INDEX wa_calls_ringing_idx ON wa_calls (tenant_id, created_at) WHERE status = 'ringing';
CREATE INDEX wa_calls_conv_idx ON wa_calls (conversation_id, created_at);

ALTER TABLE wa_calls ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON wa_calls TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY seller_own_calls ON wa_calls AS RESTRICTIVE TO g360_app
  USING (app_current_role() <> 'seller' OR EXISTS (SELECT 1 FROM wa_conversations c WHERE c.id = conversation_id))
  WITH CHECK (app_current_role() <> 'seller' OR EXISTS (SELECT 1 FROM wa_conversations c WHERE c.id = conversation_id));

-- API: vê as ligações, atende (fica com a ligação), recusa e desliga.
-- Quem CRIA a ligação e grava o fim dela é o worker (papel da plataforma).
GRANT SELECT ON wa_calls TO g360_app;
GRANT UPDATE (status, answered_by, started_at, ended_at, error, sdp_offer, updated_at) ON wa_calls TO g360_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON wa_calls TO g360_platform;
