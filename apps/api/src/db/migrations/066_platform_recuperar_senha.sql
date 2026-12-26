-- Painel da plataforma (/admin): "Esqueci minha senha".
-- Link por e-mail de uso único (1 hora); para trocar a senha, também é preciso o código do app
-- autenticador ou um código de recuperação. Erros de código contam no próprio link (5 e ele cai).
CREATE TABLE platform_password_resets (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_id   uuid NOT NULL REFERENCES platform_admins(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  attempts   integer NOT NULL DEFAULT 0,
  used_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX platform_password_resets_admin_idx ON platform_password_resets (admin_id);
ALTER TABLE platform_password_resets ENABLE ROW LEVEL SECURITY;
-- só o papel do painel (BYPASSRLS); a API dos clientes nunca enxerga
GRANT SELECT, INSERT, UPDATE, DELETE ON platform_password_resets TO g360_platform;
