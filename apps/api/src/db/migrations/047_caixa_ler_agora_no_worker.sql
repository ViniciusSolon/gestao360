-- 047: "Ler agora" da caixa de e-mail passa a rodar no worker
--
-- Problema (produção): o botão "Ler agora" dava "Erro interno". A rota lia a caixa usando a
-- conexão da plataforma (BYPASSRLS), que a API pública NÃO tem em produção — de propósito.
--
-- Agora a rota só pede a leitura (fila de jobs, como os outros envios) e o worker lê. O
-- resultado (o que entrou e o que foi ignorado, com o motivo) fica guardado na própria caixa
-- para a tela buscar. Guarda só o último resultado de cada caixa, no máximo 32 KB.
--
-- Nada é apagado: só uma coluna nova, vazia.

ALTER TABLE user_mailboxes ADD COLUMN sync_report jsonb
  CONSTRAINT user_mailboxes_sync_report_size CHECK (sync_report IS NULL OR pg_column_size(sync_report) <= 32768);
