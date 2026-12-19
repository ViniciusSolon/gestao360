-- 043_whatsapp_nao_oficial.sql — Conexão não oficial (QR Code pela EvolutionAPI)
--
-- Um número "não oficial" é um WhatsApp comum ligado por QR Code (Aparelhos conectados) a
-- um servidor EvolutionAPI interno. Fica em wa_numbers como os outros, com provider
-- 'evolution' e connection 'unofficial'. Mesma regra de "conectado" de sempre:
-- secret_enc preenchido = conectado (aqui ele só é preenchido quando o QR foi lido).
--
--  * phone_number_id deixa de ser obrigatório para esse tipo (não existe ID da Meta);
--    continua obrigatório para os números da Meta.
--  * evo_instance: nome da instância na EvolutionAPI (único no servidor).
--  * evo_key_enc: chave da instância (cifrada como o token da Meta).
--  * evo_token_hash: sha256 do token que a EvolutionAPI manda nos avisos (webhook). O token
--    em si não é guardado; o hash basta para reconhecer o número.
--  * risk_accepted_by/at: o dono aceitou o termo de risco (obrigatório para esse tipo).
--
-- record_evolution_webhook: chamada pela API (papel g360_app, sem BYPASSRLS) só para
-- enfileirar o aviso de um token conhecido — mesmo padrão do webhook da Meta (022).
--
-- Dados existentes: nada é apagado; os números atuais continuam válidos (provider 'meta').

ALTER TABLE wa_numbers DROP CONSTRAINT wa_numbers_provider_check;
ALTER TABLE wa_numbers ADD CONSTRAINT wa_numbers_provider_check CHECK (provider IN ('meta', 'evolution'));
ALTER TABLE wa_numbers DROP CONSTRAINT wa_numbers_connection_check;
ALTER TABLE wa_numbers ADD CONSTRAINT wa_numbers_connection_check CHECK (connection IN ('manual', 'embedded', 'coexistence', 'unofficial'));

ALTER TABLE wa_numbers ALTER COLUMN phone_number_id DROP NOT NULL;

ALTER TABLE wa_numbers
  ADD COLUMN evo_instance     text UNIQUE CHECK (evo_instance IS NULL OR evo_instance ~ '^lv_[a-f0-9]{16,40}$'),
  ADD COLUMN evo_key_enc      text,
  ADD COLUMN evo_token_hash   text UNIQUE CHECK (evo_token_hash IS NULL OR evo_token_hash ~ '^[a-f0-9]{64}$'),
  ADD COLUMN evo_state        text CHECK (evo_state IS NULL OR evo_state IN ('qr', 'connecting', 'open', 'close')),
  ADD COLUMN risk_accepted_by uuid,
  ADD COLUMN risk_accepted_at timestamptz,
  ADD CONSTRAINT wa_numbers_risk_by_fk FOREIGN KEY (tenant_id, risk_accepted_by) REFERENCES users (tenant_id, id) ON DELETE SET NULL (risk_accepted_by),
  -- cada tipo com os seus campos
  ADD CONSTRAINT wa_numbers_kind_check CHECK (
    (provider = 'meta' AND connection <> 'unofficial' AND phone_number_id IS NOT NULL AND evo_instance IS NULL)
    OR (provider = 'evolution' AND connection = 'unofficial' AND evo_instance IS NOT NULL AND evo_token_hash IS NOT NULL
        AND risk_accepted_at IS NOT NULL AND waba_id IS NULL)
  );

-- Aviso da EvolutionAPI: só entra na fila se o token for de um número existente.
-- Devolve NULL para token desconhecido (a API responde 401), true = novo, false = repetido.
CREATE FUNCTION record_evolution_webhook(p_token_hash text, p_payload jsonb) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_num record; v_inserted integer;
BEGIN
  IF p_payload IS NULL OR octet_length(p_payload::text) > 262144 OR p_token_hash !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'payload inválido' USING ERRCODE = '22023';
  END IF;
  SELECT id, tenant_id INTO v_num FROM wa_numbers WHERE evo_token_hash = p_token_hash AND provider = 'evolution';
  IF NOT FOUND THEN RETURN NULL; END IF;
  INSERT INTO jobs (tenant_id, type, payload, dedupe_key)
  VALUES (v_num.tenant_id, 'whatsapp.evolution',
          jsonb_build_object('numberId', v_num.id, 'tenantId', v_num.tenant_id, 'event', p_payload),
          'evo:' || v_num.id || ':' || md5(p_payload::text))
  ON CONFLICT (dedupe_key) DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  RETURN v_inserted > 0;
END $$;
REVOKE ALL ON FUNCTION record_evolution_webhook(text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION record_evolution_webhook(text, jsonb) TO g360_app;
