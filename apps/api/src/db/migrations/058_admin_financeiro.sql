-- Administrador também lança e dá baixa em receitas/despesas e define crédito do cliente,
-- como o proprietário. Os demais cargos continuam dependendo do perfil liberado em
-- Organização › Gestão de acesso (credit_approver_profiles).
CREATE OR REPLACE FUNCTION credit_can_set() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT app_current_role() IN ('owner', 'admin') OR EXISTS (
    SELECT 1 FROM users u JOIN credit_approver_profiles cp ON cp.tenant_id = u.tenant_id AND cp.profile_id = u.profile_id
     WHERE u.id = app_current_user() AND u.tenant_id = app_current_tenant() AND u.active)
$$;
REVOKE ALL ON FUNCTION credit_can_set() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION credit_can_set() TO g360_app;
