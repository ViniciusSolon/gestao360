-- Configurações › Parâmetros
--
-- 1. tenant_params: parâmetros gerais da empresa (JSON validado pela API): prazos das sugestões
--    da conciliação, período padrão do extrato, horizonte do fluxo de caixa, motivos de perda.
--    Todos da empresa leem (o vendedor usa os motivos de perda); só proprietário e admin alteram.
-- 2. Excluir uma opção das listas do financeiro (conta, forma, centro, categoria) ou uma categoria
--    de produto criada errada. Sem uso: some. Em uso: tudo o que a usa passa para a opção
--    escolhida no lugar, na mesma transação, e ela some (nada fica órfão).
--
-- Dados existentes: nada é apagado ou alterado (só tabela e funções novas).

CREATE TABLE tenant_params (
  tenant_id   uuid PRIMARY KEY REFERENCES tenants(id),
  data        jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(data) = 'object' AND length(data::text) <= 20000),
  updated_by  uuid,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, updated_by) REFERENCES users (tenant_id, id) ON DELETE SET NULL (updated_by)
);
ALTER TABLE tenant_params ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenant_params TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY admin_inserts ON tenant_params AS RESTRICTIVE FOR INSERT TO g360_app
  WITH CHECK (app_current_role() IN ('owner', 'admin'));
CREATE POLICY admin_updates ON tenant_params AS RESTRICTIVE FOR UPDATE TO g360_app
  USING (app_current_role() IN ('owner', 'admin'));
GRANT SELECT, INSERT ON tenant_params TO g360_app;
GRANT UPDATE (data, updated_by, updated_at) ON tenant_params TO g360_app;
GRANT SELECT ON tenant_params TO g360_platform;

-- A troca de uma opção excluída (só os ids de conta/forma/centro/categoria, pela função de
-- excluir) não é "mudar a cobrança" de pedido com nota: é corrigir o rótulo.
CREATE OR REPLACE FUNCTION proposals_pay_lock() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.pay_mode, NEW.pay_occurrence, NEW.pay_base_date, NEW.pay_account_id, NEW.pay_method_id, NEW.pay_center_id, NEW.pay_category_id)
     IS DISTINCT FROM (OLD.pay_mode, OLD.pay_occurrence, OLD.pay_base_date, OLD.pay_account_id, OLD.pay_method_id, OLD.pay_center_id, OLD.pay_category_id)
     AND NOT (current_user <> 'g360_app'
              AND (NEW.pay_mode, NEW.pay_occurrence, NEW.pay_base_date) IS NOT DISTINCT FROM (OLD.pay_mode, OLD.pay_occurrence, OLD.pay_base_date))
     AND EXISTS (SELECT 1 FROM orders o WHERE o.proposal_id = NEW.id AND (o.nf_status = 'issued' OR o.nf_emission = 'processing')) THEN
    RAISE EXCEPTION 'pedido com nota emitida não muda a cobrança' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END $$;

