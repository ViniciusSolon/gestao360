-- 045: Automações — usuário "Automação", gatilhos novos e blocos novos
--
-- Nada é apagado. Só colunas e tabelas novas, duas colunas que passam a aceitar vazio
-- (com regra que garante o autor) e uma ligação que deixa de apagar o histórico.
--
-- 1) Usuário "Automação" (as ações deixam de rodar em nome de quem salvou)
--    * O motor marca a transação com app.automation_name (SET LOCAL, só dentro dela).
--    * lead_events.automation_name e activities.automation_name pegam esse nome sozinhos
--      (DEFAULT), então o histórico mostra "Automação: <nome do fluxo>".
--    * activities.created_by passa a aceitar vazio SÓ quando a atividade é de uma automação
--      (CHECK activities_author_ck): toda atividade continua tendo autor.
--
-- 2) Execuções sem lead e histórico preservado
--    * automation_runs.lead_id / automation_logs.lead_id aceitam vazio: o gatilho "Conexão
--      desconectada" não tem lead.
--    * automation_runs.context (variáveis da execução) passa de 8 KB para 64 KB, para caber o
--      corpo do webhook de entrada (até 32 KB) e as respostas dos blocos API e IA.
--    * Antes, apagar um lead apagava as execuções dele (ON DELETE CASCADE) e o log sumia. Agora
--      a execução fica, com o lead vazio (ON DELETE SET NULL) — inclusive quando a própria
--      automação apaga o lead (ação "Deletar lead").
--
-- 3) Gatilhos novos
--    * leads.birth_date: data de nascimento do lead (gatilho "Aniversário do lead").
--    * automations.schedule_last_slot: último horário já disparado da "Execução agendada"
--      (o worker não repete o mesmo horário; a execução também é única por lead e horário).
--    * Webhook HTTP de entrada: chave guardada só como hash (sha256), limite de chamadas por
--      minuto contado no banco (automation_webhook_hits) e uma função SECURITY DEFINER que
--      confere chave + limite e enfileira o job (mesmo padrão dos outros webhooks).
--
-- 4) Blocos novos
--    * notifications: avisos dentro do sistema (ação "Enviar notificação"). Cada pessoa vê e
--      marca como lida só as suas.
--    * ai_usage: chamadas de IA por empresa e por dia (bloco IA), base do custo e do limite diário.

-- 1) ---------------------------------------------------------------------------------------
ALTER TABLE lead_events
  ADD COLUMN automation_name text DEFAULT nullif(current_setting('app.automation_name', true), '')
    CHECK (automation_name IS NULL OR length(automation_name) <= 100);

ALTER TABLE activities
  ADD COLUMN automation_name text DEFAULT nullif(current_setting('app.automation_name', true), '')
    CHECK (automation_name IS NULL OR length(automation_name) <= 100);
ALTER TABLE activities ALTER COLUMN created_by DROP NOT NULL;
ALTER TABLE activities ADD CONSTRAINT activities_author_ck CHECK (created_by IS NOT NULL OR automation_name IS NOT NULL);

-- 2) ---------------------------------------------------------------------------------------
ALTER TABLE automation_runs ALTER COLUMN lead_id DROP NOT NULL;
ALTER TABLE automation_runs DROP CONSTRAINT automation_runs_tenant_id_lead_id_fkey;
ALTER TABLE automation_runs
  ADD CONSTRAINT automation_runs_tenant_id_lead_id_fkey FOREIGN KEY (tenant_id, lead_id)
    REFERENCES leads (tenant_id, id) ON DELETE SET NULL (lead_id);
ALTER TABLE automation_logs ALTER COLUMN lead_id DROP NOT NULL;
-- variáveis da execução (dados do webhook, resposta da API, resultado da IA): até 64 KB
ALTER TABLE automation_runs DROP CONSTRAINT automation_runs_context_check;
ALTER TABLE automation_runs ADD CONSTRAINT automation_runs_context_check CHECK (pg_column_size(context) <= 65536);

-- 3) ---------------------------------------------------------------------------------------
ALTER TABLE leads
  ADD COLUMN birth_date date CHECK (birth_date IS NULL OR birth_date BETWEEN '1900-01-01' AND '2100-01-01');
-- aniversariantes do dia: procura por mês/dia
CREATE INDEX leads_birthday_idx ON leads (tenant_id, (extract(month FROM birth_date)), (extract(day FROM birth_date)))
  WHERE birth_date IS NOT NULL;

ALTER TABLE automations
  ADD COLUMN schedule_last_slot timestamptz,
  ADD COLUMN webhook_key_hash text CHECK (webhook_key_hash IS NULL OR webhook_key_hash ~ '^[a-f0-9]{64}$'),
  ADD COLUMN webhook_key_hint text CHECK (webhook_key_hint IS NULL OR length(webhook_key_hint) <= 8),
  ADD COLUMN webhook_rate_per_min integer NOT NULL DEFAULT 60 CHECK (webhook_rate_per_min BETWEEN 1 AND 600);
