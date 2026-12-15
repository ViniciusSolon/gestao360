-- 038_menu_automatico.sql — Menu automático (chatbot de opções numeradas) no WhatsApp
--
-- Quando ligado, o contato NOVO (sem lead ou com lead sem vendedor) recebe uma saudação
-- com opções numeradas ("1 - Vendas", "2 - Suporte"...). A resposta com o número:
--   * encaminha a conversa: para "Novos" (qualquer vendedor pega), para o rodízio, ou
--     para um vendedor escolhido; o lead sem dono vai junto para esse vendedor;
--   * pode pôr uma etiqueta no lead e mandar um texto de confirmação.
-- Resposta que não é opção: o menu é lembrado uma vez; depois a conversa fica em "Novos".
-- Começa DESLIGADO: nada muda para quem já usa até o gerente ligar.
--
-- Dados existentes: nenhum é alterado (colunas novas com padrão/vazias, tabela nova).

ALTER TABLE wa_inbox_settings ADD COLUMN menu_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE wa_inbox_settings ADD COLUMN menu_greeting text NOT NULL
  DEFAULT 'Olá! Obrigado pelo contato. Responda com o número da opção:'
  CHECK (length(menu_greeting) BETWEEN 1 AND 600);

CREATE TABLE wa_menu_options (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  position  smallint NOT NULL CHECK (position BETWEEN 1 AND 9),
  label     text NOT NULL CHECK (length(label) BETWEEN 1 AND 60),
  target    text NOT NULL CHECK (target IN ('novos', 'rotation', 'user')),
  user_id   uuid,
  tag_id    uuid,
  reply     text CHECK (reply IS NULL OR length(reply) BETWEEN 1 AND 1000),
  UNIQUE (tenant_id, position),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id) ON DELETE SET NULL (user_id),
  FOREIGN KEY (tenant_id, tag_id) REFERENCES tags (tenant_id, id) ON DELETE SET NULL (tag_id)
);
ALTER TABLE wa_menu_options ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON wa_menu_options TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, DELETE ON wa_menu_options TO g360_app;
GRANT SELECT ON wa_menu_options TO g360_platform;

-- Estado do menu na conversa: 'pending' (enviado, esperando o número), 'retry' (lembrado
-- uma vez), 'done' (resolvido ou desistiu). menu_at = quando o menu foi enviado.
ALTER TABLE wa_conversations ADD COLUMN menu_state text CHECK (menu_state IS NULL OR menu_state IN ('pending', 'retry', 'done'));
ALTER TABLE wa_conversations ADD COLUMN menu_at timestamptz;

-- O worker põe a etiqueta da opção escolhida no lead
GRANT INSERT ON lead_tags TO g360_platform;
