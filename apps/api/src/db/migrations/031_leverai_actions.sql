-- 031_leverai_actions.sql — LeverAI modo Agente: propostas de ação que só valem com confirmação
--
-- No modo Agente a IA não executa nada: ela monta uma PROPOSTA (mover leads de etapa, criar
-- tarefas, atualizar um lead, concluir tarefas). A proposta fica aqui e aparece na tela como um
-- cartão; só o clique em "Confirmar" da própria pessoa (rota direta, sem passar pela IA) executa.
--   * Cada proposta é de UMA pessoa: ninguém mais (nem gerente) vê ou confirma a proposta de outro.
--   * Executa uma vez só: a confirmação troca status 'pending' -> 'done' na MESMA transação da
--     execução; um segundo clique (ou requisição repetida) encontra 'done' e recebe o mesmo resultado.
--   * Vence em 30 minutos (expires_at); depois disso precisa pedir de novo.
--   * A execução roda com a sessão de quem confirmou: valem as regras do banco (vendedor só
--     altera leads em que ele é o responsável — migration 018).
--
-- Só cria tabela nova: não altera dados existentes.

CREATE TABLE leverai_actions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  user_id     uuid NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('move_leads','create_activities','update_lead','complete_activities')),
  summary     text NOT NULL CHECK (length(summary) <= 300),
  payload     jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  status      text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','done','cancelled')),
  result      jsonb,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL DEFAULT now() + interval '30 minutes',
  decided_at  timestamptz,
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX leverai_actions_user_idx ON leverai_actions (tenant_id, user_id, created_at DESC);

ALTER TABLE leverai_actions ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON leverai_actions TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
-- Só quem pediu vê, confirma ou cancela a própria proposta
CREATE POLICY own_actions ON leverai_actions AS RESTRICTIVE TO g360_app
  USING (user_id = app_current_user()) WITH CHECK (user_id = app_current_user());

GRANT SELECT, INSERT ON leverai_actions TO g360_app;
GRANT UPDATE (status, result, decided_at) ON leverai_actions TO g360_app;
GRANT SELECT ON leverai_actions TO g360_platform;
