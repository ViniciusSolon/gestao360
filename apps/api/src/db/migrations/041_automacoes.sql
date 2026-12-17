-- 041: Automações (fluxos visuais: gatilho -> condições / ações / mensagens / esperas / randomizador)
--
-- Só tabelas novas e dois gatilhos (triggers) que APENAS enfileiram um job quando existe uma
-- automação ligada que escuta aquele tipo de evento. Nada é alterado nem apagado nas tabelas
-- existentes.
--
--   * automations          o fluxo (graph em JSON), grupo, ligado/desligado. Gerente+ cria e edita.
--   * automation_versions  histórico de alterações (cada salvamento guarda uma cópia do fluxo).
--   * automation_runs      cada lead que entrou no fluxo: em qual bloco está, se está esperando.
--                          UNIQUE (automation_id, source_key): o mesmo evento nunca dispara o
--                          mesmo fluxo duas vezes (a chave é o id do evento, nunca dado pessoal).
--   * automation_logs      o que aconteceu em cada bloco (entrou, sucesso, alerta, cancelado, erro):
--                          alimenta os contadores e a tela "Logs do bloco".
--
-- Os eventos vêm do histórico do lead (lead_events: criado, mudou de etapa, etiquetas, atividade
-- concluída, proposta) e das mensagens recebidas no WhatsApp. O gatilho do banco só enfileira
-- 'automation.event' (outbox, na mesma transação); quem decide e executa é o worker.
-- app.automation_run (SET LOCAL) marca os eventos causados pela própria automação, para o worker
-- barrar laços (automação que dispara a si mesma).

CREATE TABLE automations (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id),
  name           text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  description    text CHECK (description IS NULL OR length(description) <= 500),
  group_name     text CHECK (group_name IS NULL OR length(group_name) BETWEEN 1 AND 60),
  enabled        boolean NOT NULL DEFAULT false,
  graph          jsonb NOT NULL DEFAULT '{"nodes":[],"edges":[]}' CHECK (pg_column_size(graph) <= 300000),
  trigger_type   text CHECK (trigger_type IS NULL OR length(trigger_type) <= 40),
  -- tipos de evento que podem disparar (ex.: 'stage_changed', 'wa_in'); o gatilho do banco só olha isto
  trigger_events text[] NOT NULL DEFAULT '{}',
  version        integer NOT NULL DEFAULT 1,
  created_by     uuid,
  updated_by     uuid,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES users (tenant_id, id) ON DELETE SET NULL (created_by),
  FOREIGN KEY (tenant_id, updated_by) REFERENCES users (tenant_id, id) ON DELETE SET NULL (updated_by)
);
CREATE INDEX automations_enabled_idx ON automations (tenant_id) WHERE enabled;
ALTER TABLE automations ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON automations TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON automations TO g360_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON automations TO g360_platform;

CREATE TABLE automation_versions (
  id            bigserial PRIMARY KEY,
  tenant_id     uuid NOT NULL,
  automation_id uuid NOT NULL,
  version       integer NOT NULL,
  action        text NOT NULL CHECK (action IN ('created','saved','edited','enabled','disabled','restored','imported','duplicated')),
  name          text NOT NULL,
  description   text,
  group_name    text,
  enabled       boolean NOT NULL,
  graph         jsonb NOT NULL,
  changed_by    uuid,
  created_at    timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, automation_id) REFERENCES automations (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, changed_by) REFERENCES users (tenant_id, id) ON DELETE SET NULL (changed_by)
);
CREATE INDEX automation_versions_idx ON automation_versions (automation_id, id DESC);
ALTER TABLE automation_versions ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON automation_versions TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT ON automation_versions TO g360_app;
GRANT SELECT, INSERT ON automation_versions TO g360_platform;
GRANT USAGE ON SEQUENCE automation_versions_id_seq TO g360_app, g360_platform;

