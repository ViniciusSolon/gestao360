import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Deps } from '../deps.js';
import { verifySignature, FakeGateway, signPayload } from '../billing/gateway.js';
import { AppError, badRequest, notFound, unauthorized } from '../lib/errors.js';
import { enqueue } from '../jobs/queue.js';

/** Confere X-Hub-Signature-256 (HMAC-SHA256 do corpo bruto com o segredo do app Meta). */
export function verifyMetaSignature(secret: string, raw: Buffer, header: string | undefined): boolean {
  if (!header || !header.startsWith('sha256=')) return false;
  const got = Buffer.from(header.slice(7), 'hex');
  const want = createHmac('sha256', secret).update(raw).digest();
  return got.length === want.length && timingSafeEqual(got, want);
}

/**
 * Confere a assinatura do webhook da Resend (padrão Standard Webhooks):
 * base64(HMAC-SHA256(segredo, "<id>.<timestamp>.<corpo>")) num dos "v1,<assinatura>" do cabeçalho.
 * Recusa aviso com mais de 5 minutos de diferença (evita reenvio de aviso antigo capturado).
 */
export function verifyStandardWebhook(secret: string, raw: Buffer, h: { id?: string; timestamp?: string; signature?: string }, nowMs = Date.now()): boolean {
  if (!h.id || !h.timestamp || !h.signature || !/^\d{1,12}$/.test(h.timestamp) || h.id.length > 200) return false;
  if (Math.abs(nowMs / 1000 - Number(h.timestamp)) > 300) return false;
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const want = createHmac('sha256', key).update(`${h.id}.${h.timestamp}.`).update(raw).digest();
  return h.signature.split(' ').some((part) => {
    const [ver, sig] = part.split(',');
    if (ver !== 'v1' || !sig) return false;
    const got = Buffer.from(sig, 'base64');
    return got.length === want.length && timingSafeEqual(got, want);
  });
}

const emailOff = () => new AppError(503, 'email_webhook_off', 'Recebimento de e-mail não configurado no servidor');
const whatsappOff = () => new AppError(503, 'whatsapp_webhook_off', 'Webhook do WhatsApp não configurado no servidor');

/** Extrai o ID da assinatura de eventos relevantes; o resto é ignorado. */
export function subscriptionIdFrom(event: any): string | null {
  const obj = event?.data?.object ?? {};
  if (event?.type === 'checkout.session.completed') return typeof obj.subscription === 'string' ? obj.subscription : null;
  if (typeof event?.type === 'string' && event.type.startsWith('customer.subscription.')) return typeof obj.id === 'string' ? obj.id : null;
  if (event?.type === 'invoice.paid' || event?.type === 'invoice.payment_failed') return typeof obj.subscription === 'string' ? obj.subscription : null;
  return null;
}

