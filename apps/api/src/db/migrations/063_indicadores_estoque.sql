-- Indicadores de estoque (Lever Gestão › Produtos): EA, SC, ED, EM e necessidade (NP/NC).
--
--   EA  estoque atual        = soma do livro de movimentos (061)
--   SC  saldo comprometido   = itens dos pedidos aceitos ainda sem nota (a partir da fase escolhida)
--   ED  estoque disponível   = EA − SC
--   EM  estoque mínimo       = campo do produto (um por produto)
--   NP/NC necessidade        = máx(0, EM − ED): de produção (produção própria) ou de compra (terceiros)
--
-- Tudo personalizável pelo administrador (stock_settings): siglas, a partir de que fase do pedido
-- a quantidade fica comprometida, o que fazer ao vender além do disponível (nada, avisar ou
-- bloquear), aviso de mínimo, e quais perfis veem saldos, movimentam, definem o mínimo e recebem
-- o aviso. Lista nula = padrão: ver saldos todos; movimentar, mínimo e aviso gerente para cima.
-- Proprietário e administrador sempre podem tudo.

ALTER TABLE products
  ADD COLUMN min_stock numeric(14,3) CHECK (min_stock IS NULL OR (min_stock >= 0 AND min_stock <= 1000000000));
GRANT UPDATE (min_stock) ON products TO g360_app;

CREATE TABLE stock_settings (
  tenant_id       uuid PRIMARY KEY REFERENCES tenants(id),
  labels          jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(labels) = 'object' AND pg_column_size(labels) <= 2048),
  commit_stage_id uuid,
  oversell        text NOT NULL DEFAULT 'warn' CHECK (oversell IN ('none', 'warn', 'block')),
  min_alert       boolean NOT NULL DEFAULT true,
  perm_view       uuid[] CHECK (perm_view IS NULL OR cardinality(perm_view) <= 100),
  perm_move       uuid[] CHECK (perm_move IS NULL OR cardinality(perm_move) <= 100),
  perm_min        uuid[] CHECK (perm_min IS NULL OR cardinality(perm_min) <= 100),
  perm_alert      uuid[] CHECK (perm_alert IS NULL OR cardinality(perm_alert) <= 100),
  updated_by      uuid,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, commit_stage_id) REFERENCES order_stages (tenant_id, id) ON DELETE SET NULL (commit_stage_id),
  FOREIGN KEY (tenant_id, updated_by) REFERENCES users (tenant_id, id) ON DELETE SET NULL (updated_by)
);
ALTER TABLE stock_settings ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON stock_settings TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
-- Todos leem (siglas e regra de venda aparecem para todos); só administrador ou proprietário muda
CREATE POLICY admins_write ON stock_settings AS RESTRICTIVE FOR INSERT TO g360_app
  WITH CHECK (app_current_role() IN ('admin', 'owner'));
CREATE POLICY admins_update ON stock_settings AS RESTRICTIVE FOR UPDATE TO g360_app
  USING (app_current_role() IN ('admin', 'owner'));
GRANT SELECT, INSERT ON stock_settings TO g360_app;
GRANT UPDATE (labels, commit_stage_id, oversell, min_alert, perm_view, perm_move, perm_min, perm_alert, updated_by, updated_at) ON stock_settings TO g360_app;
GRANT SELECT ON stock_settings TO g360_platform;

