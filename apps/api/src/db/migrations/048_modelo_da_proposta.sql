-- 048: Modelo da proposta (identidade visual por empresa)
--
-- Cada empresa escolhe o modelo do PDF da proposta ("moderno" ou "clássico"), as cores, a
-- fonte, o logo e os dados que aparecem no cabeçalho (razão social, CNPJ, endereço, contato,
-- frase de efeito...). Só o administrador muda (conferido na rota); todos da empresa leem,
-- porque todo vendedor gera o PDF.
--
-- O logo fica no próprio banco (como as fotos dos produtos, migration 014): PNG ou JPEG até
-- 1 MB. O link público da proposta (sem login) passa a levar o modelo, o logo e as fotos dos
-- produtos, por funções SECURITY DEFINER presas ao token do link (mesmo padrão da 014).
--
-- Nada é apagado: tabela nova; a função do link público ganha campos (e-mail/telefone do
-- cliente, vendedor, código e NCM do produto) sem tirar nenhum.

CREATE TABLE proposal_branding (
  tenant_id     uuid PRIMARY KEY REFERENCES tenants(id),
  template      text NOT NULL DEFAULT 'moderno' CHECK (template IN ('moderno', 'classico')),
  primary_color text NOT NULL DEFAULT '#0f2a4a' CHECK (primary_color ~ '^#[0-9a-f]{6}$'),
  accent_color  text NOT NULL DEFAULT '#22c55e' CHECK (accent_color ~ '^#[0-9a-f]{6}$'),
  font          text NOT NULL DEFAULT 'helvetica' CHECK (font IN ('helvetica', 'times', 'courier')),
  logo_mime     text CHECK (logo_mime IN ('image/png', 'image/jpeg')),
  logo          bytea CHECK (logo IS NULL OR octet_length(logo) BETWEEN 1 AND 1048576),
  -- dados da empresa no cabeçalho e textos (validados na API; aqui só o tamanho)
  company       jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(company) = 'object' AND pg_column_size(company) <= 16384),
  -- o que aparece no PDF (fotos, código, NCM, impostos, vendedor...)
  options       jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(options) = 'object' AND pg_column_size(options) <= 2048),
  updated_by    uuid,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CHECK ((logo IS NULL) = (logo_mime IS NULL)),
  FOREIGN KEY (tenant_id, updated_by) REFERENCES users (tenant_id, id) ON DELETE SET NULL (updated_by)
);
ALTER TABLE proposal_branding ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON proposal_branding TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, UPDATE ON proposal_branding TO g360_app;
GRANT SELECT ON proposal_branding TO g360_platform;

-- Link público: mesmos dados de antes + contato do cliente, vendedor, código/NCM do produto
CREATE OR REPLACE FUNCTION proposal_by_share_token(p_token text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT jsonb_build_object(
    'tenantName', t.name,
    'proposal', to_jsonb(p) - 'share_token',
    'lead', jsonb_build_object('name', l.name, 'company', l.company, 'cnpj', l.cnpj, 'email', l.email, 'phone', l.phone),
    'seller', (SELECT jsonb_build_object('name', u.name, 'email', u.email) FROM users u WHERE u.tenant_id = p.tenant_id AND u.id = p.owner_id),
    'items', coalesce((SELECT jsonb_agg(to_jsonb(i) || jsonb_build_object('sku', pr.sku, 'ncm', pr.ncm) ORDER BY i.position)
                         FROM proposal_items i LEFT JOIN products pr ON pr.tenant_id = i.tenant_id AND pr.id = i.product_id
                        WHERE i.proposal_id = p.id), '[]'::jsonb)
  )
    FROM proposals p
    JOIN tenants t ON t.id = p.tenant_id
    JOIN leads l ON l.tenant_id = p.tenant_id AND l.id = p.lead_id
   WHERE p.share_token = p_token
     AND p.share_expires_at > now()
     AND p.status IN ('sent', 'accepted')
     AND t.status IN ('active', 'past_due', 'trialing')
$$;

-- Link público: modelo, cores e logo da empresa dona da proposta
CREATE FUNCTION proposal_branding_by_share_token(p_token text)
RETURNS TABLE (template text, primary_color text, accent_color text, font text, logo_mime text, logo bytea, company jsonb, options jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT b.template, b.primary_color, b.accent_color, b.font, b.logo_mime, b.logo, b.company, b.options
    FROM proposals p
    JOIN tenants t ON t.id = p.tenant_id
    JOIN proposal_branding b ON b.tenant_id = p.tenant_id
   WHERE p.share_token = p_token AND p.share_expires_at > now() AND p.status IN ('sent', 'accepted')
     AND t.status IN ('active', 'past_due', 'trialing')
$$;
REVOKE ALL ON FUNCTION proposal_branding_by_share_token(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION proposal_branding_by_share_token(text) TO g360_app;

-- Link público: fotos (PNG/JPEG) só dos produtos que estão NESTA proposta
CREATE FUNCTION proposal_images_by_share_token(p_token text)
RETURNS TABLE (product_id uuid, mime text, content bytea)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT DISTINCT ON (im.product_id) im.product_id, im.mime, im.content
    FROM proposals p
    JOIN tenants t ON t.id = p.tenant_id
    JOIN proposal_items i ON i.tenant_id = p.tenant_id AND i.proposal_id = p.id
    JOIN product_images im ON im.tenant_id = i.tenant_id AND im.product_id = i.product_id
   WHERE p.share_token = p_token AND p.share_expires_at > now() AND p.status IN ('sent', 'accepted')
     AND t.status IN ('active', 'past_due', 'trialing')
     AND im.mime IN ('image/png', 'image/jpeg')
$$;
REVOKE ALL ON FUNCTION proposal_images_by_share_token(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION proposal_images_by_share_token(text) TO g360_app;
