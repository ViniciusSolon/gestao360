-- 050: Funil com propostas
--
-- Até a "etapa da proposta" (ex.: Novo lead, Qualificado) o card do funil é o LEAD.
-- Dali em diante (Proposta enviada, Negociação, Ganho) o card é a PROPOSTA do lead:
-- um lead com duas propostas enviadas tem dois cards. Perdido aceita os dois.
--
--  - pipeline_stages.requires_proposal: marca a etapa da proposta (no máximo uma por funil);
--  - proposals.stage_id: em que etapa está o card da proposta (nulo = rascunho / sem card).
--
-- Regras (no servidor, modules/proposal-board.ts):
--  - proposta marcada como enviada (por qualquer caminho) ganha card na etapa da proposta;
--  - arrastar para Ganho aceita a proposta (vira pedido); para Perdido recusa;
--  - o lead acompanha os cards dele (vai para a etapa mais avançada das propostas abertas).
--
-- Nada é apagado. Dados que já existem:
--  - a etapa da proposta de cada funil é a primeira etapa aberta com "proposta" no nome
--    (no funil padrão: "Proposta enviada"); funil sem essa etapa continua como hoje;
--  - propostas que já existem ganham card: enviada → na etapa do lead (se ela estiver da etapa
--    da proposta para frente) ou na etapa da proposta; aceita → Ganho; recusada → Perdido;
--    rascunho fica sem card. Só nos funis que têm etapa da proposta.

ALTER TABLE pipeline_stages ADD COLUMN requires_proposal boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX pipeline_stages_one_proposal_stage ON pipeline_stages (pipeline_id) WHERE requires_proposal;
ALTER TABLE pipeline_stages ADD CONSTRAINT pipeline_stages_proposal_open CHECK (NOT requires_proposal OR kind = 'open');
GRANT UPDATE (requires_proposal) ON pipeline_stages TO g360_app;

ALTER TABLE proposals ADD COLUMN stage_id uuid;
ALTER TABLE proposals ADD CONSTRAINT proposals_stage_fk FOREIGN KEY (tenant_id, stage_id) REFERENCES pipeline_stages (tenant_id, id);
CREATE INDEX proposals_stage_idx ON proposals (tenant_id, stage_id) WHERE stage_id IS NOT NULL;
GRANT UPDATE (stage_id) ON proposals TO g360_app;

-- Etapa da proposta nos funis existentes
UPDATE pipeline_stages s SET requires_proposal = true
  FROM (SELECT DISTINCT ON (pipeline_id) id FROM pipeline_stages
         WHERE kind = 'open' AND name ILIKE '%proposta%'
         ORDER BY pipeline_id, position, created_at) f
 WHERE s.id = f.id;

-- Cards das propostas que já existem
WITH info AS (
  SELECT p.id AS proposal_id, p.status,
         cur.id AS lead_stage, cur.kind AS lead_kind, cur.position AS lead_pos,
         ps.id AS proposal_stage, ps.position AS proposal_pos,
         (SELECT w.id FROM pipeline_stages w WHERE w.pipeline_id = cur.pipeline_id AND w.kind = 'won' ORDER BY w.position LIMIT 1) AS won_stage,
         (SELECT x.id FROM pipeline_stages x WHERE x.pipeline_id = cur.pipeline_id AND x.kind = 'lost' ORDER BY x.position LIMIT 1) AS lost_stage
    FROM proposals p
    JOIN leads l ON l.id = p.lead_id
    JOIN pipeline_stages cur ON cur.id = l.stage_id
    JOIN pipeline_stages ps ON ps.pipeline_id = cur.pipeline_id AND ps.requires_proposal
   WHERE p.stage_id IS NULL AND p.status <> 'draft'
)
UPDATE proposals p SET stage_id = CASE
    WHEN i.status = 'sent' AND i.lead_kind = 'open' AND i.lead_pos >= i.proposal_pos THEN i.lead_stage
    WHEN i.status = 'sent' THEN i.proposal_stage
    WHEN i.status = 'accepted' THEN i.won_stage
    WHEN i.status = 'rejected' THEN i.lost_stage
  END
  FROM info i
 WHERE p.id = i.proposal_id;
