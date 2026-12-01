-- 019_inactivity_ranking.sql
-- 1) Regras de inatividade por empresa: em quantos dias sem contato o card muda de cor
--    (Atenção / Em risco / Crítico) e o que conta como contato de verdade.
-- 2) Ranking de vendedores para o painel Pessoal: o vendedor só enxerga os PRÓPRIOS
--    leads (018), então o ranking de todos vem de uma função que devolve só os
--    TOTAIS por vendedor (nome, negócios ganhos, valor) — nunca os leads.
-- Não altera dados existentes.

CREATE TABLE inactivity_rules (
  tenant_id      uuid PRIMARY KEY REFERENCES tenants(id),
  attention_days integer NOT NULL DEFAULT 7  CHECK (attention_days BETWEEN 1 AND 365),
  risk_days      integer NOT NULL DEFAULT 14 CHECK (risk_days BETWEEN 1 AND 365),
  critical_days  integer NOT NULL DEFAULT 30 CHECK (critical_days BETWEEN 1 AND 365),
  -- o que conta como contato (abrir o card sem fazer nada NÃO conta)
  count_call     boolean NOT NULL DEFAULT true,   -- ligação realizada
  count_email    boolean NOT NULL DEFAULT true,   -- e-mail enviado
  count_meeting  boolean NOT NULL DEFAULT true,   -- reunião agendada ou realizada
  count_task     boolean NOT NULL DEFAULT false,  -- tarefa concluída
  count_whatsapp boolean NOT NULL DEFAULT true,   -- WhatsApp respondido (quando o WhatsApp for conectado)
  updated_by     uuid,
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CHECK (attention_days < risk_days AND risk_days < critical_days)
);
ALTER TABLE inactivity_rules ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON inactivity_rules TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, UPDATE ON inactivity_rules TO g360_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON inactivity_rules TO g360_platform;

-- Último contato por lead é calculado a partir das atividades: índice para isso
CREATE INDEX activities_lead_type_idx ON activities (lead_id, type, done_at);

-- Ranking (só da empresa da sessão; só totais)
CREATE FUNCTION sales_ranking(p_from timestamptz, p_to timestamptz)
RETURNS TABLE (user_id uuid, name text, won bigint, value_cents bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT u.id, u.name,
         count(l.id) AS won,
         coalesce(sum(l.value_cents), 0)::bigint AS value_cents
    FROM users u
    LEFT JOIN leads l ON l.tenant_id = u.tenant_id AND l.owner_id = u.id
                     AND l.status = 'won' AND l.closed_at >= p_from AND l.closed_at <= p_to
   WHERE u.tenant_id = app_current_tenant() AND u.active
   GROUP BY u.id, u.name
   ORDER BY value_cents DESC, won DESC, u.name
$$;
REVOKE ALL ON FUNCTION sales_ranking(timestamptz, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sales_ranking(timestamptz, timestamptz) TO g360_app;
