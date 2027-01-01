-- 073: Lixeira (exclusão lógica) — o que o usuário apaga some da tela, mas fica guardado no banco
--
-- Como funciona: em cada tabela de dados do cliente, um gatilho copia a linha apagada (inteira,
-- em JSON) para a tabela deleted_records ANTES de ela sair da tabela original. Vale para a exclusão
-- feita na tela, pela API, por automação e também para o que sai em cascata (ex.: as etiquetas de
-- um lead apagado). Assim:
--   * nenhuma consulta do sistema precisa mudar (não existe "esqueci o WHERE deleted_at IS NULL");
--   * as regras de unicidade continuam valendo (dá para recriar uma etiqueta com o mesmo nome);
--   * o registro fica guardado com quem apagou, o cargo e quando.
--
-- Quem vê a lixeira: só a equipe da Lever (papel g360_platform, só leitura). O app das empresas
-- não lê nem altera a lixeira. Ninguém além do dono do banco apaga ou muda o que está nela.
--
-- Segredos NÃO vão para a lixeira (tokens, chaves e hashes são retirados da cópia, inclusive os
-- tokens do emissor de nota fiscal) e a foto do
-- usuário (avatar) também não. Tabelas técnicas e passageiras (sessões, fila de tarefas, chaves de
-- idempotência, auditoria, limites de uso, notificações, convites, troca de senha) ficam de fora.
--
-- Só cria coisa nova: nenhum dado existente é alterado ou apagado.

CREATE TABLE deleted_records (
  id           bigserial PRIMARY KEY,
  tenant_id    uuid,
  table_name   text NOT NULL,
  record_id    text,
  data         jsonb NOT NULL,
  deleted_by   uuid,
  deleted_role text,            -- cargo de quem apagou; 'sistema' = tarefa automática / equipe Lever
  deleted_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX deleted_records_tenant_idx ON deleted_records (tenant_id, deleted_at DESC);
CREATE INDEX deleted_records_record_idx ON deleted_records (table_name, record_id);

ALTER TABLE deleted_records ENABLE ROW LEVEL SECURITY;
-- Sem política para g360_app: o app das empresas não enxerga a lixeira
GRANT SELECT ON deleted_records TO g360_platform;

-- Copia a linha apagada para a lixeira. Argumentos do gatilho: colunas que NÃO vão (segredos).
CREATE FUNCTION archive_deleted_row() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_data jsonb := to_jsonb(OLD);
  v_col  text;
BEGIN
  FOREACH v_col IN ARRAY coalesce(TG_ARGV, '{}'::text[]) LOOP
    v_data := v_data - v_col;
  END LOOP;
  INSERT INTO deleted_records (tenant_id, table_name, record_id, data, deleted_by, deleted_role)
  VALUES (nullif(v_data ->> 'tenant_id', '')::uuid, TG_TABLE_NAME, v_data ->> 'id', v_data,
          app_current_user(), coalesce(nullif(current_setting('app.role', true), ''), 'sistema'));
  RETURN OLD;
END $$;
REVOKE ALL ON FUNCTION archive_deleted_row() FROM PUBLIC;

-- Tabelas de dados das empresas (cada uma com o seu gatilho)
CREATE TRIGGER archive_on_delete BEFORE DELETE ON activities           FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON attendance_settings  FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON automation_versions  FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON automations          FOR EACH ROW EXECUTE FUNCTION archive_deleted_row('webhook_key_hash');
CREATE TRIGGER archive_on_delete BEFORE DELETE ON business_hours       FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON campaign_recipients  FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON campaigns            FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON contact_opt_outs     FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON credit_approver_profiles FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON customer_events      FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON customer_purchases   FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON customers            FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON departments          FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON email_conversations  FOR EACH ROW EXECUTE FUNCTION archive_deleted_row('reply_token');
CREATE TRIGGER archive_on_delete BEFORE DELETE ON email_inboxes        FOR EACH ROW EXECUTE FUNCTION archive_deleted_row('token');
CREATE TRIGGER archive_on_delete BEFORE DELETE ON email_messages       FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON inactivity_rules     FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON lead_events          FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON lead_tags            FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON leads                FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON leverai_actions      FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON marketing_spend      FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON metric_goals         FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON order_stages         FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON orders               FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON pipeline_stages      FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON pipelines            FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON product_costs        FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON product_images       FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON products             FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON proposal_branding    FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON proposal_items       FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON proposals            FOR EACH ROW EXECUTE FUNCTION archive_deleted_row('share_token');
CREATE TRIGGER archive_on_delete BEFORE DELETE ON prospect_hunts       FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON prospect_places      FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON prospect_settings    FOR EACH ROW EXECUTE FUNCTION archive_deleted_row('secret_enc');
CREATE TRIGGER archive_on_delete BEFORE DELETE ON prospect_sweeps      FOR EACH ROW EXECUTE FUNCTION archive_deleted_row('next_token');
CREATE TRIGGER archive_on_delete BEFORE DELETE ON sales_goals          FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON squads               FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON subscriptions        FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON tags                 FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON tenant_channels      FOR EACH ROW EXECUTE FUNCTION archive_deleted_row('secret_enc');
CREATE TRIGGER archive_on_delete BEFORE DELETE ON user_avatars         FOR EACH ROW EXECUTE FUNCTION archive_deleted_row('content');
CREATE TRIGGER archive_on_delete BEFORE DELETE ON user_mailboxes       FOR EACH ROW EXECUTE FUNCTION archive_deleted_row('secret_enc');
CREATE TRIGGER archive_on_delete BEFORE DELETE ON user_profiles        FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON user_squads          FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON users                FOR EACH ROW EXECUTE FUNCTION archive_deleted_row('password_hash');
CREATE TRIGGER archive_on_delete BEFORE DELETE ON wa_calls             FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON wa_conversations     FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON wa_inbox_settings    FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON wa_menu_options      FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON wa_messages          FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON wa_number_sellers    FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON wa_numbers           FOR EACH ROW EXECUTE FUNCTION archive_deleted_row('secret_enc', 'evo_key_enc', 'evo_token_hash', 'pin_enc');
CREATE TRIGGER archive_on_delete BEFORE DELETE ON wa_quick_replies     FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON wa_templates         FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();

-- Tabelas do Lever Gestão (migrations 054 a 072)
CREATE TRIGGER archive_on_delete BEFORE DELETE ON bank_imports         FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON bank_lines           FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON cash_entries         FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON customer_contacts    FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON data_import_errors   FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON data_imports         FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON dre_settings         FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON fin_options          FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON fin_transfers        FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON payable_payments     FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON payables             FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON product_categories   FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON receivable_payments  FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON receivables          FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON stock_locations      FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON stock_movements      FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON stock_settings       FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON suppliers            FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON tenant_params        FOR EACH ROW EXECUTE FUNCTION archive_deleted_row();
CREATE TRIGGER archive_on_delete BEFORE DELETE ON tenant_fiscal        FOR EACH ROW EXECUTE FUNCTION archive_deleted_row('token_enc', 'token_hint', 'token_homolog_enc', 'token_prod_enc', 'hook_secret_hash');
