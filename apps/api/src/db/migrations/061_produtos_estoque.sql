-- 061: Produtos completos e estoque (Lever Gestão › Produtos)
--
-- 1) products: código interno sequencial (os que já existem ganham código na ordem de cadastro),
--    unidade, CEST, origem da mercadoria, código de barras, código original, categoria, tipo de
--    produção, CNPJ do fabricante, tipo de produto, se controla estoque, informações adicionais,
--    preço mínimo, preço anterior (gravado sozinho quando o preço muda), comissão, peso, medidas,
--    cores e tamanho. O cadastro continua um só com o CRM.
-- 2) product_categories: lista da empresa (o gerente cadastra na hora, como no financeiro).
-- 3) stock_locations: locais de estoque da empresa (ex.: EM, EA, SC), com um padrão.
-- 4) stock_movements: o estoque é o livro de movimentos (entrada, saída, ajuste, transferência,
--    venda). Só se acrescenta: nenhum movimento é alterado nem apagado; o saldo é a soma.
--    Gerente para cima movimenta; todos da empresa consultam.
--
-- Nada é apagado; preço, imposto e propostas existentes não mudam.

CREATE TABLE product_categories (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL REFERENCES tenants(id),
  name       text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 80),
  active     boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);
CREATE UNIQUE INDEX product_categories_name_uq ON product_categories (tenant_id, lower(btrim(name)));
ALTER TABLE product_categories ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON product_categories TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY manager_writes ON product_categories AS RESTRICTIVE FOR INSERT TO g360_app
  WITH CHECK (app_current_role() IN ('owner', 'admin', 'manager'));
CREATE POLICY manager_updates ON product_categories AS RESTRICTIVE FOR UPDATE TO g360_app
  USING (app_current_role() IN ('owner', 'admin', 'manager'));
GRANT SELECT, INSERT ON product_categories TO g360_app;
GRANT UPDATE (name, active) ON product_categories TO g360_app;

ALTER TABLE products
  ADD COLUMN code               bigint,
  ADD COLUMN unit               text NOT NULL DEFAULT 'UN' CHECK (unit ~ '^[A-Za-z0-9./²³-]{1,6}$'),
  ADD COLUMN cest               text CHECK (cest IS NULL OR cest ~ '^[0-9]{7}$'),
  -- origem da mercadoria (tabela da NF-e: 0 nacional, 1 e 2 estrangeira, 3 a 8 demais)
  ADD COLUMN origin             smallint NOT NULL DEFAULT 0 CHECK (origin BETWEEN 0 AND 8),
  ADD COLUMN barcode            text CHECK (barcode IS NULL OR barcode ~ '^([0-9]{8}|[0-9]{12,14})$'),
  ADD COLUMN original_code      text CHECK (original_code IS NULL OR length(original_code) <= 60),
  ADD COLUMN category_id        uuid,
  ADD COLUMN production_type    text NOT NULL DEFAULT 'third' CHECK (production_type IN ('own', 'third')),
  ADD COLUMN manufacturer_cnpj  text CHECK (manufacturer_cnpj IS NULL OR manufacturer_cnpj ~ '^[0-9]{14}$'),
  ADD COLUMN product_type       text NOT NULL DEFAULT 'normal' CHECK (product_type IN ('normal', 'raw_material', 'consumption', 'service')),
  ADD COLUMN inventoriable      boolean NOT NULL DEFAULT true,
  ADD COLUMN extra_info         text CHECK (extra_info IS NULL OR length(extra_info) <= 2000),
  ADD COLUMN min_price_cents    bigint CHECK (min_price_cents IS NULL OR min_price_cents >= 0),
  ADD COLUMN previous_price_cents bigint CHECK (previous_price_cents IS NULL OR previous_price_cents >= 0),
  ADD COLUMN commission_bp      integer NOT NULL DEFAULT 0 CHECK (commission_bp BETWEEN 0 AND 10000),
  ADD COLUMN gross_weight_kg    numeric(12,3) CHECK (gross_weight_kg IS NULL OR gross_weight_kg >= 0),
  ADD COLUMN net_weight_kg      numeric(12,3) CHECK (net_weight_kg IS NULL OR net_weight_kg >= 0),
  ADD COLUMN height_cm          numeric(10,2) CHECK (height_cm IS NULL OR height_cm >= 0),
  ADD COLUMN width_cm           numeric(10,2) CHECK (width_cm IS NULL OR width_cm >= 0),
  ADD COLUMN length_cm          numeric(10,2) CHECK (length_cm IS NULL OR length_cm >= 0),
  ADD COLUMN color_primary      text CHECK (color_primary IS NULL OR color_primary ~ '^#[0-9a-fA-F]{6}$'),
  ADD COLUMN color_secondary    text CHECK (color_secondary IS NULL OR color_secondary ~ '^#[0-9a-fA-F]{6}$'),
  ADD COLUMN size               text CHECK (size IS NULL OR length(size) <= 40),
  ADD COLUMN updated_at         timestamptz,
  ADD FOREIGN KEY (tenant_id, category_id) REFERENCES product_categories (tenant_id, id);