-- A pessoa logada tem a permissão de estoque? ('view' | 'move' | 'min' | 'alert')
CREATE FUNCTION stock_can(p text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT CASE
    WHEN app_current_role() IN ('owner', 'admin') THEN true
    ELSE coalesce(
      (SELECT CASE WHEN s.arr IS NULL THEN NULL
                   ELSE EXISTS (SELECT 1 FROM users u WHERE u.id = app_current_user() AND u.tenant_id = app_current_tenant()
                                   AND u.active AND u.profile_id = ANY (s.arr)) END
         FROM (SELECT CASE p WHEN 'view' THEN perm_view WHEN 'move' THEN perm_move WHEN 'min' THEN perm_min WHEN 'alert' THEN perm_alert END AS arr
                 FROM stock_settings WHERE tenant_id = app_current_tenant()) s),
      CASE p WHEN 'view' THEN app_current_role() IS NOT NULL ELSE app_current_role() = 'manager' END)
  END
$$;
REVOKE ALL ON FUNCTION stock_can(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION stock_can(text) TO g360_app;

-- Movimentar e cuidar dos locais: quem tem a permissão 'move' (antes: gerente para cima).
-- A baixa da venda (nota registrada) não depende dela: vem do pedido, que é de gerente para cima;
-- pelo mesmo caminho nasce o local padrão de quem ainda não tem nenhum.
DROP POLICY manager_writes ON stock_movements;
CREATE POLICY movers_insert ON stock_movements AS RESTRICTIVE FOR INSERT TO g360_app
  WITH CHECK (stock_can('move') OR (kind = 'sale' AND app_current_role() IN ('owner', 'admin', 'manager')));
DROP POLICY manager_writes ON stock_locations;
DROP POLICY manager_updates ON stock_locations;
CREATE POLICY movers_insert ON stock_locations AS RESTRICTIVE FOR INSERT TO g360_app
  WITH CHECK (stock_can('move') OR app_current_role() IN ('owner', 'admin', 'manager'));
CREATE POLICY movers_update ON stock_locations AS RESTRICTIVE FOR UPDATE TO g360_app USING (stock_can('move'));

-- Quantidade comprometida por produto, de TODOS os pedidos da empresa (o vendedor só enxerga os
-- próprios pedidos, mas o disponível dele precisa contar os dos outros). Só números, sem cliente.
-- p_exclude_order: o disponível "para este pedido" não desconta o próprio pedido.
CREATE FUNCTION stock_committed(p_products uuid[], p_exclude_order uuid DEFAULT NULL)
RETURNS TABLE (product_id uuid, qty numeric)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT pi.product_id, sum(pi.quantity)
    FROM orders o
    JOIN proposals p ON p.id = o.proposal_id AND p.tenant_id = o.tenant_id AND p.status = 'accepted'
    JOIN proposal_items pi ON pi.proposal_id = p.id AND pi.tenant_id = o.tenant_id
    JOIN products pr ON pr.id = pi.product_id AND pr.tenant_id = o.tenant_id AND pr.inventoriable AND pr.product_type <> 'service'
    LEFT JOIN order_stages st ON st.id = o.stage_id AND st.tenant_id = o.tenant_id
    LEFT JOIN stock_settings ss ON ss.tenant_id = o.tenant_id
    LEFT JOIN order_stages cs ON cs.id = ss.commit_stage_id AND cs.tenant_id = o.tenant_id
   WHERE o.tenant_id = app_current_tenant()
     AND o.nf_status = 'pending'
     AND (p_exclude_order IS NULL OR o.id <> p_exclude_order)
     AND (p_products IS NULL OR pi.product_id = ANY (p_products))
     AND (cs.id IS NULL OR (st.position, st.created_at) >= (cs.position, cs.created_at))
   GROUP BY pi.product_id
$$;
REVOKE ALL ON FUNCTION stock_committed(uuid[], uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION stock_committed(uuid[], uuid) TO g360_app;

-- O pedido já compromete estoque? (fase atual na fase escolhida ou depois)
CREATE FUNCTION order_commits_stock(p_order uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM orders o
      LEFT JOIN order_stages st ON st.id = o.stage_id
      LEFT JOIN stock_settings ss ON ss.tenant_id = o.tenant_id
      LEFT JOIN order_stages cs ON cs.id = ss.commit_stage_id
     WHERE o.id = p_order AND o.tenant_id = app_current_tenant() AND o.nf_status = 'pending'
       AND (cs.id IS NULL OR (st.position, st.created_at) >= (cs.position, cs.created_at)))
$$;
REVOKE ALL ON FUNCTION order_commits_stock(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION order_commits_stock(uuid) TO g360_app;

-- Pedidos que comprometem o produto (detalhe do SC), para quem pode ver os saldos
CREATE FUNCTION stock_commitments(p_product uuid)
RETURNS TABLE (order_id uuid, proposal_number bigint, customer_name text, stage_name text, qty numeric, accepted_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT stock_can('view') THEN
    RAISE EXCEPTION 'sem permissão para ver os saldos' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT o.id, p.number, coalesce(cu.name, l.company, l.name), st.name, sum(pi.quantity), p.decided_at
    FROM orders o
    JOIN proposals p ON p.id = o.proposal_id AND p.status = 'accepted'
    JOIN leads l ON l.id = p.lead_id
    LEFT JOIN customers cu ON cu.id = l.customer_id
    JOIN proposal_items pi ON pi.proposal_id = p.id AND pi.product_id = p_product
    LEFT JOIN order_stages st ON st.id = o.stage_id
   WHERE o.tenant_id = app_current_tenant()
     AND o.id IN (SELECT x.id FROM orders x WHERE x.tenant_id = app_current_tenant() AND order_commits_stock(x.id))
   GROUP BY o.id, p.number, cu.name, l.company, l.name, st.name, p.decided_at
   ORDER BY p.decided_at;
END $$;
REVOKE ALL ON FUNCTION stock_commitments(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION stock_commitments(uuid) TO g360_app;
