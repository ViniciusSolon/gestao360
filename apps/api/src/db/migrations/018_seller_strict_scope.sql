-- 018_seller_strict_scope.sql — vendedor vê só o que é DELE (leads e propostas)
--
-- Antes (009): vendedor via os leads dele E os leads sem responsável.
-- Agora: vendedor vê, cria e altera só leads em que ELE é o responsável, e só
-- propostas em que ELE é o responsável. Gerente, administrador e proprietário
-- continuam vendo tudo da empresa.
--
-- Sem papel definido na transação continua sendo tratado como vendedor (o mais
-- restrito). Painel/worker (g360_platform) e funções SECURITY DEFINER não mudam.
-- Não altera dados. Leads hoje sem responsável continuam existindo e visíveis para
-- gerente/admin/proprietário, que podem atribuí-los a um vendedor.

DROP POLICY seller_own_leads ON leads;
CREATE POLICY seller_own_leads ON leads AS RESTRICTIVE TO g360_app
  USING (app_current_role() <> 'seller' OR owner_id = app_current_user())
  WITH CHECK (app_current_role() <> 'seller' OR owner_id = app_current_user());

CREATE POLICY seller_own_proposals ON proposals AS RESTRICTIVE TO g360_app
  USING (app_current_role() <> 'seller' OR owner_id = app_current_user())
  WITH CHECK (app_current_role() <> 'seller' OR owner_id = app_current_user());
