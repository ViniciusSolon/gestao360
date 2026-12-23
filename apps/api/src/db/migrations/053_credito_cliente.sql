-- 053: Limite de crédito do cliente (Lever Gestão › Cadastros › Clientes e Pedidos)
--
-- * customers.credit_limit_cents: NULL = crédito ainda não definido ("Definir crédito");
--   0 = "Crédito não liberado"; > 0 = "Crédito de R$ X".
-- * O pedido só sai da primeira fase depois que o crédito do cliente for definido (0 também vale).
--   O valor do crédito não trava nada: o cliente pode usar parte do crédito e pagar o resto de outra forma.
-- * Crédito usado = soma dos pedidos (propostas aceitas) do cliente; disponível = limite − usado.
--   Quando o financeiro registrar recebimentos (futuro), o valor recebido volta para o disponível.
-- * Quem pode definir o crédito: o proprietário sempre; os demais pelo PERFIL (cargo) marcado em
--   Organização › Gestão de acesso (ex.: "Financeiro", "Gerente do Financeiro").
--   Só a função credit_set_customer grava o crédito (o app não tem UPDATE nessas colunas).
--
-- Só acrescenta colunas e uma tabela; nada é apagado e nenhum dado existente muda
-- (todo cliente começa com o crédito "não definido").

ALTER TABLE customers
  ADD COLUMN credit_limit_cents bigint CHECK (credit_limit_cents IS NULL OR credit_limit_cents BETWEEN 0 AND 100000000000),
  ADD COLUMN credit_set_by uuid,
  ADD COLUMN credit_set_at timestamptz,
  ADD CONSTRAINT customers_credit_set_by_fk FOREIGN KEY (tenant_id, credit_set_by) REFERENCES users (tenant_id, id) ON DELETE SET NULL (credit_set_by);

-- Perfis (cargos) que podem liberar crédito
CREATE TABLE credit_approver_profiles (
  tenant_id  uuid NOT NULL REFERENCES tenants(id),
  profile_id uuid NOT NULL,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, profile_id),
  FOREIGN KEY (tenant_id, profile_id) REFERENCES user_profiles (tenant_id, id) ON DELETE CASCADE
);
ALTER TABLE credit_approver_profiles ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON credit_approver_profiles TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
-- Todos leem (a tela precisa saber se a pessoa pode); só administrador ou proprietário muda
CREATE POLICY admins_insert ON credit_approver_profiles AS RESTRICTIVE FOR INSERT TO g360_app
  WITH CHECK (app_current_role() IN ('admin','owner'));
CREATE POLICY admins_delete ON credit_approver_profiles AS RESTRICTIVE FOR DELETE TO g360_app
  USING (app_current_role() IN ('admin','owner'));
GRANT SELECT, INSERT, DELETE ON credit_approver_profiles TO g360_app;
GRANT SELECT ON credit_approver_profiles TO g360_platform;

-- A pessoa logada pode definir crédito?
CREATE FUNCTION credit_can_set() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT app_current_role() = 'owner' OR EXISTS (
    SELECT 1 FROM users u JOIN credit_approver_profiles cp ON cp.tenant_id = u.tenant_id AND cp.profile_id = u.profile_id
     WHERE u.id = app_current_user() AND u.tenant_id = app_current_tenant() AND u.active)
$$;
REVOKE ALL ON FUNCTION credit_can_set() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION credit_can_set() TO g360_app;

-- Define (ou corrige) o crédito do cliente e registra no histórico do cliente
CREATE FUNCTION credit_set_customer(p_customer uuid, p_cents bigint) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_tenant uuid := app_current_tenant();
  v_old    bigint;
BEGIN
  IF v_tenant IS NULL OR NOT credit_can_set() THEN
    RAISE EXCEPTION 'sem permissão para definir crédito' USING ERRCODE = '42501';
  END IF;
  IF p_cents IS NULL OR p_cents < 0 OR p_cents > 100000000000 THEN
    RAISE EXCEPTION 'valor de crédito inválido' USING ERRCODE = '22023';
  END IF;
  SELECT credit_limit_cents INTO v_old FROM customers WHERE id = p_customer AND tenant_id = v_tenant FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'cliente não encontrado' USING ERRCODE = 'P0002';
  END IF;
  UPDATE customers SET credit_limit_cents = p_cents, credit_set_by = app_current_user(), credit_set_at = now(), updated_at = now()
   WHERE id = p_customer AND tenant_id = v_tenant;
  INSERT INTO customer_events (tenant_id, customer_id, user_id, type, data)
  VALUES (v_tenant, p_customer, app_current_user(), 'credit_set', jsonb_build_object('from', v_old, 'to', p_cents));
END $$;
REVOKE ALL ON FUNCTION credit_set_customer(uuid, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION credit_set_customer(uuid, bigint) TO g360_app;
