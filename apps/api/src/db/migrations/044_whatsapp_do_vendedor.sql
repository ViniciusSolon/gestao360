-- 044_whatsapp_do_vendedor.sql — Número de WhatsApp do vendedor
--
-- Um número pode pertencer a um vendedor (owner_user_id). Regras:
--  * As conversas desse número são do vendedor dono e dos gestores (gerente, admin, dono).
--    Outro vendedor não vê nem grava nada nelas (RLS abaixo, não só a API).
--  * O vendedor só enxerga os números da empresa (sem dono) e os dele; só altera os dele.
--  * Número de vendedor nunca é o principal (o principal é o da empresa: campanhas, LeverAI).
--  * Se o usuário for apagado, o número volta para a empresa (ON DELETE SET NULL).
--
-- tenants.wa_unofficial_sellers_at/by: o dono autorizou os vendedores a conectarem o próprio
-- número pela conexão não oficial (QR Code). NULL = só o dono conecta esse tipo.
--
-- Dados existentes: nada é apagado nem alterado; todos os números atuais ficam sem dono
-- (continuam sendo da empresa) e as conversas continuam visíveis como hoje.

ALTER TABLE wa_numbers
  ADD COLUMN owner_user_id uuid,
  ADD CONSTRAINT wa_numbers_owner_fk FOREIGN KEY (tenant_id, owner_user_id) REFERENCES users (tenant_id, id) ON DELETE SET NULL (owner_user_id),
  ADD CONSTRAINT wa_numbers_owner_not_default CHECK (owner_user_id IS NULL OR NOT is_default);
CREATE INDEX wa_numbers_owner_idx ON wa_numbers (tenant_id, owner_user_id) WHERE owner_user_id IS NOT NULL;

ALTER TABLE tenants
  ADD COLUMN wa_unofficial_sellers_at timestamptz,
  ADD COLUMN wa_unofficial_sellers_by uuid REFERENCES users (id) ON DELETE SET NULL;
GRANT UPDATE (wa_unofficial_sellers_at, wa_unofficial_sellers_by) ON tenants TO g360_app;

-- O número da conversa é de OUTRO usuário? (SECURITY DEFINER: o vendedor não enxerga esse número)
CREATE FUNCTION wa_number_owned_by_other(p_number uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM wa_numbers
     WHERE id = p_number AND tenant_id = app_current_tenant()
       AND owner_user_id IS NOT NULL AND owner_user_id IS DISTINCT FROM app_current_user()
  );
$$;
REVOKE ALL ON FUNCTION wa_number_owned_by_other(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION wa_number_owned_by_other(uuid) TO g360_app;

-- Conversas: além da regra de hoje (033), o vendedor não vê nem grava em número de outro.
-- Mensagens e ligações seguem as conversas (as políticas delas consultam wa_conversations).
DROP POLICY seller_see_conversations ON wa_conversations;
CREATE POLICY seller_see_conversations ON wa_conversations AS RESTRICTIVE FOR SELECT TO g360_app
  USING (app_current_role() <> 'seller'
         OR ((assigned_to = app_current_user() OR (assigned_to IS NULL AND status = 'open')) AND NOT wa_number_owned_by_other(number_id)));
DROP POLICY seller_insert_conversations ON wa_conversations;
CREATE POLICY seller_insert_conversations ON wa_conversations AS RESTRICTIVE FOR INSERT TO g360_app
  WITH CHECK (app_current_role() <> 'seller' OR (assigned_to = app_current_user() AND NOT wa_number_owned_by_other(number_id)));
DROP POLICY seller_update_conversations ON wa_conversations;
CREATE POLICY seller_update_conversations ON wa_conversations AS RESTRICTIVE FOR UPDATE TO g360_app
  USING (app_current_role() <> 'seller' OR (assigned_to = app_current_user() AND NOT wa_number_owned_by_other(number_id)))
  WITH CHECK (app_current_role() <> 'seller' OR (assigned_to = app_current_user() AND NOT wa_number_owned_by_other(number_id)));

-- Números: o vendedor vê os da empresa e os dele; cria, altera e remove só os dele
CREATE POLICY seller_see_numbers ON wa_numbers AS RESTRICTIVE FOR SELECT TO g360_app
  USING (app_current_role() <> 'seller' OR owner_user_id IS NULL OR owner_user_id = app_current_user());
CREATE POLICY seller_insert_numbers ON wa_numbers AS RESTRICTIVE FOR INSERT TO g360_app
  WITH CHECK (app_current_role() <> 'seller' OR owner_user_id = app_current_user());
CREATE POLICY seller_update_numbers ON wa_numbers AS RESTRICTIVE FOR UPDATE TO g360_app
  USING (app_current_role() <> 'seller' OR owner_user_id = app_current_user())
  WITH CHECK (app_current_role() <> 'seller' OR owner_user_id = app_current_user());
CREATE POLICY seller_delete_numbers ON wa_numbers AS RESTRICTIVE FOR DELETE TO g360_app
  USING (app_current_role() <> 'seller' OR owner_user_id = app_current_user());
