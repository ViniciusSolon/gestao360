import type { FastifyInstance } from 'fastify';
import { randomBytes } from 'node:crypto';
import PDFDocument from 'pdfkit';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import type { Client } from '../db/db.js';
import { authOf, type TenantAuth } from '../auth/guards.js';
import { atLeast } from '../auth/roles.js';
import { badRequest, conflict, forbidden, notFound, unprocessable } from '../lib/errors.js';
import { normalizeBrPhone } from '../lib/phone.js';
import { throttle } from '../lib/throttle.js';
import { ProviderError } from '../messaging/providers.js';
import { loadChannelCreds, requireChannelKey } from './channels.js';
import { idempotentTx } from '../lib/idempotency.js';
import { audit, nextCounter } from '../lib/limits.js';
import { assertDiscountAllowed, priceItem, sumTotals, type PricedItem } from '../lib/pricing.js';
import { formatCnpj } from '../lib/cnpj.js';
import { guard, idParam, optionalText, params } from './common.js';
import { loadAttendanceSettings, senderFor } from '../lib/attendance.js';
import { loadVisibleLead } from './leads.js';
import { takeIfUnassigned } from './whatsapp.js';

const proposalBody = z.object({
  leadId: z.string().uuid(),
  items: z
    .array(
      z.object({
        productId: z.string().uuid(),
        quantity: z.number().positive().max(1_000_000),
        discountPercent: z.number().min(0).max(100).default(0),
      }),
    )
    .min(1)
    .max(200),
  freightCents: z.number().int().min(0).default(0),
  paymentTerms: optionalText(500),
  validUntil: z.string().date().optional().nullable(),
  notes: optionalText(5000),
  ownerId: z.string().uuid().optional(),
  temperature: z.enum(['hot', 'warm', 'cold']).nullable().optional(),
  expectedCloseDate: z.string().date().nullable().optional(),
});
/** Edição do que não mexe em valor: responsável, temperatura e previsão de fechamento. */
const proposalPatch = z.object({
  ownerId: z.string().uuid().optional(),
  temperature: z.enum(['hot', 'warm', 'cold']).nullable().optional(),
  expectedCloseDate: z.string().date().nullable().optional(),
});
const listQuery = z.object({
  leadId: z.string().uuid().optional(),
  status: z.enum(['draft', 'sent', 'accepted', 'rejected']).optional(),
  ownerId: z.string().uuid().optional(),
  temperature: z.enum(['hot', 'warm', 'cold']).optional(),
  q: z.string().trim().max(100).optional(),
  createdFrom: z.string().date().optional(),
  createdTo: z.string().date().optional(),
  closeFrom: z.string().date().optional(),
  closeTo: z.string().date().optional(),
});

/** Responsável da proposta: vendedor só pode ser ele mesmo; gerente+ escolhe um usuário ativo. */
async function resolveProposalOwner(c: Client, a: TenantAuth, requested: string | undefined) {
  if (!requested || requested === a.userId) return a.userId;
  if (!atLeast(a.role, 'manager')) throw forbidden('Vendedor só pode ser o responsável das próprias propostas');
  const u = (await c.query('SELECT 1 FROM users WHERE id = $1 AND active', [requested])).rowCount;
  if (!u) throw unprocessable('Responsável não encontrado ou inativo', 'invalid_owner');
  return requested;
}

/** Busca proposta visível ao usuário (vendedor: só as que ele é responsável, de leads dele). */
async function loadVisibleProposal(c: Client, a: TenantAuth, id: string, forUpdate = false) {
  const p = (await c.query(`SELECT * FROM proposals WHERE id = $1${forUpdate ? ' FOR UPDATE' : ''}`, [id])).rows[0];
  if (!p) throw notFound('Proposta não encontrada');
  if (!atLeast(a.role, 'manager') && p.owner_id !== a.userId) throw notFound('Proposta não encontrada');
  await loadVisibleLead(c, a, p.lead_id).catch(() => {
    throw notFound('Proposta não encontrada');
  });
  return p;
}