CREATE UNIQUE INDEX automations_webhook_key_uq ON automations (webhook_key_hash) WHERE webhook_key_hash IS NOT NULL;

-- Chamadas recebidas por automação e por minuto (limite). Só a função abaixo escreve aqui.
CREATE TABLE automation_webhook_hits (
  automation_id uuid NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
  window_start  timestamptz NOT NULL,
  hits          integer NOT NULL DEFAULT 0 CHECK (hits >= 0),
  PRIMARY KEY (automation_id, window_start)
);
ALTER TABLE automation_webhook_hits ENABLE ROW LEVEL SECURITY;
GRANT SELECT, DELETE ON automation_webhook_hits TO g360_platform;

-- Recebe a chamada do webhook. Devolve: 'ok' (na fila), 'duplicate' (mesma chave de requisição
-- já recebida), 'rate_limited', 'disabled' (automação desligada) ou NULL (automação/chave não
-- conferem: a API responde 401 sem dizer qual dos dois).
CREATE FUNCTION automation_webhook_receive(p_automation uuid, p_key_hash text, p_body jsonb, p_request_key text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_auto record; v_hits integer; v_inserted integer;
BEGIN
  IF p_body IS NULL OR octet_length(p_body::text) > 32768 OR p_key_hash !~ '^[a-f0-9]{64}$'
     OR p_request_key IS NULL OR p_request_key !~ '^[A-Za-z0-9_.:-]{8,100}$' THEN
    RAISE EXCEPTION 'payload inválido' USING ERRCODE = '22023';
  END IF;
  SELECT id, tenant_id, enabled, webhook_rate_per_min INTO v_auto FROM automations
   WHERE id = p_automation AND webhook_key_hash = p_key_hash AND 'webhook_in' = ANY (trigger_events);
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF NOT v_auto.enabled THEN RETURN 'disabled'; END IF;
  INSERT INTO automation_webhook_hits (automation_id, window_start, hits)
  VALUES (v_auto.id, date_trunc('minute', now()), 1)
  ON CONFLICT (automation_id, window_start) DO UPDATE SET hits = automation_webhook_hits.hits + 1
  RETURNING hits INTO v_hits;
  IF v_hits > v_auto.webhook_rate_per_min THEN RETURN 'rate_limited'; END IF;
  INSERT INTO jobs (tenant_id, type, payload, dedupe_key)
  VALUES (v_auto.tenant_id, 'automation.webhook',
          jsonb_build_object('tenantId', v_auto.tenant_id, 'automationId', v_auto.id, 'requestKey', p_request_key, 'body', p_body),
          'auto-hook:' || v_auto.id || ':' || p_request_key)
  ON CONFLICT (dedupe_key) DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  RETURN CASE WHEN v_inserted > 0 THEN 'ok' ELSE 'duplicate' END;
END $$;
REVOKE ALL ON FUNCTION automation_webhook_receive(uuid, text, jsonb, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION automation_webhook_receive(uuid, text, jsonb, text) TO g360_app;

-- 4) ---------------------------------------------------------------------------------------
CREATE TABLE notifications (
  id            bigserial PRIMARY KEY,
  tenant_id     uuid NOT NULL,
  user_id       uuid NOT NULL,
  title         text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  body          text CHECK (body IS NULL OR length(body) <= 1000),
  lead_id       uuid,
  automation_id uuid,
  read_at       timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, lead_id) REFERENCES leads (tenant_id, id) ON DELETE SET NULL (lead_id),
  FOREIGN KEY (tenant_id, automation_id) REFERENCES automations (tenant_id, id) ON DELETE SET NULL (automation_id)
);
CREATE INDEX notifications_user_idx ON notifications (tenant_id, user_id, id DESC);
ALTER TABLE notifications ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON notifications TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
-- cada pessoa só lê e marca como lidas as próprias (a automação, sem usuário, só cria)
CREATE POLICY own_notifications ON notifications AS RESTRICTIVE FOR SELECT TO g360_app
  USING (user_id = app_current_user());
CREATE POLICY own_notifications_update ON notifications AS RESTRICTIVE FOR UPDATE TO g360_app
  USING (user_id = app_current_user());
GRANT SELECT, INSERT ON notifications TO g360_app;
GRANT UPDATE (read_at) ON notifications TO g360_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON notifications TO g360_platform;
GRANT USAGE ON SEQUENCE notifications_id_seq TO g360_app, g360_platform;

CREATE TABLE ai_usage (
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  day           date NOT NULL,
  source        text NOT NULL CHECK (source IN ('automation')),
  calls         integer NOT NULL DEFAULT 0 CHECK (calls >= 0),
  input_tokens  bigint NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens bigint NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  PRIMARY KEY (tenant_id, day, source)
);
ALTER TABLE ai_usage ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON ai_usage TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, UPDATE ON ai_usage TO g360_app;
GRANT SELECT, INSERT, UPDATE ON ai_usage TO g360_platform;
