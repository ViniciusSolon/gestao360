-- 035_contatos.sql — Contatos do Atendimento
--
-- O "contato" é o próprio lead (mesmas regras: vendedor vê só os dele). Para o
-- cadastro de contato do Atendimento, o lead ganha dois campos opcionais:
--   * instagram: usuário do Instagram, sem o @ (até 30 caracteres: letras, números, . e _)
--   * notes: notas internas (até 2000 caracteres), nunca enviadas ao cliente
--
-- Dados existentes: nenhum é alterado (colunas novas, vazias).

ALTER TABLE leads ADD COLUMN instagram text CHECK (instagram IS NULL OR instagram ~ '^[A-Za-z0-9._]{1,30}$');
ALTER TABLE leads ADD COLUMN notes text CHECK (notes IS NULL OR length(notes) <= 2000);