const brl = (cents: number | string) =>
  (Number(cents) / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

export function renderPdf(data: { tenantName: string; proposal: any; lead: any; items: any[] }): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 50 });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    const { proposal: p, lead, items, tenantName } = data;

    doc.fontSize(18).fillColor('#0f172a').text(tenantName, { continued: false });
    doc.fontSize(12).fillColor('#475569').text(`Proposta comercial nº ${p.number}`);
    doc.text(`Emitida em ${new Date(p.created_at).toLocaleDateString('pt-BR')}`);
    if (p.valid_until) doc.text(`Válida até ${new Date(p.valid_until).toLocaleDateString('pt-BR')}`);
    doc.moveDown();
    doc.fillColor('#0f172a').fontSize(12).text(`Cliente: ${lead.name}${lead.company ? ` — ${lead.company}` : ''}`);
    if (lead.cnpj) doc.fontSize(10).fillColor('#475569').text(`CNPJ: ${formatCnpj(lead.cnpj)}`).fillColor('#0f172a');
    doc.moveDown();

    const cols = [50, 250, 310, 390, 470];
    doc.fontSize(9).fillColor('#475569');
    ['Item', 'Qtd.', 'Unitário', 'Desc.', 'Total'].forEach((h, i) => doc.text(h, cols[i], doc.y, { continued: false, lineBreak: false }));
    doc.moveDown();
    doc.fillColor('#0f172a');
    for (const it of items) {
      const y = doc.y;
      doc.text(String(it.description), cols[0], y, { width: 190 });
      const yEnd = doc.y;
      doc.text(String(Number(it.quantity)), cols[1], y, { lineBreak: false });
      doc.text(brl(it.unit_price_cents), cols[2], y, { lineBreak: false });
      doc.text(`${it.discount_bp / 100}%`, cols[3], y, { lineBreak: false });
      doc.text(brl(it.total_cents), cols[4], y, { lineBreak: false });
      doc.y = Math.max(yEnd, y + 14);
    }
    doc.moveDown();
    doc.x = 50;
    const line = (label: string, v: number | string) => doc.fontSize(10).text(`${label}: ${brl(v)}`, 300, doc.y, { align: 'right', width: 245 });
    line('Subtotal', p.subtotal_cents);
    line('Descontos', p.discount_cents);
    line('Tributos (estimativa)', p.tax_cents);
    line('Frete', p.freight_cents);
    doc.fontSize(13).text(`Total: ${brl(p.total_cents)}`, 300, doc.y, { align: 'right', width: 245 });
    doc.x = 50;
    doc.moveDown();
    if (p.payment_terms) doc.fontSize(10).text(`Condições de pagamento: ${p.payment_terms}`, 50);
    if (p.notes) doc.fontSize(10).text(`Observações: ${p.notes}`, 50);
    doc.moveDown().fontSize(8).fillColor('#64748b').text('Tributos estimados com base no cadastro do produto. Não substitui documento fiscal.', 50);
    doc.end();
  });
}

