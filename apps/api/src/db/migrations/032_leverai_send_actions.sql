-- 032_leverai_send_actions.sql — LeverAI modo Agente: propostas de envio de WhatsApp e e-mail
--
-- Só amplia a lista de tipos aceitos em leverai_actions.kind (migration 031) com:
--   * send_whatsapp: mensagem de WhatsApp para leads (modelo aprovado, ou texto livre só para
--     quem está dentro da janela de 24 h da Meta);
--   * send_email: e-mail para leads (pela caixa do próprio vendedor ou pelo e-mail da empresa).
-- Como as outras propostas, nada é enviado sem o clique em Confirmar de quem pediu. Cada
-- mensagem entra na conversa do lead no Atendimento e sai pela fila do worker.
--
-- Não altera dados existentes (a lista nova contém todos os tipos antigos).

ALTER TABLE leverai_actions DROP CONSTRAINT leverai_actions_kind_check;
ALTER TABLE leverai_actions ADD CONSTRAINT leverai_actions_kind_check
  CHECK (kind IN ('move_leads','create_activities','update_lead','complete_activities','send_whatsapp','send_email'));
