-- 033_atendimento_novos.sql — Caixa "Novos" do Atendimento (WhatsApp)
--
-- O que muda:
--  1) O VENDEDOR passa a VER (só ver) as conversas abertas SEM responsável — a caixa
--     "Novos", onde chegam os contatos novos quando o rodízio está desligado.
--     Ele continua sem ver as conversas dos outros vendedores, e continua só podendo
--     GRAVAR (responder, marcar como lida, encerrar, ligar) nas conversas que são DELE.
--     Antes, a mesma regra valia para ver e gravar; agora são separadas por comando.
--  2) "Iniciar atendimento" (pegar o lead para a carteira): função
--     claim_wa_conversation(id) faz tudo numa transação, travando a conversa:
--       * pegou agora ................................ 'ok'
--       * conversa já era de quem pediu .............. 'already' (pode repetir o clique)
--       * já foi pega por outra pessoa .............. 'taken'
--       * o lead da conversa já é de outro vendedor . 'lead_owned'
--       * não existe nesta empresa .................. 'not_found'
--     Se der certo, a conversa fica com a pessoa e, se o lead não tinha responsável,
--     o lead também (com registro no histórico do lead). Dois vendedores clicando ao
--     mesmo tempo: a trava da linha garante que só um fica com ela.
--     Conversa encerrada sem responsável só pode ser pega se o lead já for da pessoa.
--  3) "Novo atendimento" digitando um número: wa_phone_owned_by_other(número) diz se o
--     número é de um lead ou cliente (carteira) de OUTRO vendedor, sem revelar qual. O
--     vendedor não enxerga esses cadastros (regra da migration 018), então a checagem é
--     feita aqui; se for de outro, a API recusa abrir a conversa.
--
-- Dados existentes: nenhum é alterado ou apagado.

-- 1) Conversas: ver x gravar
DROP POLICY seller_own_conversations ON wa_conversations;
CREATE POLICY seller_see_conversations ON wa_conversations AS RESTRICTIVE FOR SELECT TO g360_app
  USING (app_current_role() <> 'seller' OR assigned_to = app_current_user() OR (assigned_to IS NULL AND status = 'open'));
CREATE POLICY seller_insert_conversations ON wa_conversations AS RESTRICTIVE FOR INSERT TO g360_app
  WITH CHECK (app_current_role() <> 'seller' OR assigned_to = app_current_user());
CREATE POLICY seller_update_conversations ON wa_conversations AS RESTRICTIVE FOR UPDATE TO g360_app
  USING (app_current_role() <> 'seller' OR assigned_to = app_current_user())
  WITH CHECK (app_current_role() <> 'seller' OR assigned_to = app_current_user());

-- Mensagens: vê as da conversa que pode ver; grava só nas conversas dele
DROP POLICY seller_own_messages ON wa_messages;
CREATE POLICY seller_see_messages ON wa_messages AS RESTRICTIVE FOR SELECT TO g360_app
  USING (app_current_role() <> 'seller' OR EXISTS (SELECT 1 FROM wa_conversations c WHERE c.id = conversation_id));
CREATE POLICY seller_insert_messages ON wa_messages AS RESTRICTIVE FOR INSERT TO g360_app
  WITH CHECK (app_current_role() <> 'seller' OR EXISTS (SELECT 1 FROM wa_conversations c WHERE c.id = conversation_id AND c.assigned_to = app_current_user()));
CREATE POLICY seller_update_messages ON wa_messages AS RESTRICTIVE FOR UPDATE TO g360_app
  USING (app_current_role() <> 'seller' OR EXISTS (SELECT 1 FROM wa_conversations c WHERE c.id = conversation_id AND c.assigned_to = app_current_user()))
  WITH CHECK (app_current_role() <> 'seller' OR EXISTS (SELECT 1 FROM wa_conversations c WHERE c.id = conversation_id AND c.assigned_to = app_current_user()));

-- Ligações: vê as da conversa que pode ver; atende/liga só nas conversas dele
DROP POLICY seller_own_calls ON wa_calls;
CREATE POLICY seller_see_calls ON wa_calls AS RESTRICTIVE FOR SELECT TO g360_app
  USING (app_current_role() <> 'seller' OR EXISTS (SELECT 1 FROM wa_conversations c WHERE c.id = conversation_id));
CREATE POLICY seller_insert_calls ON wa_calls AS RESTRICTIVE FOR INSERT TO g360_app
  WITH CHECK (app_current_role() <> 'seller' OR EXISTS (SELECT 1 FROM wa_conversations c WHERE c.id = conversation_id AND c.assigned_to = app_current_user()));
