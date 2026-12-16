-- 039_varios_numeros.sql — Vários números de WhatsApp por empresa
--
--  * wa_numbers: um registro por número conectado (API oficial da Meta). O token fica
--    cifrado como antes; sem token (secret_enc vazio) o número está "desconectado" e não
--    envia nem recebe, mas as conversas antigas continuam ligadas a ele.
--    Um número é o principal (is_default): usado nas campanhas e quando não se escolhe outro.
--  * wa_conversations.number_id: por qual número a conversa acontece. A mesma pessoa pode
--    falar com dois números da empresa: são duas conversas, cada uma no seu número.
--
-- Dados existentes (nada é apagado):
--  * o WhatsApp já conectado de cada empresa (tenant_channels, canal 'whatsapp') é COPIADO
--    para wa_numbers como número principal. A linha antiga em tenant_channels fica como está
--    (o sistema deixa de usá-la para o WhatsApp; pode ser removida depois, com aprovação);
--  * as conversas existentes ganham o number_id do número principal da empresa;
--  * a regra "uma conversa por telefone na empresa" vira "uma por telefone em cada número".

CREATE TABLE wa_numbers (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id),
  label            text CHECK (label IS NULL OR length(label) BETWEEN 1 AND 60),
  provider         text NOT NULL DEFAULT 'meta' CHECK (provider IN ('meta')),
  -- como foi conectado: colando ID + token (manual); os outros chegam com a aprovação da Meta
  connection       text NOT NULL DEFAULT 'manual' CHECK (connection IN ('manual', 'embedded', 'coexistence')),
  phone_number_id  text NOT NULL CHECK (phone_number_id ~ '^\d{5,30}$'),
  default_language text NOT NULL DEFAULT 'pt_BR' CHECK (default_language ~ '^[a-z]{2}(_[A-Z]{2})?$'),
  secret_enc       text,
  secret_hint      text,
  is_default       boolean NOT NULL DEFAULT false,
  -- última conferência na Meta (número exibido, nome verificado, qualidade)
  display_phone    text CHECK (display_phone IS NULL OR display_phone ~ '^\d{8,15}$'),
  verified_name    text CHECK (verified_name IS NULL OR length(verified_name) <= 200),
  quality          text CHECK (quality IS NULL OR quality IN ('GREEN', 'YELLOW', 'RED', 'UNKNOWN')),
  checked_at       timestamptz,
  check_error      text CHECK (check_error IS NULL OR length(check_error) <= 500),
  created_by       uuid,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_by       uuid,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, phone_number_id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES users (tenant_id, id) ON DELETE SET NULL (created_by),
  FOREIGN KEY (tenant_id, updated_by) REFERENCES users (tenant_id, id) ON DELETE SET NULL (updated_by)
);
-- um principal por empresa
CREATE UNIQUE INDEX wa_numbers_default_uq ON wa_numbers (tenant_id) WHERE is_default;
-- o webhook acha a empresa pelo ID do número
CREATE INDEX wa_numbers_phone_number_idx ON wa_numbers (phone_number_id) WHERE secret_enc IS NOT NULL;

ALTER TABLE wa_numbers ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON wa_numbers TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON wa_numbers TO g360_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON wa_numbers TO g360_platform;

-- Cópia do WhatsApp já conectado (vira o número principal)
INSERT INTO wa_numbers (tenant_id, phone_number_id, default_language, secret_enc, secret_hint, is_default, created_by, updated_by, created_at, updated_at)
SELECT tc.tenant_id, tc.settings->>'phoneNumberId', coalesce(nullif(tc.settings->>'defaultLanguage', ''), 'pt_BR'),
       tc.secret_enc, tc.secret_hint, true, tc.updated_by, tc.updated_by, tc.updated_at, tc.updated_at
  FROM tenant_channels tc
 WHERE tc.channel = 'whatsapp' AND tc.settings->>'phoneNumberId' ~ '^\d{5,30}$';

-- Conversas: por qual número
ALTER TABLE wa_conversations ADD COLUMN number_id uuid;
ALTER TABLE wa_conversations ADD CONSTRAINT wa_conversations_number_fk
  FOREIGN KEY (tenant_id, number_id) REFERENCES wa_numbers (tenant_id, id);
UPDATE wa_conversations w SET number_id = n.id
  FROM wa_numbers n WHERE n.tenant_id = w.tenant_id AND n.is_default;
ALTER TABLE wa_conversations DROP CONSTRAINT wa_conversations_tenant_id_phone_key;
CREATE UNIQUE INDEX wa_conversations_number_phone_uq ON wa_conversations (tenant_id, number_id, phone) NULLS NOT DISTINCT;
CREATE INDEX wa_conversations_number_idx ON wa_conversations (tenant_id, number_id, last_message_at DESC);

-- O mesmo ID de número não pode estar conectado em duas empresas (o webhook não saberia de
-- quem é). A API pública não enxerga outras empresas: esta função só responde sim/não.
CREATE FUNCTION wa_number_in_use_elsewhere(p_phone_number_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM wa_numbers
     WHERE phone_number_id = p_phone_number_id AND secret_enc IS NOT NULL
       AND tenant_id <> app_current_tenant())
$$;
REVOKE ALL ON FUNCTION wa_number_in_use_elsewhere(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION wa_number_in_use_elsewhere(text) TO g360_app;