export async function proposalRoutes(app: FastifyInstance, deps: Deps) {
  const { db } = deps;

  app.get('/proposals', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const f = listQuery.parse(req.query);
    return db.withAuth(a, async (c) => {
      // Vendedor: só propostas em que ele é o responsável (o banco garante o mesmo — migration 018)
      const scope = atLeast(a.role, 'manager') ? 'true' : 'p.owner_id = $11';
      const qText = f.q ? `%${f.q.toLowerCase().replace(/[\\%_]/g, (m) => `\\${m}`)}%` : null;
      const qCnpj = f.q ? f.q.toUpperCase().replace(/[^0-9A-Z]/g, '') : '';
      const params: unknown[] = [f.leadId ?? null, f.status ?? null, f.ownerId ?? null, f.temperature ?? null, qText, qCnpj.length >= 3 ? `%${qCnpj}%` : null,
        f.createdFrom ?? null, f.createdTo ?? null, f.closeFrom ?? null, f.closeTo ?? null];
      if (!atLeast(a.role, 'manager')) params.push(a.userId);
      const r = await c.query(
        `SELECT p.id, p.number, p.status, p.total_cents, p.created_at, p.sent_at, p.lead_id, l.name AS lead_name, l.company, l.cnpj,
                p.owner_id, u.name AS owner_name, p.temperature, p.expected_close_date
           FROM proposals p JOIN leads l ON l.id = p.lead_id LEFT JOIN users u ON u.id = p.owner_id
          WHERE ($1::uuid IS NULL OR p.lead_id = $1) AND ($2::text IS NULL OR p.status = $2)
            AND ($3::uuid IS NULL OR p.owner_id = $3) AND ($4::text IS NULL OR p.temperature = $4)
            AND ($5::text IS NULL OR lower(l.name) LIKE $5 OR lower(coalesce(l.company, '')) LIKE $5 OR ($6::text IS NOT NULL AND l.cnpj LIKE $6))
            -- Datas no fuso de Brasília (o dia que o usuário vê na tela)
            AND ($7::date IS NULL OR (p.created_at AT TIME ZONE 'America/Sao_Paulo')::date >= $7)
            AND ($8::date IS NULL OR (p.created_at AT TIME ZONE 'America/Sao_Paulo')::date <= $8)
            AND ($9::date IS NULL OR p.expected_close_date >= $9)
            AND ($10::date IS NULL OR p.expected_close_date <= $10)
            AND ${scope}
          ORDER BY p.number DESC LIMIT 500`,
        params,
      );
      return r.rows;
    });
  });

  /** Cria proposta. Preços e tributos vêm do banco; o cliente só informa produto, quantidade e desconto. */
  app.post('/proposals', { preHandler: guard(deps) }, async (req, reply) => {
    const a = authOf(req);
    const b = proposalBody.parse(req.body);
    const discounts = b.items.map((i) => Math.round(i.discountPercent * 100));
    discounts.forEach((d) => assertDiscountAllowed(a.role, d));

    const res = await idempotentTx(db, req, a, 'POST /proposals', async (c) => {
      await loadVisibleLead(c, a, b.leadId);
      const ids = [...new Set(b.items.map((i) => i.productId))];
      const prods = (
        await c.query(`SELECT id, name, price_cents, tax_rate_bp FROM products WHERE id = ANY($1::uuid[]) AND active`, [ids])
      ).rows;
      const byId = new Map(prods.map((p) => [p.id, p]));
      const priced: PricedItem[] = b.items.map((it, idx) => {
        const p = byId.get(it.productId);
        if (!p) throw unprocessable('Produto inexistente ou inativo', 'invalid_product');
        return priceItem(
          { id: p.id, name: p.name, priceCents: Number(p.price_cents), taxRateBp: p.tax_rate_bp },
          { productId: it.productId, quantity: it.quantity, discountBp: discounts[idx] },
        );
      });
      const t = sumTotals(priced, b.freightCents);
      const ownerId = await resolveProposalOwner(c, a, b.ownerId);
      const number = await nextCounter(c, a.tenantId, 'proposal');
      const p = (
        await c.query(
          `INSERT INTO proposals (tenant_id, number, lead_id, subtotal_cents, discount_cents, tax_cents, freight_cents, total_cents,
                                  payment_terms, valid_until, notes, created_by, owner_id, temperature, expected_close_date)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
          [a.tenantId, number, b.leadId, t.subtotalCents, t.discountCents, t.taxCents, t.freightCents, t.totalCents, b.paymentTerms, b.validUntil ?? null, b.notes, a.userId,
            ownerId, b.temperature ?? null, b.expectedCloseDate ?? null],
        )
      ).rows[0];
      for (const [i, it] of priced.entries()) {
        await c.query(
          `INSERT INTO proposal_items (tenant_id, proposal_id, product_id, description, quantity, unit_price_cents, discount_bp, tax_rate_bp, total_cents, position)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [a.tenantId, p.id, it.productId, it.description, it.quantity, it.unitPriceCents, it.discountBp, it.taxRateBp, it.totalCents, i],
        );
      }
      await c.query(`INSERT INTO lead_events (tenant_id, lead_id, user_id, type, data) VALUES ($1,$2,$3,'proposal_created',$4)`, [
        a.tenantId, b.leadId, a.userId, JSON.stringify({ proposalId: p.id, number, totalCents: t.totalCents }),
      ]);
      return { status: 201, body: { ...p, items: priced } };
    });
    return reply.status(res.status).send(res.body);
  });

  app.get('/proposals/:id', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    return db.withAuth(a, async (c) => {
      const p = await loadVisibleProposal(c, a, id);
      const items = (await c.query('SELECT * FROM proposal_items WHERE proposal_id = $1 ORDER BY position', [id])).rows;
      const owner = p.owner_id ? (await c.query('SELECT name FROM users WHERE id = $1', [p.owner_id])).rows[0]?.name ?? null : null;
      const { share_token: _t, ...rest } = p;
      return { ...rest, owner_name: owner, items };
    });
  });

  async function transition(req: any, from: string, to: string, extra: (c: Client, p: any, a: TenantAuth) => Promise<void> = async () => {}) {
    const a = authOf(req);
    const { id } = params(idParam, req);
    return db.withAuth(a, async (c) => {
      const p = await loadVisibleProposal(c, a, id, true);
      // Atômico: só transiciona se o status atual for o esperado
      const col = to === 'sent' ? 'sent_at' : 'decided_at';
      const r = await c.query(`UPDATE proposals SET status = $2, ${col} = now() WHERE id = $1 AND status = $3 RETURNING *`, [id, to, from]);
      if (!r.rowCount) throw conflict(`Proposta não está em "${from}" (atual: ${p.status})`, 'invalid_status');
      await extra(c, r.rows[0], a);
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: `proposal.${to}`, targetType: 'proposal', targetId: id, ip: req.ip });
      return r.rows[0];
    });
  }

  /** Responsável, temperatura e previsão de fechamento (não mexe em valores). */
  app.patch('/proposals/:id', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const b = proposalPatch.parse(req.body);
    return db.withAuth(a, async (c) => {
      const p = await loadVisibleProposal(c, a, id, true);
      const ownerId = b.ownerId === undefined ? undefined : await resolveProposalOwner(c, a, b.ownerId);
      if (ownerId !== undefined && ownerId !== p.owner_id && !atLeast(a.role, 'manager') && p.owner_id && p.owner_id !== a.userId) {
        throw forbidden('Só gerentes trocam o responsável de propostas de outra pessoa');
      }
      const r = await c.query(
        `UPDATE proposals SET owner_id = coalesce($2, owner_id),
                temperature = CASE WHEN $3::boolean THEN $4 ELSE temperature END,
                expected_close_date = CASE WHEN $5::boolean THEN $6::date ELSE expected_close_date END
          WHERE id = $1 RETURNING id, owner_id, temperature, expected_close_date`,
        [id, ownerId ?? null, b.temperature !== undefined, b.temperature ?? null, b.expectedCloseDate !== undefined, b.expectedCloseDate ?? null],
      );
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'proposal.updated', targetType: 'proposal', targetId: id, metadata: b, ip: req.ip });
      return r.rows[0];
    });
  });

  app.post('/proposals/:id/send', { preHandler: guard(deps) }, (req) => transition(req, 'draft', 'sent'));
  app.post('/proposals/:id/reject', { preHandler: guard(deps) }, (req) => transition(req, 'sent', 'rejected'));
  app.post('/proposals/:id/accept', { preHandler: guard(deps) }, (req) =>
    transition(req, 'sent', 'accepted', async (c, p, a) => {
      // Etapa "ganho" do MESMO funil em que o lead está
      const won = (
        await c.query(
          `SELECT w.id FROM leads l JOIN pipeline_stages cur ON cur.id = l.stage_id
             JOIN pipeline_stages w ON w.pipeline_id = cur.pipeline_id AND w.kind = 'won'
            WHERE l.id = $1 ORDER BY w.position LIMIT 1`,
          [p.lead_id],
        )
      ).rows[0];
      await c.query(
        `UPDATE leads SET status = 'won', stage_id = coalesce($2, stage_id), value_cents = $3, closed_at = now(), updated_at = now()
          WHERE id = $1`,
        [p.lead_id, won?.id ?? null, p.total_cents],
      );
      await c.query(`INSERT INTO lead_events (tenant_id, lead_id, user_id, type, data) VALUES ($1,$2,$3,'proposal_accepted',$4)`, [
        a.tenantId, p.lead_id, a.userId, JSON.stringify({ proposalId: p.id, number: p.number }),
      ]);
      // Carteira: a proposta aceita vira compra do cliente (cria o cliente na carteira de quem vendeu)
      await c.query('SELECT carteira_register_sale($1)', [p.id]);
    }),
  );

  app.get('/proposals/:id/pdf', { preHandler: guard(deps) }, async (req, reply) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const data = await db.withAuth(a, async (c) => {
      const proposal = await loadVisibleProposal(c, a, id);
      const lead = (await c.query('SELECT name, company, cnpj FROM leads WHERE id = $1', [proposal.lead_id])).rows[0];
      const items = (await c.query('SELECT * FROM proposal_items WHERE proposal_id = $1 ORDER BY position', [id])).rows;
      return { tenantName: a.tenantName, proposal, lead, items };
    });
    const pdf = await renderPdf(data);
    return reply
      .header('Content-Type', 'application/pdf')
      .header('Content-Disposition', `inline; filename="proposta-${data.proposal.number}.pdf"`)
      .send(pdf);
  });

  /**
   * Link da proposta para o cliente (sem login). Reaproveita o link atual se ainda valer
   * por mais de 7 dias; senão gera outro (30 dias). Rascunho passa a "enviada".
   * Tudo num UPDATE só (atômico, sem corrida entre dois cliques).
   */
  async function shareLink(c: Client, a: TenantAuth, id: string, ip: string, via: 'whatsapp' | 'email', markSent = true) {
    await loadVisibleProposal(c, a, id);
    const r = await c.query(
      `UPDATE proposals SET
          share_token      = CASE WHEN share_token IS NOT NULL AND share_expires_at > now() + interval '7 days' THEN share_token ELSE $2 END,
          share_expires_at = CASE WHEN share_token IS NOT NULL AND share_expires_at > now() + interval '7 days' THEN share_expires_at ELSE now() + interval '30 days' END,
          status  = CASE WHEN status = 'draft' AND $3 THEN 'sent' ELSE status END,
          sent_at = CASE WHEN status = 'draft' AND $3 THEN now() ELSE sent_at END
        WHERE id = $1 AND status IN ('draft', 'sent', 'accepted')
        RETURNING id, number, status, sent_at, total_cents, lead_id, share_token, share_expires_at`,
      [id, randomBytes(32).toString('base64url'), markSent],
    );
    if (!r.rowCount) throw conflict('Proposta recusada não pode ser enviada', 'invalid_status');
    await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'proposal.shared', targetType: 'proposal', targetId: id, metadata: { via }, ip });
    const p = r.rows[0];
    return { ...p, url: `${deps.config.APP_PUBLIC_URL}/api/public/propostas/${p.share_token}` };
  }

  const messageFor = (p: { number: number; total_cents: string | number }, lead: { name: string }, tenantName: string, url: string) =>
    `Olá, ${String(lead.name).split(/\s+/)[0]}! Segue a proposta comercial nº ${p.number} da ${tenantName}, no valor de ${brl(p.total_cents)}.\n\nVeja aqui: ${url}`;

  /** WhatsApp: devolve o link do wa.me com a mensagem pronta (abre no WhatsApp do vendedor). */
  app.post('/proposals/:id/share/whatsapp', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    return db.withAuth(a, async (c) => {
      const p = await shareLink(c, a, id, req.ip, 'whatsapp');
      const lead = (await c.query('SELECT name, phone FROM leads WHERE id = $1', [p.lead_id])).rows[0];
      const phone = normalizeBrPhone(lead.phone);
      const text = messageFor(p, lead, a.tenantName, p.url);
      const whatsappUrl = `https://wa.me/${phone ?? ''}?text=${encodeURIComponent(text)}`;
      return { status: p.status, url: p.url, expiresAt: p.share_expires_at, whatsappUrl, phoneFound: !!phone };
    });
  });

  /**
   * WhatsApp integrado (Atendimento): gera o link, garante a conversa com o lead e devolve o
   * texto pronto para o vendedor enviar pelo chat do sistema. Sem WhatsApp conectado, 422
   * (a tela usa o WhatsApp do vendedor, rota acima).
   */
  app.post('/proposals/:id/share/whatsapp-chat', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    return db.withAuth(a, async (c) => {
      if (!(await c.query(`SELECT 1 FROM tenant_channels WHERE channel = 'whatsapp'`)).rowCount) {
        throw unprocessable('Conecte o WhatsApp da empresa em Marketing › Canais', 'channel_not_configured');
      }
      await loadVisibleProposal(c, a, id);
      const lead = (await c.query('SELECT l.id, l.name, l.phone, l.owner_id FROM leads l JOIN proposals p ON p.lead_id = l.id WHERE p.id = $1', [id])).rows[0];
      const phone = normalizeBrPhone(lead?.phone);
      if (!lead || !phone) throw unprocessable('O lead não tem um celular válido para o WhatsApp', 'missing_phone');
      const p = await shareLink(c, a, id, req.ip, 'whatsapp');
      const assignee = a.role === 'seller' ? a.userId : (lead.owner_id ?? a.userId);
      await c.query(
        `INSERT INTO wa_conversations (tenant_id, phone, contact_name, lead_id, assigned_to) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (tenant_id, phone) DO NOTHING`,
        [a.tenantId, phone, String(lead.name).slice(0, 120), lead.id, assignee],
      );
      const conv = (await c.query(
        `SELECT id, assigned_to, (last_inbound_at > now() - interval '24 hours') AS window_open FROM wa_conversations WHERE tenant_id = $1 AND phone = $2`,
        [a.tenantId, phone],
      )).rows[0];
      if (!conv) throw conflict('A conversa de WhatsApp deste cliente está com outro vendedor', 'conversation_taken');
      await takeIfUnassigned(c, a, conv);
      return { status: p.status, url: p.url, conversationId: conv.id, windowOpen: !!conv.window_open, text: messageFor(p, lead, a.tenantName, p.url) };
    });
  });

  /**
   * E-mail: envia pela conta de e-mail da empresa (Resend, Marketing → Canais) com o PDF anexo.
   * Sem e-mail conectado, devolve 422 e a tela oferece abrir no e-mail do próprio vendedor.
   * Idempotency-Key obrigatória: clique duplo não manda dois e-mails (o Resend deduplica).
   */
  app.post('/proposals/:id/share/email', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const b = z.object({ to: z.string().trim().toLowerCase().email().max(200).optional(), message: optionalText(2000) }).parse(req.body ?? {});
    const idem = req.headers['idempotency-key'];
    if (typeof idem !== 'string' || idem.length < 8 || idem.length > 200) throw badRequest('Header Idempotency-Key obrigatório (8 a 200 caracteres)', 'idempotency_key_required');

    // 1) Confere tudo e gera o link (transação curta; nada de chamada externa aqui dentro)
    const prep = await db.withAuth(a, async (c) => {
      const visible = await loadVisibleProposal(c, a, id);
      const leadEmail = (await c.query('SELECT email FROM leads WHERE id = $1', [visible.lead_id])).rows[0]?.email as string | null;
      const to = b.to ?? leadEmail?.toLowerCase();
      const connected = (await c.query(`SELECT 1 FROM tenant_channels WHERE channel = 'email'`)).rowCount;
      if (!connected) throw unprocessable('Conecte o e-mail da empresa em Marketing → Canais para enviar pelo sistema', 'channel_not_configured');
      if (!to) throw unprocessable('O lead não tem e-mail; informe o destinatário', 'missing_email');
      // Só vira "enviada" depois que o provedor aceitar o e-mail (passo 3)
      const p = await shareLink(c, a, id, req.ip, 'email', false);
      const lead = (await c.query('SELECT name, company, cnpj FROM leads WHERE id = $1', [p.lead_id])).rows[0];
      const full = (await c.query('SELECT * FROM proposals WHERE id = $1', [id])).rows[0];
      const items = (await c.query('SELECT * FROM proposal_items WHERE proposal_id = $1 ORDER BY position', [id])).rows;
      return { p, lead, full, items, to: to as string };
    });
    const key = requireChannelKey(deps);
    const { ch, sender } = await db.withAuth(a, async (c) => {
      const ch = await loadChannelCreds(c, a.tenantId, 'email', key);
      if (!ch || ch.channel !== 'email') return { ch, sender: null };
      // Remetente: o e-mail do próprio vendedor (mesmo domínio da empresa) ou o da empresa
      const me = (await c.query('SELECT name, email FROM users WHERE id = $1', [a.userId])).rows[0] ?? null;
      return { ch, sender: senderFor(ch.creds, me, (await loadAttendanceSettings(c, a.tenantId)).emailPerSeller) };
    });
    if (!ch || ch.channel !== 'email' || !sender) throw unprocessable('Conecte o e-mail da empresa em Marketing → Canais', 'channel_not_configured');

    // 2) Envia (fora da transação)
    const pdf = await renderPdf({ tenantName: a.tenantName, proposal: prep.full, lead: prep.lead, items: prep.items });
    const text = (b.message ? `${b.message}\n\n` : '') + messageFor(prep.p, prep.lead, a.tenantName, prep.p.url);
    const html = text
      .split(/\n{2,}/)
      .map((para) => `<p>${escapeHtml(para).replace(/\n/g, '<br>').replace(escapeHtml(prep.p.url), `<a href="${escapeHtml(prep.p.url)}">${escapeHtml(prep.p.url)}</a>`)}</p>`)
      .join('');
    try {
      const r = await deps.messaging.sendEmail(
        { ...ch.creds, ...sender },
        {
          to: prep.to, subject: `Proposta comercial nº ${prep.p.number} — ${a.tenantName}`, html, text, headers: {},
          attachments: [{ filename: `proposta-${prep.p.number}.pdf`, contentBase64: pdf.toString('base64') }],
        },
        `proposal-${id}-${idem}`,
      );
      // 3) Aceito pelo provedor: rascunho passa a "enviada" (atômico)
      const st = await db.withAuth(a, async (c) =>
        (await c.query(
          `UPDATE proposals SET status = CASE WHEN status = 'draft' THEN 'sent' ELSE status END,
                  sent_at = CASE WHEN status = 'draft' THEN now() ELSE sent_at END
            WHERE id = $1 RETURNING status`, [id],
        )).rows[0]?.status,
      );
      return { ok: true, to: prep.to, status: st, url: prep.p.url, id: r.id };
    } catch (e) {
      if (e instanceof ProviderError) throw unprocessable(`O provedor de e-mail recusou: ${e.message}`, 'provider_error');
      throw e;
    }
  });

  /** Para o "abrir no meu e-mail" (sem conta conectada): só gera o link e o texto. */
  app.post('/proposals/:id/share/link', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    return db.withAuth(a, async (c) => {
      const p = await shareLink(c, a, id, req.ip, 'email');
      const lead = (await c.query('SELECT name, email FROM leads WHERE id = $1', [p.lead_id])).rows[0];
      return {
        status: p.status, url: p.url, expiresAt: p.share_expires_at, to: lead.email ?? '',
        subject: `Proposta comercial nº ${p.number} — ${a.tenantName}`, text: messageFor(p, lead, a.tenantName, p.url),
      };
    });
  });
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);

/** PDF da proposta pelo link enviado ao cliente (sem login). */
export async function publicProposalRoutes(app: FastifyInstance, deps: Deps) {
  app.get('/propostas/:token', async (req, reply) => {
    await throttle(deps.db.app, [{ key: `proposal-link:ip:${req.ip}`, max: 60, windowSeconds: 60 }]);
    const { token } = z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).safeParse(req.params).data ?? {};
    if (!token) throw notFound('Link inválido ou vencido');
    const data = (await deps.db.withAnon((c) => c.query('SELECT proposal_by_share_token($1) AS d', [token]))).rows[0]?.d;
    if (!data) throw notFound('Link inválido ou vencido');
    const pdf = await renderPdf(data);
    return reply
      .header('Content-Type', 'application/pdf')
      .header('Content-Disposition', `inline; filename="proposta-${data.proposal.number}.pdf"`)
      .header('Cache-Control', 'private, no-store')
      .header('X-Robots-Tag', 'noindex')
      .header('Referrer-Policy', 'no-referrer')
      .send(pdf);
  });
}
