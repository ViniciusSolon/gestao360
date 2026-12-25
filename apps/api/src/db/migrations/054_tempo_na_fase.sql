-- Há quanto tempo o card está na fase atual (kanban do funil e kanban de pedidos).
--
-- stage_entered_at = quando o lead / o card da proposta / o pedido entrou no stage_id atual.
-- Quem grava é o gatilho abaixo, em qualquer caminho que mude a fase (arrastar, "Mover para…",
-- vincular proposta, aceite, automações). O app não tem permissão de UPDATE nessa coluna:
-- a data não pode ser forjada pela API.

CREATE FUNCTION stage_entered_touch() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.stage_entered_at := now();
  RETURN NEW;
END $$;

-- Leads ----------------------------------------------------------------------
ALTER TABLE leads ADD COLUMN stage_entered_at timestamptz;
-- Leads que já existiam: última mudança de etapa registrada no histórico; sem ela, a criação
UPDATE leads l SET stage_entered_at = coalesce(
  (SELECT max(e.created_at) FROM lead_events e WHERE e.tenant_id = l.tenant_id AND e.lead_id = l.id AND e.type = 'stage_changed'),
  l.created_at);
ALTER TABLE leads ALTER COLUMN stage_entered_at SET DEFAULT now(), ALTER COLUMN stage_entered_at SET NOT NULL;
CREATE TRIGGER leads_stage_entered BEFORE UPDATE OF stage_id ON leads
  FOR EACH ROW WHEN (OLD.stage_id IS DISTINCT FROM NEW.stage_id) EXECUTE FUNCTION stage_entered_touch();
-- O app tinha UPDATE na tabela leads inteira (002): passa a ter UPDATE coluna a coluna, menos
-- stage_entered_at. Atenção: coluna nova em leads a partir daqui precisa do próprio GRANT UPDATE.
DO $$
DECLARE cols text;
BEGIN
  SELECT string_agg(quote_ident(column_name), ', ' ORDER BY ordinal_position) INTO cols
    FROM information_schema.columns
   WHERE table_schema = current_schema() AND table_name = 'leads' AND column_name <> 'stage_entered_at';
  REVOKE UPDATE ON leads FROM g360_app;
  EXECUTE format('GRANT UPDATE (%s) ON leads TO g360_app', cols);
END $$;

-- Cards de proposta no funil (proposals.stage_id, migration 050) ------------
ALTER TABLE proposals ADD COLUMN stage_entered_at timestamptz;
-- Propostas que já estavam no funil: sem histórico de movimento, usa a última data conhecida
UPDATE proposals SET stage_entered_at = coalesce(decided_at, sent_at, created_at) WHERE stage_id IS NOT NULL;
ALTER TABLE proposals ALTER COLUMN stage_entered_at SET DEFAULT now();
CREATE TRIGGER proposals_stage_entered BEFORE UPDATE OF stage_id ON proposals
  FOR EACH ROW WHEN (OLD.stage_id IS DISTINCT FROM NEW.stage_id) EXECUTE FUNCTION stage_entered_touch();

-- Pedidos (orders.stage_id, migration 051) -----------------------------------
ALTER TABLE orders ADD COLUMN stage_entered_at timestamptz;
-- Até aqui updated_at só mudava ao trocar de fase (é a única coluna além de stage_id que o app atualiza)
UPDATE orders SET stage_entered_at = CASE WHEN stage_id IS NULL THEN created_at ELSE updated_at END;
ALTER TABLE orders ALTER COLUMN stage_entered_at SET DEFAULT now(), ALTER COLUMN stage_entered_at SET NOT NULL;
-- Pedido sem fase aparece na primeira fase do kanban: quando ele recebe a primeira fase
-- (ex.: a empresa cadastrou a primeira fase agora, orders.ts), não é mudança de fase.
CREATE FUNCTION orders_stage_entered_touch() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.stage_id IS NULL AND NEW.stage_id = (
       SELECT id FROM order_stages WHERE tenant_id = NEW.tenant_id ORDER BY position, created_at LIMIT 1) THEN
    RETURN NEW;
  END IF;
  NEW.stage_entered_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER orders_stage_entered BEFORE UPDATE OF stage_id ON orders
  FOR EACH ROW WHEN (OLD.stage_id IS DISTINCT FROM NEW.stage_id) EXECUTE FUNCTION orders_stage_entered_touch();
