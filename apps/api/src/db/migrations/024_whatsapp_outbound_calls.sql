-- 024_whatsapp_outbound_calls.sql — Ligações pelo WhatsApp feitas PELA EMPRESA
--
-- Como funciona:
--  * O vendedor clica em "Ligar" na conversa. O navegador monta a oferta de conexão (SDP)
--    e a API pede à Meta para chamar o cliente. Só funciona se o cliente autorizou: a
--    própria Meta confere a permissão e recusa a chamada sem ela.
--  * A API grava a ligação como "chamando" (status novo 'calling') com quem ligou.
--  * A Meta devolve a resposta de conexão (SDP) pelo webhook; o worker grava em
--    sdp_answer e o navegador de quem ligou lê para conectar o áudio.
--  * Mensagens novas na conversa: pedido de permissão para ligar (e a resposta do
--    cliente) e o botão "Ligar no WhatsApp". Por isso o tipo da mensagem ganha dois valores.
--
-- Só AMPLIA as listas de valores permitidos (todo dado atual continua válido), acrescenta
-- uma coluna vazia e dá à API permissão de CRIAR ligação. Não altera nem apaga dados.

-- Ligação: novo status "chamando" e a resposta de conexão vinda da Meta
ALTER TABLE wa_calls DROP CONSTRAINT wa_calls_status_check;
ALTER TABLE wa_calls ADD CONSTRAINT wa_calls_status_check
  CHECK (status IN ('ringing','calling','answering','active','ended','missed','rejected','failed'));
ALTER TABLE wa_calls ADD COLUMN sdp_answer text CHECK (sdp_answer IS NULL OR length(sdp_answer) <= 20000);

-- Mensagem: pedido/resposta de permissão para ligar e botão de ligar
ALTER TABLE wa_messages DROP CONSTRAINT wa_messages_type_check;
ALTER TABLE wa_messages ADD CONSTRAINT wa_messages_type_check
  CHECK (type IN ('text','template','image','audio','video','document','sticker','location','contacts','other','call_permission','call_button'));

-- API: grava a ligação que o vendedor fez (as políticas de isolamento da 023 valem também
-- para a criação: só na própria empresa e, para vendedor, só em conversa dele).
-- Pode apagar a resposta de conexão quando a ligação termina.
GRANT INSERT ON wa_calls TO g360_app;
GRANT UPDATE (sdp_answer) ON wa_calls TO g360_app;