/** Onde a opção é usada (quantos registros). */
CREATE FUNCTION fin_option_usage(p_id uuid) RETURNS TABLE (what text, n bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  WITH t AS (SELECT app_current_tenant() AS id)
  SELECT * FROM (
    SELECT 'receivables', count(*) FROM receivables r, t WHERE r.tenant_id = t.id AND p_id IN (r.account_id, r.method_id, r.center_id, r.category_id)
    UNION ALL SELECT 'payables', count(*) FROM payables p, t WHERE p.tenant_id = t.id AND p_id IN (p.account_id, p.method_id, p.center_id, p.category_id)
    UNION ALL SELECT 'payments', (SELECT count(*) FROM receivable_payments x, t WHERE x.tenant_id = t.id AND x.account_id = p_id)
                              + (SELECT count(*) FROM payable_payments x, t WHERE x.tenant_id = t.id AND x.account_id = p_id)
    UNION ALL SELECT 'cash_entries', count(*) FROM cash_entries e, t WHERE e.tenant_id = t.id AND p_id IN (e.account_id, e.category_id, e.center_id)
    UNION ALL SELECT 'proposals', count(*) FROM proposals pr, t WHERE pr.tenant_id = t.id AND p_id IN (pr.pay_account_id, pr.pay_method_id, pr.pay_center_id, pr.pay_category_id)
    UNION ALL SELECT 'transfers', count(*) FROM fin_transfers x, t WHERE x.tenant_id = t.id AND p_id IN (x.from_account_id, x.to_account_id)
    UNION ALL SELECT 'bank_lines', count(*) FROM bank_lines b, t WHERE b.tenant_id = t.id AND b.account_id = p_id
  ) u(what, n) WHERE n > 0
$$;

/**
 * Exclui a opção. Em uso, passa tudo para p_replace (mesma lista, ativa). Regras:
 *  - gerente para cima; trocar em lançamentos já feitos pede a permissão do financeiro;
 *  - a lista não fica vazia (sobra ao menos uma opção ativa);
 *  - conta com transferência, extrato do banco ou saldo inicial não é excluída (desative).
 */
CREATE FUNCTION fin_option_delete(p_id uuid, p_replace uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  t uuid := app_current_tenant();
  o fin_options;
  used boolean;
BEGIN
  IF app_current_role() NOT IN ('owner', 'admin', 'manager') THEN
    RAISE EXCEPTION 'sem permissão' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO o FROM fin_options WHERE id = p_id AND tenant_id = t FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'opção não encontrada' USING ERRCODE = 'P0002';
  END IF;
  PERFORM 1 FROM fin_options WHERE tenant_id = t AND kind = o.kind FOR UPDATE;
  IF NOT EXISTS (SELECT 1 FROM fin_options WHERE tenant_id = t AND kind = o.kind AND active AND id <> p_id) THEN
    RAISE EXCEPTION 'última opção da lista' USING ERRCODE = '55000';
  END IF;
  IF o.kind = 'account' AND (o.opening_cents IS NOT NULL
      OR EXISTS (SELECT 1 FROM fin_transfers WHERE tenant_id = t AND p_id IN (from_account_id, to_account_id))
      OR EXISTS (SELECT 1 FROM bank_imports WHERE tenant_id = t AND account_id = p_id)) THEN
    RAISE EXCEPTION 'conta com movimento próprio' USING ERRCODE = '55000';
  END IF;
  used := EXISTS (SELECT 1 FROM fin_option_usage(p_id));
  IF used THEN
    IF p_replace IS NULL THEN
      RAISE EXCEPTION 'opção em uso' USING ERRCODE = '23503';
    END IF;
    IF NOT credit_can_set() THEN
      RAISE EXCEPTION 'sem permissão do financeiro' USING ERRCODE = '42501';
    END IF;
    IF p_replace = p_id OR NOT EXISTS (SELECT 1 FROM fin_options WHERE id = p_replace AND tenant_id = t AND kind = o.kind AND active) THEN
      RAISE EXCEPTION 'opção substituta inválida' USING ERRCODE = '22023';
    END IF;
    IF o.kind = 'account' THEN
      UPDATE receivables SET account_id = p_replace WHERE tenant_id = t AND account_id = p_id;
      UPDATE payables SET account_id = p_replace WHERE tenant_id = t AND account_id = p_id;
      UPDATE receivable_payments SET account_id = p_replace WHERE tenant_id = t AND account_id = p_id;
      UPDATE payable_payments SET account_id = p_replace WHERE tenant_id = t AND account_id = p_id;
      UPDATE cash_entries SET account_id = p_replace WHERE tenant_id = t AND account_id = p_id;
      UPDATE proposals SET pay_account_id = p_replace WHERE tenant_id = t AND pay_account_id = p_id;
    ELSIF o.kind = 'method' THEN
      UPDATE receivables SET method_id = p_replace WHERE tenant_id = t AND method_id = p_id;
      UPDATE payables SET method_id = p_replace WHERE tenant_id = t AND method_id = p_id;
      UPDATE proposals SET pay_method_id = p_replace WHERE tenant_id = t AND pay_method_id = p_id;
    ELSIF o.kind = 'center' THEN
      UPDATE receivables SET center_id = p_replace WHERE tenant_id = t AND center_id = p_id;
      UPDATE payables SET center_id = p_replace WHERE tenant_id = t AND center_id = p_id;
      UPDATE cash_entries SET center_id = p_replace WHERE tenant_id = t AND center_id = p_id;
      UPDATE proposals SET pay_center_id = p_replace WHERE tenant_id = t AND pay_center_id = p_id;
    ELSE
      UPDATE receivables SET category_id = p_replace WHERE tenant_id = t AND category_id = p_id;
      UPDATE payables SET category_id = p_replace WHERE tenant_id = t AND category_id = p_id;
      UPDATE cash_entries SET category_id = p_replace WHERE tenant_id = t AND category_id = p_id;
      UPDATE proposals SET pay_category_id = p_replace WHERE tenant_id = t AND pay_category_id = p_id;
    END IF;
  END IF;
  DELETE FROM fin_options WHERE id = p_id;
END $$;

/** Categoria de produto: sem uso some; em uso, os produtos passam para p_replace ou ficam sem categoria (p_clear). */
CREATE FUNCTION product_category_delete(p_id uuid, p_replace uuid, p_clear boolean) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  t uuid := app_current_tenant();
BEGIN
  IF app_current_role() NOT IN ('owner', 'admin', 'manager') THEN
    RAISE EXCEPTION 'sem permissão' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM product_categories WHERE id = p_id AND tenant_id = t FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'categoria não encontrada' USING ERRCODE = 'P0002';
  END IF;
  IF EXISTS (SELECT 1 FROM products WHERE tenant_id = t AND category_id = p_id) THEN
    IF p_replace IS NULL AND NOT coalesce(p_clear, false) THEN
      RAISE EXCEPTION 'categoria em uso' USING ERRCODE = '23503';
    END IF;
    IF p_replace IS NOT NULL AND (p_replace = p_id OR NOT EXISTS (SELECT 1 FROM product_categories WHERE id = p_replace AND tenant_id = t AND active)) THEN
      RAISE EXCEPTION 'categoria substituta inválida' USING ERRCODE = '22023';
    END IF;
    UPDATE products SET category_id = p_replace WHERE tenant_id = t AND category_id = p_id;
  END IF;
  DELETE FROM product_categories WHERE id = p_id;
END $$;

REVOKE ALL ON FUNCTION fin_option_usage(uuid), fin_option_delete(uuid, uuid), product_category_delete(uuid, uuid, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fin_option_usage(uuid), fin_option_delete(uuid, uuid), product_category_delete(uuid, uuid, boolean) TO g360_app;
