-- Painel da plataforma › Equipe: o Proprietário (role 'superadmin') convida e gerencia as
-- contas do painel pela tela, sem terminal. Cargos na tela: superadmin = "Proprietário"
-- (dono da Lever: pode tudo e recupera a própria senha por e-mail), support = "Suporte"
-- (só consulta; quem refaz o acesso dele é o Proprietário).
--
-- Conta convidada ainda não tem senha nem autenticador: só entra depois de aceitar o
-- convite (cria a senha e cadastra o autenticador pelo link do e-mail).
ALTER TABLE platform_admins ALTER COLUMN password_hash DROP NOT NULL;
-- (sem CHECK ligando senha e autenticador: contas antigas com senha e sem MFA continuam
-- existindo e o login as recusa com 403)
ALTER TABLE platform_admins ADD COLUMN created_by uuid REFERENCES platform_admins(id) ON DELETE SET NULL;

CREATE TABLE platform_invites (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_id          uuid NOT NULL REFERENCES platform_admins(id) ON DELETE CASCADE,
  token_hash        text NOT NULL UNIQUE,
  -- segredo do autenticador gerado no convite (cifrado com PLATFORM_MFA_KEY); vale só se o código conferir
  totp_secret_enc   text NOT NULL,
  expires_at        timestamptz NOT NULL,
  attempts          integer NOT NULL DEFAULT 0,
  used_at           timestamptz,
  created_by        uuid REFERENCES platform_admins(id) ON DELETE SET NULL,
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX platform_invites_admin_idx ON platform_invites (admin_id);
ALTER TABLE platform_invites ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON platform_invites TO g360_platform;
