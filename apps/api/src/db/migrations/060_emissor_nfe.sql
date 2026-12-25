-- 060: Emissão de NF-e pelo emissor Focus NFe
--
-- 1) tenant_fiscal: a conta do emissor de cada empresa. O token fica cifrado com a mesma chave
--    dos canais (CHANNEL_SECRETS_KEY, fora do banco); só o final aparece na tela. Ambiente
--    homologação (teste, sem valor fiscal) ou produção, CNPJ e UF do emitente, regime e os
--    códigos de tributação padrão (CSOSN/CST) que vão em cada item.
-- 2) orders: o andamento da emissão (enviada, com erro, autorizada), a referência mandada ao
--    emissor, a resposta da SEFAZ e onde baixar o DANFE e o XML. Autorizada, a nota é
--    registrada como antes (nf_status = 'issued'), e as parcelas entram em Receitas.
--    Enquanto a nota está em processamento os dados dela também ficam travados.
--
-- Só acrescenta; nada é apagado e nenhum dado existente muda.

CREATE TABLE tenant_fiscal (
  tenant_id         uuid PRIMARY KEY REFERENCES tenants(id),
  provider          text NOT NULL DEFAULT 'focusnfe' CHECK (provider = 'focusnfe'),
  environment       text NOT NULL DEFAULT 'homologacao' CHECK (environment IN ('homologacao', 'producao')),
  token_enc         text NOT NULL,
  token_hint        text NOT NULL,
  cnpj              text NOT NULL CHECK (cnpj ~ '^[0-9]{14}$'),
  uf                text NOT NULL CHECK (uf ~ '^[A-Z]{2}$'),
  regime            text NOT NULL DEFAULT 'simples' CHECK (regime IN ('simples', 'normal')),
  -- Simples Nacional: CSOSN do ICMS (ex.: 102). Regime normal: CST do ICMS (ex.: 00).
  icms_code         text NOT NULL DEFAULT '102' CHECK (icms_code ~ '^[0-9]{2,3}$'),
  pis_cofins_cst    text NOT NULL DEFAULT '49' CHECK (pis_cofins_cst ~ '^[0-9]{2}$'),
  pis_bp            integer NOT NULL DEFAULT 0 CHECK (pis_bp BETWEEN 0 AND 10000),
  cofins_bp         integer NOT NULL DEFAULT 0 CHECK (cofins_bp BETWEEN 0 AND 10000),
  nature            text NOT NULL DEFAULT 'Venda de mercadoria' CHECK (length(nature) BETWEEN 1 AND 60),
  updated_by        uuid,
  updated_at        timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, updated_by) REFERENCES users (tenant_id, id) ON DELETE SET NULL (updated_by)
);
ALTER TABLE tenant_fiscal ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenant_fiscal TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON tenant_fiscal TO g360_app;

ALTER TABLE orders
  -- andamento da emissão pelo emissor (NULL = nunca enviada)
  ADD COLUMN nf_emission   text CHECK (nf_emission IS NULL OR nf_emission IN ('processing', 'error', 'authorized')),
  ADD COLUMN nf_env        text CHECK (nf_env IS NULL OR nf_env IN ('homologacao', 'producao')),
  ADD COLUMN nf_ref        text CHECK (nf_ref IS NULL OR nf_ref ~ '^[A-Za-z0-9_-]{1,60}$'),
  ADD COLUMN nf_attempts   integer NOT NULL DEFAULT 0 CHECK (nf_attempts >= 0),
  ADD COLUMN nf_message    text CHECK (nf_message IS NULL OR length(nf_message) <= 2000),
  ADD COLUMN nf_sent_at    timestamptz,
  ADD COLUMN nf_danfe_path text CHECK (nf_danfe_path IS NULL OR (length(nf_danfe_path) <= 400 AND nf_danfe_path ~ '^/[A-Za-z0-9/_.-]+$')),
  ADD COLUMN nf_xml_path   text CHECK (nf_xml_path IS NULL OR (length(nf_xml_path) <= 400 AND nf_xml_path ~ '^/[A-Za-z0-9/_.-]+$'));
CREATE UNIQUE INDEX orders_nf_ref_uq ON orders (tenant_id, nf_ref) WHERE nf_ref IS NOT NULL;

GRANT UPDATE (nf_emission, nf_env, nf_ref, nf_attempts, nf_message, nf_sent_at, nf_danfe_path, nf_xml_path) ON orders TO g360_app;

-- Trava: emitida, nada da nota muda; em processamento no emissor, também não (senão a nota
-- autorizada sairia diferente do pedido; a informação complementar vai na nota). Rastreio e
-- observação interna continuam livres.
CREATE OR REPLACE FUNCTION orders_nf_lock() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.nf_status = 'issued' AND (
       NEW.nf_status IS DISTINCT FROM OLD.nf_status OR NEW.nf_number IS DISTINCT FROM OLD.nf_number
    OR NEW.nf_series IS DISTINCT FROM OLD.nf_series OR NEW.nf_key IS DISTINCT FROM OLD.nf_key
    OR NEW.nf_issued_on IS DISTINCT FROM OLD.nf_issued_on OR NEW.nf_model IS DISTINCT FROM OLD.nf_model
    OR NEW.nf_purpose IS DISTINCT FROM OLD.nf_purpose OR NEW.nf_presence IS DISTINCT FROM OLD.nf_presence
    OR NEW.cfop IS DISTINCT FROM OLD.cfop
    OR NEW.nf_emission IS DISTINCT FROM OLD.nf_emission OR NEW.nf_ref IS DISTINCT FROM OLD.nf_ref
    OR NEW.nf_env IS DISTINCT FROM OLD.nf_env) THEN
    RAISE EXCEPTION 'pedido com nota emitida não muda os dados da nota' USING ERRCODE = '55000';
  END IF;
  IF OLD.nf_emission = 'processing' AND NEW.nf_emission = 'processing' AND (
       NEW.nf_model IS DISTINCT FROM OLD.nf_model OR NEW.nf_purpose IS DISTINCT FROM OLD.nf_purpose
    OR NEW.nf_presence IS DISTINCT FROM OLD.nf_presence OR NEW.cfop IS DISTINCT FROM OLD.cfop
    OR NEW.extra_info IS DISTINCT FROM OLD.extra_info OR NEW.nf_ref IS DISTINCT FROM OLD.nf_ref) THEN
    RAISE EXCEPTION 'nota em processamento no emissor: os dados da nota não mudam agora' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION proposals_pay_lock() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.pay_mode, NEW.pay_occurrence, NEW.pay_base_date, NEW.pay_account_id, NEW.pay_method_id, NEW.pay_center_id, NEW.pay_category_id)
     IS DISTINCT FROM (OLD.pay_mode, OLD.pay_occurrence, OLD.pay_base_date, OLD.pay_account_id, OLD.pay_method_id, OLD.pay_center_id, OLD.pay_category_id)
     AND EXISTS (SELECT 1 FROM orders o WHERE o.proposal_id = NEW.id AND (o.nf_status = 'issued' OR o.nf_emission = 'processing')) THEN
    RAISE EXCEPTION 'pedido com nota emitida não muda a cobrança' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END $$;
