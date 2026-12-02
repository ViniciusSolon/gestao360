-- 021_password_reset.sql — Recuperação de senha
-- * "Esqueci minha senha" na tela de login: link por e-mail, vale 1 hora, uso único.
-- * Administrador pode gerar o link para um usuário (copiar e mandar por WhatsApp).
-- O banco guarda só o HASH (SHA-256) do token; o token em si só existe no link.
-- Não altera dados existentes.

CREATE TABLE password_resets (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL REFERENCES tenants(id),
  user_id    uuid NOT NULL,
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz NOT NULL,
  used_at    timestamptz,
  created_by uuid,                 -- NULL = pedido pela própria pessoa (tela de login)
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX password_resets_user_idx ON password_resets (user_id) WHERE used_at IS NULL;

ALTER TABLE password_resets ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON password_resets TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT ON password_resets TO g360_app;
GRANT UPDATE (used_at) ON password_resets TO g360_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON password_resets TO g360_platform;

-- Pessoa SEM login abrindo o link: devolve só quem é (para a tela) se o link
-- ainda vale. Nada além disso.
CREATE FUNCTION auth_password_reset_lookup(p_token_hash text)
RETURNS TABLE (reset_id uuid, tenant_id uuid, user_id uuid, name text, email text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT r.id, r.tenant_id, r.user_id, u.name, u.email
    FROM password_resets r
    JOIN users u ON u.tenant_id = r.tenant_id AND u.id = r.user_id
    JOIN tenants t ON t.id = r.tenant_id
   WHERE r.token_hash = p_token_hash AND r.used_at IS NULL AND r.expires_at > now()
     AND u.active AND t.status IN ('active', 'past_due', 'trialing')
$$;
REVOKE ALL ON FUNCTION auth_password_reset_lookup(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth_password_reset_lookup(text) TO g360_app;
