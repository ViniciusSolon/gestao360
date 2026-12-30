-- Editar proposta já criada (itens, frete, validade, observações), enquanto está em rascunho ou
-- enviada. Aceita (virou pedido) ou recusada não muda mais: a trava fica no banco, não só na API.
GRANT UPDATE (subtotal_cents, discount_cents, tax_cents, freight_cents, total_cents, valid_until, notes) ON proposals TO g360_app;
GRANT DELETE ON proposal_items TO g360_app;

CREATE FUNCTION proposals_value_lock() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status NOT IN ('draft', 'sent') AND (
       NEW.subtotal_cents IS DISTINCT FROM OLD.subtotal_cents OR NEW.discount_cents IS DISTINCT FROM OLD.discount_cents
    OR NEW.tax_cents IS DISTINCT FROM OLD.tax_cents OR NEW.freight_cents IS DISTINCT FROM OLD.freight_cents
    OR NEW.total_cents IS DISTINCT FROM OLD.total_cents OR NEW.valid_until IS DISTINCT FROM OLD.valid_until
    OR NEW.notes IS DISTINCT FROM OLD.notes) THEN
    RAISE EXCEPTION 'proposta aceita ou recusada não muda mais' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER proposals_value_lock BEFORE UPDATE ON proposals FOR EACH ROW EXECUTE FUNCTION proposals_value_lock();

-- Itens: só entram ou saem com a proposta em rascunho ou enviada. A exclusão em cascata
-- (apagar a proposta inteira, feita pela plataforma) passa, porque vem de dentro de outro gatilho.
CREATE FUNCTION proposal_items_lock() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE st text; r proposal_items;
BEGIN
  IF TG_OP = 'DELETE' THEN r := OLD; ELSE r := NEW; END IF;
  IF pg_trigger_depth() > 1 THEN RETURN r; END IF;
  SELECT status INTO st FROM proposals WHERE tenant_id = r.tenant_id AND id = r.proposal_id;
  IF st IS NOT NULL AND st NOT IN ('draft', 'sent') THEN
    RAISE EXCEPTION 'proposta aceita ou recusada não muda mais' USING ERRCODE = '55000';
  END IF;
  RETURN r;
END $$;
CREATE TRIGGER proposal_items_lock BEFORE INSERT OR DELETE ON proposal_items FOR EACH ROW EXECUTE FUNCTION proposal_items_lock();
