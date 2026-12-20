-- 046: contagem de números de WhatsApp da empresa sem o banco da plataforma
--
-- Problema (produção): cadastrar número (QR Code, manual ou "Conectar com a Meta") dava
-- "Erro interno". A rota contava os números da empresa usando a conexão da plataforma
-- (BYPASSRLS), que a API pública NÃO tem em produção — de propósito.
--
-- Por que precisa de uma função: o vendedor só enxerga os próprios números (RLS da 044), mas o
-- limite (20 por empresa) e a regra "o mesmo número não entra duas vezes" valem para a empresa
-- toda. A função devolve só a contagem e, se o ID do número já existir NA MESMA EMPRESA, o id
-- e o dono dele. Sempre presa à empresa da sessão (app_current_tenant()); não devolve token,
-- nome nem nada dos números dos outros. Mesmo padrão da wa_number_in_use_elsewhere (039).
--
-- O mesmo vale para "Remover número": só pode remover número sem conversas, e o vendedor não
-- enxerga as conversas que estão com os gestores. A segunda função responde só sim/não.
--
-- Nada é apagado nem alterado: só duas funções novas.

CREATE FUNCTION wa_numbers_company_stats(p_phone_number_id text)
RETURNS TABLE (total int, same_id uuid, same_owner uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT (SELECT count(*)::int FROM wa_numbers WHERE tenant_id = app_current_tenant()),
         s.id, s.owner_user_id
    FROM (SELECT 1) one
    LEFT JOIN LATERAL (
      SELECT id, owner_user_id FROM wa_numbers
       WHERE tenant_id = app_current_tenant() AND p_phone_number_id IS NOT NULL AND phone_number_id = p_phone_number_id
       LIMIT 1) s ON true
$$;
REVOKE ALL ON FUNCTION wa_numbers_company_stats(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION wa_numbers_company_stats(text) TO g360_app;

CREATE FUNCTION wa_number_has_conversations(p_number_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM wa_conversations WHERE tenant_id = app_current_tenant() AND number_id = p_number_id)
$$;
REVOKE ALL ON FUNCTION wa_number_has_conversations(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION wa_number_has_conversations(uuid) TO g360_app;
