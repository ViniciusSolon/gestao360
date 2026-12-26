-- 064: Emissor de NF-e pela conta de revenda do Lever na Focus NFe
--
-- Antes (060) cada cliente colava o token da própria conta na Focus. Agora o padrão é a conta
-- da plataforma: o cliente preenche os dados fiscais e envia o certificado A1 pelo Lever; o
-- servidor confere o arquivo e cadastra a empresa na Focus, que devolve um token por ambiente.
-- O token colado continua como opção avançada (mode = 'own').
--
--  - O certificado e a senha NÃO são guardados aqui: passam pela memória do servidor e vão
--    para a Focus. Ficam só a validade, o CNPJ e o titular (para os alertas de vencimento).
--  - Os tokens da empresa ficam cifrados (CHANNEL_SECRETS_KEY), como o token colado.
--  - Produção só depois de uma nota de teste autorizada em homologação.
--  - O aviso automático da Focus chega com um segredo por empresa (guardado só o hash).
--
-- Só acrescenta; as empresas já conectadas seguem como estão (mode = 'own').

ALTER TABLE tenant_fiscal
  ALTER COLUMN token_enc DROP NOT NULL,
  ALTER COLUMN token_hint DROP NOT NULL,
  ADD COLUMN mode              text NOT NULL DEFAULT 'own' CHECK (mode IN ('platform', 'own')),
  -- dados do emitente que a Focus precisa para cadastrar a empresa
  ADD COLUMN legal_name        text CHECK (legal_name IS NULL OR length(legal_name) BETWEEN 2 AND 120),
  ADD COLUMN trade_name        text CHECK (trade_name IS NULL OR length(trade_name) <= 120),
  ADD COLUMN state_reg         text CHECK (state_reg IS NULL OR state_reg ~ '^([0-9]{2,14}|ISENTO)$'),
  ADD COLUMN city_reg          text CHECK (city_reg IS NULL OR city_reg ~ '^[0-9A-Za-z]{1,20}$'),
  ADD COLUMN tax_regime        smallint CHECK (tax_regime IS NULL OR tax_regime IN (1, 2, 3, 4)),
  ADD COLUMN email             text CHECK (email IS NULL OR (length(email) <= 160 AND email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$')),
  ADD COLUMN phone             text CHECK (phone IS NULL OR phone ~ '^[0-9]{10,11}$'),
  ADD COLUMN zip               text CHECK (zip IS NULL OR zip ~ '^[0-9]{8}$'),
  ADD COLUMN street            text CHECK (street IS NULL OR length(street) BETWEEN 2 AND 120),
  ADD COLUMN street_number     text CHECK (street_number IS NULL OR length(street_number) BETWEEN 1 AND 20),
  ADD COLUMN complement        text CHECK (complement IS NULL OR length(complement) <= 60),
  ADD COLUMN district          text CHECK (district IS NULL OR length(district) BETWEEN 2 AND 60),
  ADD COLUMN city              text CHECK (city IS NULL OR length(city) BETWEEN 2 AND 60),
  -- numeração (quem já emitia em outro sistema continua de onde parou)
  ADD COLUMN series            integer NOT NULL DEFAULT 1 CHECK (series BETWEEN 0 AND 999),
  ADD COLUMN next_number       integer CHECK (next_number IS NULL OR next_number BETWEEN 1 AND 999999999),
  -- empresa na Focus (conta da plataforma)
  ADD COLUMN focus_company_id  text CHECK (focus_company_id IS NULL OR focus_company_id ~ '^[A-Za-z0-9_-]{1,60}$'),
  ADD COLUMN token_homolog_enc text,
  ADD COLUMN token_prod_enc    text,
  ADD COLUMN synced_at         timestamptz,
  -- certificado (só os dados para alerta; o arquivo e a senha ficam com a Focus)
  ADD COLUMN cert_cnpj         text CHECK (cert_cnpj IS NULL OR cert_cnpj ~ '^[0-9]{14}$'),
  ADD COLUMN cert_holder       text CHECK (cert_holder IS NULL OR length(cert_holder) <= 200),
  ADD COLUMN cert_valid_from   timestamptz,
  ADD COLUMN cert_valid_until  timestamptz,
  ADD COLUMN cert_uploaded_at  timestamptz,
  ADD COLUMN cert_uploaded_by  uuid,
  ADD COLUMN cert_alert_days   integer CHECK (cert_alert_days IS NULL OR cert_alert_days IN (0, 7, 15, 30)),
  -- termo de autorização aceito na tela
  ADD COLUMN terms_version     text CHECK (terms_version IS NULL OR length(terms_version) <= 40),
  ADD COLUMN terms_accepted_at timestamptz,
  ADD COLUMN terms_accepted_by uuid,
  -- primeira nota de teste autorizada em homologação (libera produção)
  ADD COLUMN homolog_ok_at     timestamptz,
  -- aviso automático da Focus
  ADD COLUMN hook_secret_hash  text CHECK (hook_secret_hash IS NULL OR hook_secret_hash ~ '^[0-9a-f]{64}$'),
  ADD COLUMN hook_ids          jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(hook_ids) = 'object'),
  ADD CONSTRAINT tenant_fiscal_cert_by FOREIGN KEY (tenant_id, cert_uploaded_by) REFERENCES users (tenant_id, id) ON DELETE SET NULL (cert_uploaded_by),
  ADD CONSTRAINT tenant_fiscal_terms_by FOREIGN KEY (tenant_id, terms_accepted_by) REFERENCES users (tenant_id, id) ON DELETE SET NULL (terms_accepted_by),
  -- token próprio: precisa do token; conta da plataforma: produção só com a nota de teste e o token
  ADD CONSTRAINT tenant_fiscal_own_token CHECK (mode <> 'own' OR (token_enc IS NOT NULL AND token_hint IS NOT NULL)),
  ADD CONSTRAINT tenant_fiscal_prod_ready CHECK (mode <> 'platform' OR environment <> 'producao'
    OR (homolog_ok_at IS NOT NULL AND token_prod_enc IS NOT NULL));

-- quem mandou a nota: o aviso automático da Focus registra a nota em nome dessa pessoa
ALTER TABLE orders ADD COLUMN nf_sent_by uuid;
ALTER TABLE orders ADD CONSTRAINT orders_nf_sent_by_fk FOREIGN KEY (tenant_id, nf_sent_by) REFERENCES users (tenant_id, id) ON DELETE SET NULL (nf_sent_by);
GRANT UPDATE (nf_sent_by) ON orders TO g360_app;

/**
 * Aviso automático da Focus (sem sessão): acha o pedido pela referência da nota, só se o
 * segredo do aviso bate com o da empresa dona do pedido. Devolve o mínimo para consultar a
 * nota de novo na Focus (o conteúdo do aviso não é usado como verdade).
 */
CREATE FUNCTION fiscal_hook_order(p_ref text, p_secret_hash text)
RETURNS TABLE (tenant_id uuid, order_id uuid, user_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT o.tenant_id, o.id,
         coalesce(o.nf_sent_by,
                  (SELECT u.id FROM users u WHERE u.tenant_id = o.tenant_id AND u.active AND u.role IN ('owner', 'admin')
                    ORDER BY (u.role = 'owner') DESC, u.created_at LIMIT 1))
    FROM orders o
    JOIN tenant_fiscal f ON f.tenant_id = o.tenant_id
   WHERE p_ref ~ '^lv-[0-9a-f]{32}-[0-9]{1,6}$'
     AND o.id = substring(p_ref from 4 for 32)::uuid
     AND o.nf_ref = p_ref
     AND f.hook_secret_hash = p_secret_hash
$$;
REVOKE ALL ON FUNCTION fiscal_hook_order(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fiscal_hook_order(text, text) TO g360_app;

-- worker (alertas de vencimento do certificado): lê a validade e marca o alerta enviado
GRANT SELECT (tenant_id, mode, cert_valid_until, cert_alert_days) ON tenant_fiscal TO g360_platform;
GRANT UPDATE (cert_alert_days) ON tenant_fiscal TO g360_platform;
