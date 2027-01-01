-- 074: UF de entrega no pedido (campo próprio para o BI)
--
-- Reunião de 23/12/2026: sem campo para isso, o cliente digitava "entrega MG" na observação do
-- pedido e o BI filtrava o texto (um erro de digitação tirava o pedido do relatório). Confirmado
-- com o cliente: "entrega MG" = UF de destino da mercadoria; os outros termos são outras UFs.
--
-- orders.delivery_state: UF para onde o pedido é entregue. Nasce com a UF do endereço do
-- cliente (quando houver) e é editável no pedido. Continua editável depois da nota.
--
-- Só acrescenta coluna; pedidos existentes ficam sem UF (o usuário optou por não converter as
-- observações antigas). Nada é apagado.

ALTER TABLE orders
  ADD COLUMN delivery_state text CHECK (delivery_state IS NULL OR delivery_state IN (
    'AC','AL','AP','AM','BA','CE','DF','ES','GO','MA','MT','MS','MG','PA','PB','PR','PE','PI','RJ','RN','RS','RO','RR','SC','SP','SE','TO'));
CREATE INDEX orders_delivery_state_idx ON orders (tenant_id, delivery_state);

GRANT UPDATE (delivery_state) ON orders TO g360_app;
