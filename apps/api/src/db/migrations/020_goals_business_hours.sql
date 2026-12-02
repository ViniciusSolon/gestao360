-- 020_goals_business_hours.sql — Gestão de metas e horário de trabalho
--
-- 1) Atividade do tipo "Visita" (para a meta "Número de visitas").
-- 2) Metas do mês:
--      * padrão da empresa (vale para todo vendedor sem ajuste),
--      * ajuste por vendedor (substitui o padrão para aquela pessoa no mês),
--      * metas do time (o total da equipe).
--    O "realizado" NÃO é guardado: é calculado na hora a partir de atividades, leads e
--    propostas — então não há número que possa ficar desatualizado.
-- 3) Horário de trabalho da empresa (dias e horas), usado no ritmo das metas e no
--    tempo médio de resposta do WhatsApp (quando o WhatsApp for conectado).
--
-- Dados existentes: nenhum é alterado. Só a regra de tipos de atividade é trocada
-- por uma que aceita também 'visit' (todas as atividades atuais continuam válidas).

ALTER TABLE activities DROP CONSTRAINT activities_type_check;
ALTER TABLE activities ADD CONSTRAINT activities_type_check
  CHECK (type IN ('task','call','meeting','email','note','visit'));

CREATE TABLE sales_goals (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL REFERENCES tenants(id),
  month      date NOT NULL CHECK (extract(day FROM month) = 1),
  scope      text NOT NULL CHECK (scope IN ('default','user','team')),
  user_id    uuid,
  metric     text NOT NULL CHECK (metric IN (
               'calls_done','meetings_scheduled','meetings_done','visits_done','emails_sent',
               'wa_replied','wa_response_minutes','critical_leads','proposals_sent',
               'billing','revenue','deals_won','avg_ticket','recurring_sales','new_sales')),
  target     numeric(16,2) NOT NULL CHECK (target >= 0),
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((scope = 'user') = (user_id IS NOT NULL)),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id) ON DELETE CASCADE
);
-- Uma meta por métrica em cada (mês, escopo, pessoa)
CREATE UNIQUE INDEX sales_goals_default_uq ON sales_goals (tenant_id, month, metric) WHERE scope = 'default';
CREATE UNIQUE INDEX sales_goals_team_uq    ON sales_goals (tenant_id, month, metric) WHERE scope = 'team';
CREATE UNIQUE INDEX sales_goals_user_uq    ON sales_goals (tenant_id, month, user_id, metric) WHERE scope = 'user';

CREATE TABLE business_hours (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  weekday   smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = domingo
  opens     time NOT NULL,
  closes    time NOT NULL,
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, weekday),
  CHECK (opens < closes)
);

ALTER TABLE sales_goals    ENABLE ROW LEVEL SECURITY;
ALTER TABLE business_hours ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON sales_goals TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY tenant_isolation ON business_hours TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
-- Vendedor lê só as metas dele, o padrão da empresa e as do time; quem grava é gerente+ (checado na API)
CREATE POLICY seller_own_goals ON sales_goals AS RESTRICTIVE TO g360_app
  USING (app_current_role() <> 'seller' OR scope <> 'user' OR user_id = app_current_user())
  WITH CHECK (app_current_role() <> 'seller');

GRANT SELECT, INSERT, UPDATE, DELETE ON sales_goals, business_hours TO g360_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON sales_goals, business_hours TO g360_platform;
