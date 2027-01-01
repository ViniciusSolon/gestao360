-- 074: Régua de cobrança (Lever Gestão › Financeiro › Régua)
--
-- Lembretes das parcelas a receber (receivables, 055/057) antes do vencimento, no dia e depois,
-- por WhatsApp e/ou e-mail. Quanto maior o risco de atraso do cliente (calculado pelo histórico
-- de pagamento, apps/api/src/lib/payment-risk.ts), mais cedo sai o lembrete.
--
-- * dunning_settings: uma linha por empresa. Desligada por padrão: nada sai sem alguém ligar.
-- * dunning_messages: textos editáveis de cada etapa (antes, no dia, depois) e canal. Sem linha,
--   vale o texto padrão do código (apps/api/src/modules/dunning.ts).
-- * dunning_sends: histórico do que a régua fez com cada parcela (enviou, pulou e por quê).
--   A chave única (parcela, etapa, canal) garante um lembrete só, mesmo com N workers. Só o
--   worker grava (sessão sem usuário); a tela só lê. O texto enviado fica guardado.
--
-- O envio reaproveita o Atendimento: a mensagem entra na conversa do contato (wa_messages /
-- email_messages) e sai pela fila das automações (jobs leverai.whatsapp / leverai.email), que
-- conferem de novo o descadastro (contact_opt_outs) antes de chamar o provedor.
--
-- Só cria tabelas; nada existente é apagado ou alterado.

CREATE TABLE dunning_settings (
  tenant_id           uuid PRIMARY KEY REFERENCES tenants(id),
  enabled             boolean NOT NULL DEFAULT false,
  channel             text NOT NULL DEFAULT 'both' CHECK (channel IN ('whatsapp', 'email', 'both')),
  -- dias antes do vencimento, por risco; cliente sem histórico usa o de risco médio
  days_before_low     smallint NOT NULL DEFAULT 1 CHECK (days_before_low BETWEEN 0 AND 30),
  days_before_medium  smallint NOT NULL DEFAULT 3 CHECK (days_before_medium BETWEEN 0 AND 30),
  days_before_high    smallint NOT NULL DEFAULT 7 CHECK (days_before_high BETWEEN 0 AND 30),
  on_due              boolean NOT NULL DEFAULT true,
  -- lembrete depois do vencimento (null = não manda)
  days_after          smallint DEFAULT 3 CHECK (days_after IS NULL OR days_after BETWEEN 1 AND 60),
  -- a partir de que hora (Brasília) os lembretes do dia saem
  send_hour           smallint NOT NULL DEFAULT 9 CHECK (send_hour BETWEEN 6 AND 20),
  -- WhatsApp fora da janela de 24 h só vai como modelo aprovado pela Meta
  wa_template         text CHECK (wa_template IS NULL OR (wa_template ~ '^[a-z0-9_]+$' AND length(wa_template) <= 512)),
  wa_language         text CHECK (wa_language IS NULL OR wa_language ~ '^[a-z]{2}(_[A-Z]{2})?$'),
  updated_by          uuid,
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CHECK (days_before_low <= days_before_medium AND days_before_medium <= days_before_high),
  FOREIGN KEY (tenant_id, updated_by) REFERENCES users (tenant_id, id) ON DELETE SET NULL (updated_by)
);

CREATE TABLE dunning_messages (
  tenant_id  uuid NOT NULL REFERENCES tenants(id),
  step       text NOT NULL CHECK (step IN ('before', 'due', 'after')),
  channel    text NOT NULL CHECK (channel IN ('whatsapp', 'email')),
  subject    text CHECK (subject IS NULL OR length(btrim(subject)) BETWEEN 1 AND 200),
  body       text NOT NULL CHECK (length(btrim(body)) BETWEEN 1 AND 4000),
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, step, channel),
  CHECK (channel = 'whatsapp' OR subject IS NOT NULL),
  FOREIGN KEY (tenant_id, updated_by) REFERENCES users (tenant_id, id) ON DELETE SET NULL (updated_by)
);

CREATE TABLE dunning_sends (
  id               bigserial PRIMARY KEY,
  tenant_id        uuid NOT NULL REFERENCES tenants(id),
  receivable_id    uuid NOT NULL,
  customer_id      uuid NOT NULL,
  step             text NOT NULL CHECK (step IN ('before', 'due', 'after')),
  channel          text NOT NULL CHECK (channel IN ('whatsapp', 'email')),
  due_date         date NOT NULL,
  risk_level       text CHECK (risk_level IN ('low', 'medium', 'high')),
  risk_reason      text CHECK (risk_reason IS NULL OR length(risk_reason) <= 500),
  address          text CHECK (address IS NULL OR length(address) <= 254),
  subject          text CHECK (subject IS NULL OR length(subject) <= 200),
  body             text CHECK (body IS NULL OR length(body) <= 4096),
  -- queued: entrou na fila do Atendimento (a situação final é a da mensagem); skipped: não saiu
  status           text NOT NULL CHECK (status IN ('queued', 'skipped')),
  note             text CHECK (note IS NULL OR length(note) <= 300),
  wa_message_id    bigint,
  email_message_id bigint,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, receivable_id, step, channel),
  FOREIGN KEY (tenant_id, receivable_id) REFERENCES receivables (tenant_id, id),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES customers (tenant_id, id)
);
CREATE INDEX dunning_sends_list_idx ON dunning_sends (tenant_id, created_at DESC);
CREATE INDEX dunning_sends_customer_idx ON dunning_sends (tenant_id, customer_id);

ALTER TABLE dunning_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE dunning_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE dunning_sends ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON dunning_settings TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY tenant_isolation ON dunning_messages TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY tenant_isolation ON dunning_sends TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
-- Régua: gerente para cima lê e configura; vendedor não vê
CREATE POLICY manager_dunning_settings ON dunning_settings AS RESTRICTIVE TO g360_app
  USING (app_current_role() IN ('owner', 'admin', 'manager')) WITH CHECK (app_current_role() IN ('owner', 'admin', 'manager'));
CREATE POLICY manager_dunning_messages ON dunning_messages AS RESTRICTIVE TO g360_app
  USING (app_current_role() IN ('owner', 'admin', 'manager')) WITH CHECK (app_current_role() IN ('owner', 'admin', 'manager'));
CREATE POLICY manager_dunning_sends ON dunning_sends AS RESTRICTIVE TO g360_app
  USING (app_current_role() IN ('owner', 'admin', 'manager'));
-- Histórico: só a régua (worker, sessão sem usuário) grava; ninguém logado inventa envio
CREATE POLICY system_writes_dunning_sends ON dunning_sends AS RESTRICTIVE FOR INSERT TO g360_app
  WITH CHECK (app_current_user() IS NULL);

GRANT SELECT, INSERT, UPDATE ON dunning_settings TO g360_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON dunning_messages TO g360_app;
GRANT SELECT, INSERT ON dunning_sends TO g360_app;
GRANT USAGE ON SEQUENCE dunning_sends_id_seq TO g360_app;
GRANT SELECT ON dunning_settings, dunning_messages, dunning_sends TO g360_platform;
