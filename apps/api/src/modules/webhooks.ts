import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Deps } from '../deps.js';
import { verifySignature, FakeGateway, signPayload } from '../billing/gateway.js';
import { AppError, badRequest, notFound, unauthorized } from '../lib/errors.js';

/** Confere X-Hub-Signature-256 (HMAC-SHA256 do corpo bruto com o segredo do app Meta). */
export function verifyMetaSignature(secret: string, raw: Buffer, header: string | undefined): boolean {
  if (!header || !header.startsWith('sha256=')) return false;
  const got = Buffer.from(header.slice(7), 'hex');
  const want = createHmac('sha256', secret).update(raw).digest();
  return got.length === want.length && timingSafeEqual(got, want);
}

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
}