export async function webhookRoutes(app: FastifyInstance, deps: Deps) {
  const { db, config, gateway } = deps;

  // Corpo BRUTO: a assinatura é calculada sobre os bytes exatos recebidos
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

  app.post('/billing', async (req, reply) => {
    const raw = req.body as Buffer;
    if (!Buffer.isBuffer(raw)) throw badRequest('Corpo inválido');
    // 1) Verifica assinatura ANTES de qualquer processamento
    const sig = req.headers['stripe-signature'] ?? req.headers['x-signature'];
    if (!verifySignature(config.BILLING_WEBHOOK_SECRET!, raw, Array.isArray(sig) ? sig[0] : sig)) {
      throw unauthorized('Assinatura inválida');
    }
    let event: any;
    try {
      event = JSON.parse(raw.toString('utf8'));
    } catch {
      throw badRequest('JSON inválido');
    }
    const subId = subscriptionIdFrom(event);
    const tooLong = (v: unknown) => typeof v === 'string' && (v.length === 0 || v.length > 255);
    if (typeof event?.id !== 'string' || typeof event?.type !== 'string' || tooLong(event.id) || tooLong(event.type) || tooLong(subId)) {
      throw badRequest('Evento inválido');
    }

    // 2) Grava o ID primeiro; se já existe, responde 200 e não faz mais nada.
    // 3) Se novo, enfileira a sincronização (o job busca o estado atual no gateway).
    // Tudo numa função SECURITY DEFINER (migration 005), na mesma transação, com o
    // papel g360_app: o processo público não precisa da credencial BYPASSRLS.
    const isNew = await db.withAnon(async (c) => {
      const r = await c.query<{ is_new: boolean }>('SELECT record_billing_webhook($1, $2, $3, $4) AS is_new', [
        gateway.provider,
        event.id,
        event.type,
        subId,
      ]);
      return r.rows[0].is_new;
    });
    return reply.status(200).send({ received: true, duplicate: !isNew });
  });

  // WhatsApp (API oficial da Meta). GET = a Meta confere a URL ao cadastrar o webhook.
  app.get('/whatsapp', async (req, reply) => {
    const token = config.WHATSAPP_VERIFY_TOKEN;
    if (!token || !config.WHATSAPP_APP_SECRET) throw whatsappOff();
    const q = req.query as Record<string, string | undefined>;
    const given = Buffer.from(String(q['hub.verify_token'] ?? ''));
    const ok = q['hub.mode'] === 'subscribe' && given.length === Buffer.byteLength(token) && timingSafeEqual(given, Buffer.from(token));
    if (!ok || !/^[\w-]{1,200}$/.test(String(q['hub.challenge'] ?? ''))) throw unauthorized('Token inválido');
    return reply.type('text/plain').send(q['hub.challenge']);
  });

  // POST = mensagem recebida ou status de envio. Assinatura conferida ANTES de ler o corpo;
  // depois só enfileira (migration 022) — quem processa é o worker.
  app.post('/whatsapp', async (req, reply) => {
    const secret = config.WHATSAPP_APP_SECRET;
    if (!secret || !config.WHATSAPP_VERIFY_TOKEN) throw whatsappOff();
    const raw = req.body as Buffer;
    if (!Buffer.isBuffer(raw)) throw badRequest('Corpo inválido');
    const sig = req.headers['x-hub-signature-256'];
    if (!verifyMetaSignature(secret, raw, Array.isArray(sig) ? sig[0] : sig)) throw unauthorized('Assinatura inválida');
    let payload: any;
    try {
      payload = JSON.parse(raw.toString('utf8'));
    } catch {
      throw badRequest('JSON inválido');
    }
    if (payload?.object !== 'whatsapp_business_account' || !Array.isArray(payload.entry)) return reply.status(200).send({ received: true, ignored: true });
    if (raw.length > 512 * 1024) throw badRequest('Corpo grande demais');
    const isNew = await db.withAnon(async (c) => (await c.query<{ n: boolean }>('SELECT record_whatsapp_webhook($1) AS n', [payload])).rows[0].n);
    return reply.status(200).send({ received: true, duplicate: !isNew });
  });

  // EvolutionAPI (WhatsApp não oficial por QR Code). Só a rede interna chama (o nginx bloqueia
  // este caminho para fora). O token de cada número vem no cabeçalho; o banco só enfileira
  // avisos de um token conhecido. A chave da instância que vem no corpo NÃO é guardada.
  app.post('/evolution', async (req, reply) => {
    if (!config.EVOLUTION_API_KEY) throw notFound('Não encontrado');
    const tok = req.headers['x-lever-token'];
    const token = String(Array.isArray(tok) ? tok[0] : tok ?? '');
    if (!/^[a-f0-9]{64}$/.test(token)) throw unauthorized('Token inválido');
    const raw = req.body as Buffer;
    if (!Buffer.isBuffer(raw)) throw badRequest('Corpo inválido');
    if (raw.length > 256 * 1024) throw badRequest('Corpo grande demais');
    let payload: any;
    try {
      payload = JSON.parse(raw.toString('utf8'));
    } catch {
      throw badRequest('JSON inválido');
    }
    const event = String(payload?.event ?? '');
    if (!['connection.update', 'messages.upsert', 'messages.update'].includes(event)) return reply.status(200).send({ received: true, ignored: true });
    const clean = { event, data: payload?.data ?? null, date_time: typeof payload?.date_time === 'string' ? payload.date_time.slice(0, 40) : null };
    const hash = createHash('sha256').update(token).digest('hex');
    const r = await db.withAnon(async (c) => (await c.query<{ n: boolean | null }>('SELECT record_evolution_webhook($1, $2) AS n', [hash, clean])).rows[0].n);
    if (r === null) throw unauthorized('Token inválido');
    return reply.status(200).send({ received: true, duplicate: !r });
  });

  // Webhook HTTP de entrada das automações (migration 045). URL própria por automação, chave no
  // cabeçalho X-Api-Key (guardada só como hash). O banco confere a chave, conta o limite por
  // minuto e só enfileira; quem cria/acha o lead e roda o fluxo é o worker.
  // Idempotency-Key (opcional): a mesma chave de requisição não dispara o fluxo duas vezes.
  app.post('/automacoes/:id', async (req, reply) => {
    const id = String((req.params as any).id ?? '');
    if (!/^[0-9a-f-]{36}$/.test(id)) throw notFound('Não encontrado');
    const k = req.headers['x-api-key'];
    const key = String(Array.isArray(k) ? k[0] : k ?? '');
    if (!/^lvh_[A-Za-z0-9_-]{20,80}$/.test(key)) throw unauthorized('Chave inválida');
    const raw = req.body as Buffer;
    if (!Buffer.isBuffer(raw) || !raw.length) throw badRequest('Envie um JSON no corpo');
    if (raw.length > 32 * 1024) throw new AppError(413, 'payload_too_large', 'Corpo grande demais (máximo 32 KB)');
    let body: unknown;
    try { body = JSON.parse(raw.toString('utf8')); } catch { throw badRequest('JSON inválido'); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('O corpo precisa ser um objeto JSON');
    const ik = req.headers['idempotency-key'];
    const reqKey = String(Array.isArray(ik) ? ik[0] : ik ?? '') || randomUUID();
    if (!/^[A-Za-z0-9_.:-]{8,100}$/.test(reqKey)) throw badRequest('Idempotency-Key inválida (8 a 100 letras, números, _ . : -)');
    const hash = createHash('sha256').update(key).digest('hex');
    const r = await db.withAnon(async (c) => (await c.query<{ r: string | null }>('SELECT automation_webhook_receive($1, $2, $3, $4) AS r', [id, hash, body, reqKey])).rows[0].r);
    if (r === null) throw unauthorized('Chave inválida');
    if (r === 'disabled') throw new AppError(409, 'automation_disabled', 'A automação está desligada');
    if (r === 'rate_limited') { reply.header('retry-after', '60'); throw new AppError(429, 'rate_limited', 'Limite de chamadas por minuto atingido'); }
    return reply.status(202).send({ received: true, duplicate: r === 'duplicate' });
  });

  // Resend: e-mail recebido no domínio de recebimento. Confere a assinatura e só enfileira
  // (migration 025) — quem processa é o worker. Outros tipos de aviso são ignorados.
  app.post('/email', async (req, reply) => {
    const secret = config.EMAIL_WEBHOOK_SECRET;
    if (!secret || !config.EMAIL_INBOUND_DOMAIN || !config.EMAIL_INBOUND_API_KEY) throw emailOff();
    const raw = req.body as Buffer;
    if (!Buffer.isBuffer(raw)) throw badRequest('Corpo inválido');
    const one = (k: string) => { const v = req.headers[k]; return Array.isArray(v) ? v[0] : v; };
    const ok = verifyStandardWebhook(secret, raw, {
      id: one('webhook-id') ?? one('svix-id'),
      timestamp: one('webhook-timestamp') ?? one('svix-timestamp'),
      signature: one('webhook-signature') ?? one('svix-signature'),
    });
    if (!ok) throw unauthorized('Assinatura inválida');
    if (raw.length > 256 * 1024) throw badRequest('Corpo grande demais');
    let payload: any;
    try {
      payload = JSON.parse(raw.toString('utf8'));
    } catch {
      throw badRequest('JSON inválido');
    }
    const emailId = payload?.data?.email_id;
    if (payload?.type !== 'email.received' || typeof emailId !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(emailId)) {
      return reply.status(200).send({ received: true, ignored: true });
    }
    const isNew = await db.withAnon(async (c) => (await c.query<{ n: boolean }>('SELECT record_email_webhook($1, $2) AS n', [emailId, payload])).rows[0].n);
    return reply.status(200).send({ received: true, duplicate: !isNew });
  });

  // Simulador de pagamento: exige flag explícita. config.ts garante que a flag só
  // é aceita com NODE_ENV=development + BILLING_PROVIDER=fake; aqui conferimos de novo.
  if (config.ENABLE_FAKE_CHECKOUT && config.NODE_ENV === 'development' && gateway instanceof FakeGateway) {
    app.post('/dev/fake-checkout/:sessionId/complete', async (req, reply) => {
      const { sessionId } = req.params as { sessionId: string };
      let event;
      try {
        event = gateway.completeCheckout(sessionId);
      } catch {
        throw notFound('Sessão inexistente');
      }
      const body = JSON.stringify(event);
      const res = await app.inject({
        method: 'POST',
        url: '/api/webhooks/billing',
        headers: { 'content-type': 'application/json', 'stripe-signature': signPayload(config.BILLING_WEBHOOK_SECRET!, body) },
        payload: body,
      });
      return reply.status(res.statusCode).send({ forwarded: true });
    });
  }

  // Focus NFe: aviso de nota autorizada/rejeitada (conta do Lever). O segredo vai no cabeçalho
  // Authorization, um por empresa (o banco guarda só o hash). O conteúdo do aviso não é usado
  // como verdade: só enfileira uma consulta da nota na Focus com o token da empresa.
  app.post('/focus', async (req, reply) => {
    const raw = req.body as Buffer;
    if (!Buffer.isBuffer(raw) || raw.length > 64 * 1024) throw badRequest('Corpo inválido');
    const h = req.headers.authorization;
    const secret = String(Array.isArray(h) ? h[0] : h ?? '').replace(/^(Bearer|Basic)\s+/i, '').trim();
    if (!/^[0-9a-f]{64}$/.test(secret)) throw unauthorized('Aviso sem autorização');
    let payload: any;
    try {
      payload = JSON.parse(raw.toString('utf8'));
    } catch {
      throw badRequest('JSON inválido');
    }
    const ref = typeof payload?.ref === 'string' ? payload.ref : '';
    if (!/^lv-[0-9a-f]{32}-[0-9]{1,6}$/.test(ref)) return reply.status(200).send({ received: true, ignored: true });
    const hit = await db.withAnon(async (c) => (await c.query('SELECT tenant_id, order_id, user_id FROM fiscal_hook_order($1, $2)', [ref, createHash('sha256').update(secret).digest('hex')])).rows[0]);
    if (!hit) throw unauthorized('Aviso sem autorização');
    if (!hit.user_id) return reply.status(200).send({ received: true, ignored: true });
    await db.withTenant(hit.tenant_id, (c) => enqueue(c, {
      type: 'fiscal.nfe_hook', tenantId: hit.tenant_id, payload: { tenantId: hit.tenant_id, orderId: hit.order_id, userId: hit.user_id },
      dedupeKey: `focus:${ref}:${String(payload?.status ?? '').slice(0, 40)}`,
    }));
    return reply.status(200).send({ received: true });
  });
}
