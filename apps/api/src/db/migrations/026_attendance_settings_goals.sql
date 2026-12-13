-- 026_attendance_settings_goals.sql — Distribuição do atendimento, e-mail por vendedor,
-- proposta pelo chat do WhatsApp e duas metas novas.
--
-- 1) attendance_settings: escolhas do gestor para o Atendimento (WhatsApp e e-mail):
--      * auto_assign: conversa nova de cliente sem lead vai para um vendedor pelo rodízio
--        (ligado, padrão = como já funciona hoje) ou fica "sem responsável" para o gestor
--        encaminhar (desligado). Cliente que já é lead continua indo para o dono do lead.
--      * email_per_seller: e-mails do Atendimento e das propostas saem com o e-mail de
--        cada vendedor (o e-mail de login dele, quando é do mesmo domínio da empresa).
--    Sem linha = padrão (os dois ligados).
-- 2) Metas novas: "Conversas de WhatsApp iniciadas" (wa_started) e "Tempo médio de
--    resposta aos leads" no WhatsApp + e-mail (response_minutes). A regra de métricas
--    é trocada por uma que aceita também essas duas (as metas atuais continuam válidas).
-- 3) A API passa a poder criar a conversa de WhatsApp de um lead (para "Enviar proposta"
--    abrir direto no chat). O vendedor só cria conversa dele mesmo (regra do banco já
--    existente: vendedor só vê/grava conversas em que é o responsável).
--
-- Dados existentes: nenhum é alterado ou apagado.

CREATE TABLE attendance_settings (
  tenant_id        uuid PRIMARY KEY REFERENCES tenants(id),
  auto_assign      boolean NOT NULL DEFAULT true,
  email_per_seller boolean NOT NULL DEFAULT true,
  updated_by       uuid,
  updated_at       timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE attendance_settings ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON attendance_settings TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
-- Todos leem; só gerente ou acima grava (checado na API)
GRANT SELECT, INSERT, UPDATE (auto_assign, email_per_seller, updated_by, updated_at) ON attendance_settings TO g360_app;
GRANT SELECT ON attendance_settings TO g360_platform;

ALTER TABLE sales_goals DROP CONSTRAINT sales_goals_metric_check;
ALTER TABLE sales_goals ADD CONSTRAINT sales_goals_metric_check CHECK (metric IN (
  'calls_done','meetings_scheduled','meetings_done','visits_done','emails_sent',
  'wa_replied','wa_response_minutes','critical_leads','proposals_sent',
  'billing','revenue','deals_won','avg_ticket','recurring_sales','new_sales',
  'wa_started','response_minutes'));

GRANT INSERT ON wa_conversations TO g360_app;