CREATE POLICY seller_update_calls ON wa_calls AS RESTRICTIVE FOR UPDATE TO g360_app
  USING (app_current_role() <> 'seller' OR EXISTS (SELECT 1 FROM wa_conversations c WHERE c.id = conversation_id AND c.assigned_to = app_current_user()))
  WITH CHECK (app_current_role() <> 'seller' OR EXISTS (SELECT 1 FROM wa_conversations c WHERE c.id = conversation_id AND c.assigned_to = app_current_user()));

-- Lista por caixa (Novos = abertas sem responsável)
CREATE INDEX wa_conversations_novos_idx ON wa_conversations (tenant_id, last_message_at DESC) WHERE assigned_to IS NULL AND status = 'open';

-- 2) Iniciar atendimento
CREATE FUNCTION claim_wa_conversation(p_id uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_tenant uuid := app_current_tenant();
  v_user   uuid := app_current_user();
  v_conv   record;
  v_owner  uuid;
BEGIN
  IF v_tenant IS NULL OR v_user IS NULL OR p_id IS NULL THEN
    RAISE EXCEPTION 'sem sessão' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM users WHERE tenant_id = v_tenant AND id = v_user AND active) THEN
    RAISE EXCEPTION 'usuário inativo' USING ERRCODE = '42501';
  END IF;

  SELECT id, assigned_to, status, lead_id INTO v_conv
    FROM wa_conversations WHERE tenant_id = v_tenant AND id = p_id FOR UPDATE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  IF v_conv.assigned_to = v_user THEN RETURN 'already'; END IF;
  IF v_conv.assigned_to IS NOT NULL THEN RETURN 'taken'; END IF;

  IF v_conv.lead_id IS NOT NULL THEN
    SELECT owner_id INTO v_owner FROM leads WHERE tenant_id = v_tenant AND id = v_conv.lead_id FOR UPDATE;
    IF v_owner IS NOT NULL AND v_owner <> v_user THEN RETURN 'lead_owned'; END IF;
  END IF;
  -- Encerrada sem responsável: só quem já é dono do lead (o vendedor nem a vê na lista)
  IF v_conv.status <> 'open' AND (v_owner IS DISTINCT FROM v_user) THEN RETURN 'not_found'; END IF;

  IF v_conv.lead_id IS NOT NULL AND v_owner IS NULL THEN
    UPDATE leads SET owner_id = v_user, updated_at = now() WHERE tenant_id = v_tenant AND id = v_conv.lead_id;
    INSERT INTO lead_events (tenant_id, lead_id, user_id, type, data)
    VALUES (v_tenant, v_conv.lead_id, v_user, 'updated', '["ownerId","atendimento"]');
  END IF;
  UPDATE wa_conversations SET assigned_to = v_user WHERE tenant_id = v_tenant AND id = p_id;
  RETURN 'ok';
END $$;
REVOKE ALL ON FUNCTION claim_wa_conversation(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION claim_wa_conversation(uuid) TO g360_app;

-- 3) Número já é de lead/cliente de outro vendedor?
--    Mesma normalização do sistema: só dígitos, sem "00" na frente, com 55 se vier só DDD + número.
CREATE FUNCTION wa_phone_owned_by_other(p_phone text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  WITH n AS (SELECT app_current_tenant() AS t, app_current_user() AS u),
  cand AS (
    SELECT l.owner_id, regexp_replace(coalesce(l.phone, ''), '[^0-9]', '', 'g') AS d
      FROM leads l, n WHERE l.tenant_id = n.t
       AND right(regexp_replace(coalesce(l.phone, ''), '[^0-9]', '', 'g'), 8) = right(p_phone, 8)
    UNION ALL
    SELECT c.owner_id, regexp_replace(coalesce(c.phone, ''), '[^0-9]', '', 'g')
      FROM customers c, n WHERE c.tenant_id = n.t
       AND right(regexp_replace(coalesce(c.phone, ''), '[^0-9]', '', 'g'), 8) = right(p_phone, 8)
  ),
  norm AS (
    SELECT owner_id, CASE WHEN length(x) IN (10, 11) THEN '55' || x ELSE x END AS d
      FROM (SELECT owner_id, CASE WHEN d LIKE '00%' THEN substr(d, 3) ELSE d END AS x FROM cand) y
  )
  SELECT p_phone ~ '^[0-9]{10,15}$' AND EXISTS (
    SELECT 1 FROM norm, n WHERE norm.d = p_phone AND norm.owner_id IS NOT NULL AND norm.owner_id <> n.u)
$$;
REVOKE ALL ON FUNCTION wa_phone_owned_by_other(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION wa_phone_owned_by_other(text) TO g360_app;
