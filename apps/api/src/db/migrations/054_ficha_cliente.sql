-- 054: Ficha do cliente (Vendas › Carteira › cliente): endereço e vários contatos
--
-- 1) customers ganha UM endereço (CEP, rua, número, complemento, bairro, cidade, UF), tudo opcional.
--    Quem pode editar o cliente (vendedor dono, gestor+) edita o endereço; mesma regra de antes.
-- 2) customer_contacts: as PESSOAS do cliente (comprador, financeiro, dono...), com cargo,
--    telefone e e-mail. Um só pode ser o principal. O e-mail e o telefone que já existem em
--    customers continuam sendo os da empresa.
--    Mesma regra do cliente: vendedor vê e altera só os contatos dos clientes em que ele é o dono.
--
-- Só acrescenta colunas e uma tabela; nada é apagado e nenhum dado existente muda.

ALTER TABLE customers
  ADD COLUMN address_zip        text CHECK (address_zip IS NULL OR address_zip ~ '^[0-9]{8}$'),
  ADD COLUMN address_street     text CHECK (address_street IS NULL OR length(address_street) <= 160),
  ADD COLUMN address_number     text CHECK (address_number IS NULL OR length(address_number) <= 20),
  ADD COLUMN address_complement text CHECK (address_complement IS NULL OR length(address_complement) <= 80),
  ADD COLUMN address_district   text CHECK (address_district IS NULL OR length(address_district) <= 80),
  ADD COLUMN address_city       text CHECK (address_city IS NULL OR length(address_city) <= 80),
  ADD COLUMN address_state      text CHECK (address_state IS NULL OR address_state ~ '^[A-Z]{2}$');

GRANT UPDATE (address_zip, address_street, address_number, address_complement, address_district, address_city, address_state)
  ON customers TO g360_app;

CREATE TABLE customer_contacts (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  customer_id uuid NOT NULL,
  name        text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  role        text CHECK (role IS NULL OR length(role) <= 80),
  phone       text CHECK (phone IS NULL OR length(phone) <= 40),
  email       text CHECK (email IS NULL OR length(email) <= 200),
  is_primary  boolean NOT NULL DEFAULT false,
  notes       text CHECK (notes IS NULL OR length(notes) <= 500),
  created_by  uuid,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES customers (tenant_id, id)
);
CREATE INDEX customer_contacts_customer_idx ON customer_contacts (tenant_id, customer_id);
CREATE UNIQUE INDEX customer_contacts_primary_uq ON customer_contacts (tenant_id, customer_id) WHERE is_primary;

ALTER TABLE customer_contacts ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON customer_contacts TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY seller_own_customer_contacts ON customer_contacts AS RESTRICTIVE TO g360_app
  USING (app_current_role() <> 'seller' OR EXISTS (SELECT 1 FROM customers cu WHERE cu.id = customer_id AND cu.owner_id = app_current_user()))
  WITH CHECK (app_current_role() <> 'seller' OR EXISTS (SELECT 1 FROM customers cu WHERE cu.id = customer_id AND cu.owner_id = app_current_user()));

GRANT SELECT, INSERT, DELETE ON customer_contacts TO g360_app;
GRANT UPDATE (name, role, phone, email, is_primary, notes, updated_at) ON customer_contacts TO g360_app;
GRANT SELECT ON customer_contacts TO g360_platform;
