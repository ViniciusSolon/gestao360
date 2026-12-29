-- 070: Motivo da perda também na PROPOSTA
--
-- Até aqui o motivo da perda ficava só no lead (leads.lost_reason), e só quando todas as propostas
-- dele eram recusadas. Agora a proposta recusada (botão "Recusada" ou card arrastado para Perdido)
-- guarda o motivo escolhido na janela de motivos de perda. O lead continua recebendo o motivo como antes.
--
-- Só acrescenta uma coluna; nada é apagado e as propostas já recusadas ficam sem motivo (NULL).

ALTER TABLE proposals
  ADD COLUMN lost_reason text CHECK (lost_reason IS NULL OR length(lost_reason) BETWEEN 1 AND 300);

GRANT UPDATE (lost_reason) ON proposals TO g360_app;