CREATE TABLE automation_runs (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL,
  automation_id uuid NOT NULL,
  lead_id       uuid NOT NULL,
  source_key    text NOT NULL CHECK (length(source_key) <= 120),
  status        text NOT NULL DEFAULT 'running' CHECK (status IN ('running','waiting','done','failed','canceled')),
  node_id       text CHECK (node_id IS NULL OR length(node_id) <= 60),
  steps         integer NOT NULL DEFAULT 0,
  depth         integer NOT NULL DEFAULT 0 CHECK (depth BETWEEN 0 AND 10),
  -- automações que levaram até aqui (barra laço: A dispara B que dispara A)
  chain         uuid[] NOT NULL DEFAULT '{}',
  context       jsonb NOT NULL DEFAULT '{}' CHECK (pg_column_size(context) <= 8000),
  wait_until    timestamptz,
  error         text CHECK (error IS NULL OR length(error) <= 500),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz,
  UNIQUE (automation_id, source_key),
  FOREIGN KEY (tenant_id, automation_id) REFERENCES automations (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, lead_id) REFERENCES leads (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX automation_runs_auto_idx ON automation_runs (automation_id, created_at DESC);
CREATE INDEX automation_runs_lead_idx ON automation_runs (lead_id);
ALTER TABLE automation_runs ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON automation_runs TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, UPDATE ON automation_runs TO g360_app;
GRANT SELECT, INSERT, UPDATE ON automation_runs TO g360_platform;

CREATE TABLE automation_logs (
  id            bigserial PRIMARY KEY,
  tenant_id     uuid NOT NULL,
  automation_id uuid NOT NULL,
  run_id        uuid NOT NULL REFERENCES automation_runs(id) ON DELETE CASCADE,
  lead_id       uuid NOT NULL,
  node_id       text NOT NULL CHECK (length(node_id) <= 60),
  outcome       text NOT NULL CHECK (outcome IN ('entered','success','alert','canceled','error')),
  message       text CHECK (message IS NULL OR length(message) <= 500),
  created_at    timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, automation_id) REFERENCES automations (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX automation_logs_node_idx ON automation_logs (automation_id, node_id, created_at DESC);
ALTER TABLE automation_logs ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON automation_logs TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT ON automation_logs TO g360_app;
GRANT SELECT, INSERT ON automation_logs TO g360_platform;
GRANT USAGE ON SEQUENCE automation_logs_id_seq TO g360_app, g360_platform;

-- ---------------------------------------------------------------------------
-- Gatilhos: só enfileiram quando há automação ligada para aquele tipo de evento.
-- Rodam com o papel de quem gravou o evento (sem SECURITY DEFINER): o RLS continua valendo.
-- ---------------------------------------------------------------------------
CREATE FUNCTION automation_enqueue(p_tenant uuid, p_source text, p_id bigint, p_type text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM automations a WHERE a.tenant_id = p_tenant AND a.enabled AND p_type = ANY (a.trigger_events)) THEN
    INSERT INTO jobs (tenant_id, type, payload, dedupe_key)
    VALUES (p_tenant, 'automation.event',
            jsonb_build_object('tenantId', p_tenant, 'source', p_source, 'id', p_id,
                               'parentRun', nullif(current_setting('app.automation_run', true), '')),
            'auto-ev:' || p_source || ':' || p_id)
    ON CONFLICT (dedupe_key) DO NOTHING;
  END IF;
END $$;

CREATE FUNCTION automation_on_lead_event() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM automation_enqueue(NEW.tenant_id, 'lead', NEW.id, NEW.type);
  RETURN NULL;
END $$;
CREATE TRIGGER automation_lead_event AFTER INSERT ON lead_events
  FOR EACH ROW EXECUTE FUNCTION automation_on_lead_event();

CREATE FUNCTION automation_on_wa_message() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.direction = 'in' THEN
    PERFORM automation_enqueue(NEW.tenant_id, 'wa', NEW.id, 'wa_in');
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER automation_wa_message AFTER INSERT ON wa_messages
  FOR EACH ROW EXECUTE FUNCTION automation_on_wa_message();

GRANT EXECUTE ON FUNCTION automation_enqueue(uuid, text, bigint, text), automation_on_lead_event(), automation_on_wa_message()
  TO g360_app, g360_platform;
