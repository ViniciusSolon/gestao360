-- 037_fora_do_horario.sql — Resposta automática fora do horário (WhatsApp)
--
--  * wa_inbox_settings: configuração do atendimento por empresa (uma linha). Começa
--    DESLIGADA: nada muda para quem já usa até o gerente ligar.
--  * wa_messages.auto: marca as mensagens que o sistema mandou sozinho ('away' = fora do
--    horário). Elas não contam como resposta do vendedor (sent_by fica vazio) e servem
--    para não repetir o aviso para o mesmo cliente em menos de 12 h.
--  O horário usado é o "Horário de trabalho" já cadastrado em Organização › Metas.
--
-- Dados existentes: nenhum é alterado (coluna nova vazia, tabela nova).

CREATE TABLE wa_inbox_settings (
  tenant_id     uuid PRIMARY KEY REFERENCES tenants(id),
  away_enabled  boolean NOT NULL DEFAULT false,
  away_message  text NOT NULL DEFAULT 'Olá! Recebemos sua mensagem fora do nosso horário de atendimento. Assim que voltarmos, um vendedor responde por aqui.'
                CHECK (length(away_message) BETWEEN 1 AND 1000),
  updated_by    uuid,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, updated_by) REFERENCES users (tenant_id, id) ON DELETE SET NULL (updated_by)
);
ALTER TABLE wa_inbox_settings ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON wa_inbox_settings TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, UPDATE ON wa_inbox_settings TO g360_app;
GRANT SELECT ON wa_inbox_settings TO g360_platform;

ALTER TABLE wa_messages ADD COLUMN auto text CHECK (auto IS NULL OR auto IN ('away', 'menu'));
CREATE INDEX wa_messages_auto_idx ON wa_messages (conversation_id, created_at) WHERE auto IS NOT NULL;
