-- 049: Impostos por produto — atuais (IPI, ICMS, PIS/COFINS) e da reforma tributária
--      (CBS, IBS, Imposto Seletivo; LC 214/2025), com a classificação tributária.
--
-- Como cada um entra no total da proposta (regra no servidor, lib/pricing.ts):
--   - IPI, Imposto Seletivo, CBS e IBS: por fora (somam no total);
--   - ICMS e PIS/COFINS: por dentro (já estão no preço; só aparecem destacados);
--   - em 2026 (fase de teste) CBS 0,9% e IBS 0,1% são só informativos (compensados), não somam;
--   - a alíquota única de hoje (tax_rate_bp) continua e vira "outros impostos" (por fora),
--     então produto e proposta existentes NÃO mudam de valor.
--
-- O item da proposta guarda uma cópia das alíquotas e se a reforma já era cobrada quando a
-- proposta foi feita (reform_charged): mudar o produto depois não muda proposta já feita.
--
-- Nada é apagado: só colunas novas, com padrão 0 / nulo.

ALTER TABLE products
  ADD COLUMN ipi_bp        integer NOT NULL DEFAULT 0 CHECK (ipi_bp BETWEEN 0 AND 10000),
  ADD COLUMN icms_bp       integer NOT NULL DEFAULT 0 CHECK (icms_bp BETWEEN 0 AND 10000),
  ADD COLUMN pis_cofins_bp integer NOT NULL DEFAULT 0 CHECK (pis_cofins_bp BETWEEN 0 AND 10000),
  ADD COLUMN cbs_bp        integer NOT NULL DEFAULT 0 CHECK (cbs_bp BETWEEN 0 AND 10000),
  ADD COLUMN ibs_bp        integer NOT NULL DEFAULT 0 CHECK (ibs_bp BETWEEN 0 AND 10000),
  ADD COLUMN is_bp         integer NOT NULL DEFAULT 0 CHECK (is_bp BETWEEN 0 AND 10000),
  -- classificação tributária do IBS/CBS (cClassTrib, 6 dígitos) e CST (3 dígitos)
  ADD COLUMN cclass_trib   text CHECK (cclass_trib ~ '^[0-9]{6}$'),
  ADD COLUMN cst_ibs_cbs   text CHECK (cst_ibs_cbs ~ '^[0-9]{3}$');

GRANT UPDATE (ipi_bp, icms_bp, pis_cofins_bp, cbs_bp, ibs_bp, is_bp, cclass_trib, cst_ibs_cbs) ON products TO g360_app;

ALTER TABLE proposal_items
  ADD COLUMN ipi_bp         integer NOT NULL DEFAULT 0 CHECK (ipi_bp BETWEEN 0 AND 10000),
  ADD COLUMN icms_bp        integer NOT NULL DEFAULT 0 CHECK (icms_bp BETWEEN 0 AND 10000),
  ADD COLUMN pis_cofins_bp  integer NOT NULL DEFAULT 0 CHECK (pis_cofins_bp BETWEEN 0 AND 10000),
  ADD COLUMN cbs_bp         integer NOT NULL DEFAULT 0 CHECK (cbs_bp BETWEEN 0 AND 10000),
  ADD COLUMN ibs_bp         integer NOT NULL DEFAULT 0 CHECK (ibs_bp BETWEEN 0 AND 10000),
  ADD COLUMN is_bp          integer NOT NULL DEFAULT 0 CHECK (is_bp BETWEEN 0 AND 10000),
  ADD COLUMN cclass_trib    text CHECK (cclass_trib ~ '^[0-9]{6}$'),
  ADD COLUMN reform_charged boolean NOT NULL DEFAULT false;