-- Código interno dos produtos existentes, na ordem de cadastro, e o contador para os novos
UPDATE products p SET code = n.rn
  FROM (SELECT id, row_number() OVER (PARTITION BY tenant_id ORDER BY created_at, id) AS rn FROM products) n
 WHERE n.id = p.id;
INSERT INTO tenant_counters (tenant_id, name, value)
  SELECT tenant_id, 'product_code', max(code) FROM products GROUP BY tenant_id
  ON CONFLICT (tenant_id, name) DO UPDATE SET value = GREATEST(tenant_counters.value, EXCLUDED.value);

CREATE FUNCTION products_next_code() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.code IS NULL THEN
    INSERT INTO tenant_counters (tenant_id, name, value) VALUES (NEW.tenant_id, 'product_code', 1)
      ON CONFLICT (tenant_id, name) DO UPDATE SET value = tenant_counters.value + 1
      RETURNING value INTO NEW.code;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER products_next_code BEFORE INSERT ON products FOR EACH ROW EXECUTE FUNCTION products_next_code();
ALTER TABLE products ALTER COLUMN code SET NOT NULL;
CREATE UNIQUE INDEX products_code_uq ON products (tenant_id, code);

-- Preço anterior: guardado sozinho quando o preço de venda muda
CREATE FUNCTION products_previous_price() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.price_cents IS DISTINCT FROM OLD.price_cents THEN
    NEW.previous_price_cents := OLD.price_cents;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER products_previous_price BEFORE UPDATE OF price_cents ON products FOR EACH ROW EXECUTE FUNCTION products_previous_price();

GRANT UPDATE (unit, cest, origin, barcode, original_code, category_id, production_type, manufacturer_cnpj, product_type,
              inventoriable, extra_info, min_price_cents, previous_price_cents, commission_bp, gross_weight_kg, net_weight_kg,
              height_cm, width_cm, length_cm, color_primary, color_secondary, size, updated_at)
  ON products TO g360_app;

CREATE TABLE stock_locations (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL REFERENCES tenants(id),
  code       text NOT NULL CHECK (code ~ '^[A-Z0-9]{1,6}$'),
  name       text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 80),
  is_default boolean NOT NULL DEFAULT false,
  active     boolean NOT NULL DEFAULT true,
  position   integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (NOT is_default OR active)
);
CREATE UNIQUE INDEX stock_locations_code_uq ON stock_locations (tenant_id, code);
CREATE UNIQUE INDEX stock_locations_default_uq ON stock_locations (tenant_id) WHERE is_default;
ALTER TABLE stock_locations ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON stock_locations TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY manager_writes ON stock_locations AS RESTRICTIVE FOR INSERT TO g360_app
  WITH CHECK (app_current_role() IN ('owner', 'admin', 'manager'));
CREATE POLICY manager_updates ON stock_locations AS RESTRICTIVE FOR UPDATE TO g360_app
  USING (app_current_role() IN ('owner', 'admin', 'manager'));
GRANT SELECT, INSERT ON stock_locations TO g360_app;
GRANT UPDATE (code, name, is_default, active, position) ON stock_locations TO g360_app;

CREATE TABLE stock_movements (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  product_id  uuid NOT NULL,
  location_id uuid NOT NULL,
  -- quantidade com sinal: + entra, − sai
  quantity    numeric(14,3) NOT NULL CHECK (quantity <> 0 AND abs(quantity) <= 1000000000),
  kind        text NOT NULL CHECK (kind IN ('in', 'out', 'adjust', 'transfer', 'sale')),
  note        text CHECK (note IS NULL OR length(note) <= 300),
  order_id    uuid,
  transfer_id uuid,
  created_by  uuid,
  created_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, product_id) REFERENCES products (tenant_id, id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES stock_locations (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES users (tenant_id, id) ON DELETE SET NULL (created_by),
  CHECK (kind <> 'in' OR quantity > 0),
  CHECK (kind NOT IN ('out', 'sale') OR quantity < 0),
  CHECK ((kind = 'sale') = (order_id IS NOT NULL)),
  CHECK ((kind = 'transfer') = (transfer_id IS NOT NULL))
);
CREATE INDEX stock_movements_balance_idx ON stock_movements (tenant_id, product_id, location_id);
CREATE INDEX stock_movements_recent_idx ON stock_movements (tenant_id, product_id, created_at DESC);
-- uma baixa por item e local em cada pedido (nota registrada uma vez só)
CREATE UNIQUE INDEX stock_movements_sale_uq ON stock_movements (tenant_id, order_id, product_id, location_id) WHERE kind = 'sale';
ALTER TABLE stock_movements ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON stock_movements TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY manager_writes ON stock_movements AS RESTRICTIVE FOR INSERT TO g360_app
  WITH CHECK (app_current_role() IN ('owner', 'admin', 'manager'));
-- só acrescenta: sem UPDATE nem DELETE
GRANT SELECT, INSERT ON stock_movements TO g360_app;
