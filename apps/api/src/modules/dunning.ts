/**
 * Régua de cobrança (migration 073) — Lever Gestão › Financeiro › Régua.
 *
 * Lembretes das parcelas a receber em aberto: antes do vencimento (mais cedo quanto maior o risco
 * de atraso do cliente), no dia e alguns dias depois, por WhatsApp e/ou e-mail. Gerente para cima
 * liga, ajusta os prazos e edita os textos; o histórico guarda o que saiu e o que foi pulado.
 *
 * Envio (runDunning, no worker): reaproveita o caminho das automações e do LeverAI. A mensagem
 * entra na conversa do contato no Atendimento como "enviando" e vai para a fila (jobs
 * leverai.whatsapp / leverai.email), que confere de novo a conta e o descadastro antes do
 * provedor. Cada (parcela, etapa, canal) sai no máximo uma vez: chave única no banco.
 *
 * Cada empresa roda numa transação própria com o tenant fixado (RLS): uma empresa nunca lê nem
 * escreve parcela, contato ou conversa de outra.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import type { Client } from '../db/db.js';
import { authOf, type TenantAuth } from '../auth/guards.js';
import { atLeast } from '../auth/roles.js';
import { unprocessable } from '../lib/errors.js';
import { audit } from '../lib/limits.js';
import { addDays, diffDays, todaySP } from '../lib/carteira.js';
import { normalizeBrPhone } from '../lib/phone.js';
import { signOptOut } from '../lib/secretbox.js';
import { RISK_LABEL, type RiskLevel } from '../lib/payment-risk.js';
import { enqueue } from '../jobs/queue.js';
import { newToken } from '../messaging/email-inbox.js';
import { ensureOutboundConversation } from './wa-numbers.js';
import { risksFor } from './payment-risk.js';
import { guard } from './common.js';

export const STEPS = ['before', 'due', 'after'] as const;
export const CHANNELS = ['whatsapp', 'email'] as const;
export type Step = (typeof STEPS)[number];
export type Channel = (typeof CHANNELS)[number];

/** Lembrete "depois" ainda sai até esta quantidade de dias além do prazo (worker parado, etc.). */
export const AFTER_GRACE_DAYS = 7;
/** Máximo de lembretes por empresa a cada rodada do worker. */
export const MAX_PER_RUN = 300;
const ACTIVE_TENANT = ['active', 'past_due', 'trialing'];

export interface DunningSettings {
  enabled: boolean;
  channel: 'whatsapp' | 'email' | 'both';
  days_before_low: number;
  days_before_medium: number;
  days_before_high: number;
  on_due: boolean;
  days_after: number | null;
  send_hour: number;
  wa_template: string | null;
  wa_language: string | null;
}
export const DEFAULT_SETTINGS: DunningSettings = {
  enabled: false, channel: 'both', days_before_low: 1, days_before_medium: 3, days_before_high: 7,
  on_due: true, days_after: 3, send_hour: 9, wa_template: null, wa_language: null,
};

export const VARIABLES = ['primeiro_nome', 'cliente', 'valor', 'vencimento', 'parcela', 'descricao', 'dias', 'empresa'] as const;
type Vars = Record<(typeof VARIABLES)[number], string>;

export const DEFAULT_MESSAGES: Record<Step, Record<Channel, { subject: string | null; body: string }>> = {
  before: {
    whatsapp: { subject: null, body: 'Olá, {{primeiro_nome}}! Aqui é da {{empresa}}. Passando para lembrar que a parcela {{parcela}} ({{descricao}}), de {{valor}}, vence em {{vencimento}}. Se já pagou, pode desconsiderar. Obrigado!' },
    email: {
      subject: 'Lembrete: parcela de {{valor}} vence em {{vencimento}}',
      body: 'Olá, {{primeiro_nome}}!\n\nPassando para lembrar que a parcela {{parcela}} ({{descricao}}), no valor de {{valor}}, vence em {{vencimento}}.\n\nSe já pagou, pode desconsiderar este aviso.\n\nObrigado,\n{{empresa}}',
    },
  },
  due: {
    whatsapp: { subject: null, body: 'Olá, {{primeiro_nome}}! A parcela {{parcela}} ({{descricao}}), de {{valor}}, vence hoje ({{vencimento}}). Se já pagou, pode desconsiderar. Obrigado! {{empresa}}' },
    email: {
      subject: 'Sua parcela de {{valor}} vence hoje',
      body: 'Olá, {{primeiro_nome}}!\n\nA parcela {{parcela}} ({{descricao}}), no valor de {{valor}}, vence hoje, {{vencimento}}.\n\nSe já pagou, pode desconsiderar este aviso.\n\nObrigado,\n{{empresa}}',
    },
  },
  after: {
    whatsapp: { subject: null, body: 'Olá, {{primeiro_nome}}. Ainda não identificamos o pagamento da parcela {{parcela}} ({{descricao}}), de {{valor}}, vencida em {{vencimento}}. Se já pagou, desconsidere; se precisar de algo, é só responder. {{empresa}}' },
    email: {
      subject: 'Parcela de {{valor}} em aberto desde {{vencimento}}',
      body: 'Olá, {{primeiro_nome}}.\n\nAinda não identificamos o pagamento da parcela {{parcela}} ({{descricao}}), no valor de {{valor}}, vencida em {{vencimento}} ({{dias}} dias).\n\nSe já pagou, desconsidere. Se precisar de uma nova forma de pagamento, é só responder este e-mail.\n\n{{empresa}}',
    },
  },
};

export function fillVars(template: string, v: Vars): string {
  return template.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (m, k: string) => (k in v ? v[k as keyof Vars] : m));
}

// espaço comum (o Intl usa o não separável, que alguns clientes de e-mail e WhatsApp mostram estranho)
const brl = (cents: number) => (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }).replace(/\s/g, ' ');
const dayBR = (iso: string) => iso.split('-').reverse().join('/');

/** Antecedência (dias antes do vencimento) para o risco; sem histórico vale a do risco médio. */
export function daysBefore(s: DunningSettings, level: RiskLevel | null): number {
  return level === 'high' ? s.days_before_high : level === 'low' ? s.days_before_low : s.days_before_medium;
}

/** Qual lembrete a parcela pede hoje (ou nenhum). */
export function stepFor(s: DunningSettings, level: RiskLevel | null, due: string, today: string): Step | null {
  const until = diffDays(due, today);
  const before = daysBefore(s, level);
  if (until > 0) return before > 0 && until <= before ? 'before' : null;
  if (until === 0) return s.on_due ? 'due' : null;
  const late = -until;
  return s.days_after && late >= s.days_after && late <= s.days_after + AFTER_GRACE_DAYS ? 'after' : null;
}

export const channelsOf = (s: Pick<DunningSettings, 'channel'>): Channel[] => (s.channel === 'both' ? ['whatsapp', 'email'] : [s.channel]);

const SETTINGS_COLS = 'enabled, channel, days_before_low, days_before_medium, days_before_high, on_due, days_after, send_hour, wa_template, wa_language';

async function loadSettings(c: Client): Promise<DunningSettings & { updated_at: string | null }> {
  const r = (await c.query(`SELECT ${SETTINGS_COLS}, updated_at FROM dunning_settings`)).rows[0];
  return r ?? { ...DEFAULT_SETTINGS, updated_at: null };
}

async function loadMessages(c: Client) {
  const rows = (await c.query('SELECT step, channel, subject, body, updated_at FROM dunning_messages')).rows;
  return STEPS.flatMap((step) => CHANNELS.map((channel) => {
    const r = rows.find((x) => x.step === step && x.channel === channel);
    const d = DEFAULT_MESSAGES[step][channel];
    return { step, channel, subject: r ? r.subject : d.subject, body: r ? r.body : d.body, custom: !!r, updated_at: r?.updated_at ?? null };
  }));
}

// ------------------------------------------------------------------------------ envio (worker)

interface Candidate {
  id: string; customer_id: string; customer_name: string; owner_id: string | null; email: string | null; phone: string | null;
  due_date: string; number: number; installments: number; amount_cents: number; paid_cents: number; description: string;
}

type Outcome = { status: 'queued'; waId?: string; emailId?: string; address: string; subject: string | null; body: string }
  | { status: 'skipped'; note: string; address: string | null; subject?: string | null; body?: string | null };

const emailOk = (e: string | null) => {
  const x = e?.trim().toLowerCase() ?? '';
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(x) && x.length <= 254 ? x : null;
};

async function optedOut(c: Client, channel: Channel, address: string) {
  return !!(await c.query('SELECT 1 FROM contact_opt_outs WHERE channel = $1 AND address = $2', [channel, address])).rowCount;
}

async function sendWhatsApp(c: Client, actor: TenantAuth, s: DunningSettings, r: Candidate, text: string, v: Vars): Promise<Outcome> {
  const phone = normalizeBrPhone(r.phone);
  if (!phone) return { status: 'skipped', address: null, note: 'Cliente sem celular válido no cadastro' };
  if (await optedOut(c, 'whatsapp', phone)) return { status: 'skipped', address: phone, note: 'O contato pediu para não receber mensagens (descadastro)' };
  let conv;
  try {
    conv = await ensureOutboundConversation(c, actor, { phone, name: r.customer_name, leadId: null, assignee: r.owner_id });
  } catch (e) {
    return { status: 'skipped', address: phone, note: (e as Error).message.slice(0, 300) };
  }
  if (!conv) return { status: 'skipped', address: phone, note: 'A conversa de WhatsApp deste contato não está disponível' };
  const template = s.wa_template;
  if (!template && !conv.window_open) {
    return { status: 'skipped', address: phone, note: 'Fora da janela de 24 h do WhatsApp: configure um modelo aprovado na Régua para mandar mesmo assim', body: text };
  }
  const params = template ? [v.cliente, v.valor, v.vencimento].map((x) => x.slice(0, 1024)) : [];
  const body = (template ? params.join(' · ') : text).slice(0, 4096);
  const msg = (await c.query(
    `INSERT INTO wa_messages (tenant_id, conversation_id, direction, type, body, template, status, sent_by)
     VALUES ($1, $2, 'out', $3, $4, $5, 'sending', NULL) RETURNING id, created_at`,
    [actor.tenantId, conv.id, template ? 'template' : 'text', body, template],
  )).rows[0];
  await c.query('UPDATE wa_conversations SET last_outbound_at = $2, last_message_at = $2, last_message_preview = $3 WHERE id = $1',
    [conv.id, msg.created_at, (template ? `Modelo: ${template}` : body).slice(0, 200)]);
  await enqueue(c, { type: 'leverai.whatsapp', tenantId: actor.tenantId, payload: { messageId: String(msg.id), params, language: s.wa_language ?? undefined }, dedupeKey: `dunning-wa:${msg.id}` });
  return { status: 'queued', waId: String(msg.id), address: phone, subject: null, body: template ? `Modelo ${template}: ${body}` : body };
}

async function sendEmail(deps: Deps, c: Client, actor: TenantAuth, r: Candidate, subject: string, text: string): Promise<Outcome> {
  const email = emailOk(r.email);
  if (!email) return { status: 'skipped', address: null, note: 'Cliente sem e-mail válido no cadastro' };
  if (await optedOut(c, 'email', email)) return { status: 'skipped', address: email, note: 'O contato pediu para não receber e-mails (descadastro)' };
  const ch = (await c.query(`SELECT settings FROM tenant_channels WHERE channel = 'email'`)).rows[0];
  if (!ch?.settings?.fromEmail) return { status: 'skipped', address: email, note: 'E-mail da empresa não está conectado (Marketing › Canais)' };
  // Link de descadastro (o mesmo das campanhas): quem clicar não recebe mais e-mails da empresa
  const key = deps.config.CHANNEL_SECRETS_KEY;
  const footer = key
    ? `\n\n—\nNão quer mais receber estes avisos por e-mail? ${deps.config.APP_PUBLIC_URL}/descadastro?token=${encodeURIComponent(signOptOut({ t: actor.tenantId, c: 'email', a: email }, key))}`
    : '';
  const body = `${text}${footer}`.slice(0, 100_000);
  await c.query(
    `INSERT INTO email_conversations (tenant_id, email, contact_name, reply_token, lead_id, assigned_to)
     VALUES ($1, $2, $3, $4, NULL, $5) ON CONFLICT (tenant_id, email) DO NOTHING`,
    [actor.tenantId, email, r.customer_name.slice(0, 120), newToken(), r.owner_id]);
  const conv = (await c.query('SELECT id FROM email_conversations WHERE tenant_id = $1 AND email = $2', [actor.tenantId, email])).rows[0];
  if (!conv) return { status: 'skipped', address: email, note: 'A conversa de e-mail deste contato não está disponível' };
  const msg = (await c.query(
    `INSERT INTO email_messages (tenant_id, conversation_id, direction, from_email, from_name, to_emails, subject, body_text, status, sent_by)
     VALUES ($1, $2, 'out', $3, $4, $5, $6, $7, 'sending', NULL) RETURNING id, created_at`,
    [actor.tenantId, conv.id, ch.settings.fromEmail, String(ch.settings.fromName || actor.tenantName).slice(0, 120), [email], subject, body],
  )).rows[0];
  await c.query('UPDATE email_conversations SET last_outbound_at = $2, last_message_at = $2, last_message_preview = $3, last_subject = $4 WHERE id = $1',
    [conv.id, msg.created_at, text.split('\n').find((x) => x.trim())?.trim().slice(0, 200) ?? subject, subject]);
  await enqueue(c, { type: 'leverai.email', tenantId: actor.tenantId, payload: { messageId: String(msg.id) }, dedupeKey: `dunning-email:${msg.id}` });
  return { status: 'queued', emailId: String(msg.id), address: email, subject, body: text };
}

/** Lembretes de uma empresa (transação com o tenant fixado). */
async function runTenant(deps: Deps, tenant: { id: string; name: string; status: string; trial_ends_at: Date }, today: string) {
  const actor: TenantAuth = {
    userId: null as unknown as string, tenantId: tenant.id, name: 'Régua de cobrança', email: '', role: 'manager',
    tenantName: tenant.name, tenantStatus: tenant.status, trialEndsAt: tenant.trial_ends_at,
  };
  // papel de gerente sem usuário: é a régua (sistema) agindo, como o worker das automações
  return deps.db.withTenant(tenant.id, async (c) => {
    const s = await loadSettings(c);
    if (!s.enabled) return { queued: 0, skipped: 0 };
    const maxBefore = Math.max(s.days_before_low, s.days_before_medium, s.days_before_high);
    const oldest = s.days_after ? addDays(today, -(s.days_after + AFTER_GRACE_DAYS)) : today;
    const rows = (await c.query(
      `SELECT r.id, r.customer_id, cu.name AS customer_name, cu.owner_id, cu.email, coalesce(cu.mobile, cu.phone) AS phone,
              r.due_date::text AS due_date, r.number, r.installments, r.amount_cents, r.paid_cents,
              coalesce(r.description, 'Pedido nº ' || pr.number) AS description
         FROM receivables r
         JOIN customers cu ON cu.id = r.customer_id
         LEFT JOIN orders o ON o.id = r.order_id
         LEFT JOIN proposals pr ON pr.id = o.proposal_id
        WHERE r.status = 'open' AND r.due_date BETWEEN $1::date AND $2::date
        ORDER BY r.due_date, r.id`,
      [oldest, addDays(today, maxBefore)],
    )).rows.map((x) => ({ ...x, amount_cents: Number(x.amount_cents), paid_cents: Number(x.paid_cents) })) as Candidate[];
    if (!rows.length) return { queued: 0, skipped: 0 };
    const risks = await risksFor(c, rows.map((r) => r.customer_id), today);
    const messages = await loadMessages(c);
    const sent = new Set((await c.query(
      'SELECT receivable_id, step, channel FROM dunning_sends WHERE receivable_id = ANY($1::uuid[])', [rows.map((r) => r.id)],
    )).rows.map((x) => `${x.receivable_id}:${x.step}:${x.channel}`));
    let queued = 0;
    let skipped = 0;
    for (const r of rows) {
      const risk = risks.get(r.customer_id)!;
      const step = stepFor(s, risk.level, r.due_date, today);
      if (!step) continue;
      for (const channel of channelsOf(s)) {
        if (sent.has(`${r.id}:${step}:${channel}`)) continue;
        if (queued + skipped >= MAX_PER_RUN) return { queued, skipped };
        const v: Vars = {
          primeiro_nome: r.customer_name.trim().split(/\s+/)[0] ?? '', cliente: r.customer_name, empresa: tenant.name,
          valor: brl(r.amount_cents - r.paid_cents), vencimento: dayBR(r.due_date), parcela: `${r.number}/${r.installments}`,
          descricao: r.description, dias: String(Math.abs(diffDays(r.due_date, today))),
        };
        const m = messages.find((x) => x.step === step && x.channel === channel)!;
        const text = fillVars(m.body, v);
        const subject = m.subject ? fillVars(m.subject, v).replace(/[\r\n]+/g, ' ').slice(0, 200) : null;
        // savepoint: se outra rodada gravou antes (chave única), a mensagem preparada aqui é desfeita
        await c.query('SAVEPOINT dunning_send');
        let out: Outcome;
        try {
          out = channel === 'whatsapp' ? await sendWhatsApp(c, actor, s, r, text, v) : await sendEmail(deps, c, actor, r, subject!, text);
        } catch (e) {
          // falha inesperada (ex.: erro do banco): desfaz o que foi preparado e registra, sem travar as outras parcelas
          await c.query('ROLLBACK TO SAVEPOINT dunning_send');
          out = { status: 'skipped', address: null, note: `Falha ao preparar a mensagem: ${(e as Error).message}`.slice(0, 300) };
        }
        const ins = await c.query(
          `INSERT INTO dunning_sends (tenant_id, receivable_id, customer_id, step, channel, due_date, risk_level, risk_reason,
                                      address, subject, body, status, note, wa_message_id, email_message_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
           ON CONFLICT (tenant_id, receivable_id, step, channel) DO NOTHING RETURNING id`,
          [tenant.id, r.id, r.customer_id, step, channel, r.due_date, risk.level, risk.reason.slice(0, 500), out.address,
            out.subject ?? null, out.body ? out.body.slice(0, 4096) : null, out.status, out.status === 'skipped' ? out.note : null,
            out.status === 'queued' ? out.waId ?? null : null, out.status === 'queued' ? out.emailId ?? null : null],
        );
        if (!ins.rowCount) { await c.query('ROLLBACK TO SAVEPOINT dunning_send'); continue; }
        await c.query('RELEASE SAVEPOINT dunning_send');
        if (out.status === 'queued') queued++; else skipped++;
      }
    }
    return { queued, skipped };
  }, undefined, 'manager');
}

/**
 * Rodada da régua (worker). Só empresas com a régua ligada, conta ativa e já na hora de envio
 * (Brasília). Idempotente: pode rodar várias vezes no dia e com N workers.
 */
export async function runDunning(deps: Deps, now = new Date()) {
  const today = todaySP(now);
  const hour = new Date(now.getTime() - 3 * 3600_000).getUTCHours();
  const tenants = (await deps.db.platform.query(
    `SELECT t.id, t.name, t.status, t.trial_ends_at FROM dunning_settings s JOIN tenants t ON t.id = s.tenant_id
      WHERE s.enabled AND t.status = ANY($1::text[]) AND s.send_hour <= $2`,
    [ACTIVE_TENANT, hour],
  )).rows;
  const total = { tenants: tenants.length, queued: 0, skipped: 0 };
  for (const t of tenants) {
    try {
      const r = await runTenant(deps, t, today);
      total.queued += r.queued;
      total.skipped += r.skipped;
    } catch (e) {
      console.error('[worker] régua de cobrança', t.id, (e as Error).message);
    }
  }
  return total;
}

// ------------------------------------------------------------------------------ rotas

const settingsBody = z.object({
  enabled: z.boolean(),
  channel: z.enum(['whatsapp', 'email', 'both']),
  days_before_low: z.number().int().min(0).max(30),
  days_before_medium: z.number().int().min(0).max(30),
  days_before_high: z.number().int().min(0).max(30),
  on_due: z.boolean(),
  days_after: z.number().int().min(1).max(60).nullable(),
  send_hour: z.number().int().min(6).max(20),
  wa_template: z.string().trim().regex(/^[a-z0-9_]{1,512}$/, 'Nome do modelo: letras minúsculas, números e _').nullable().or(z.literal('')).transform((v) => v || null),
  wa_language: z.string().trim().regex(/^[a-z]{2}(_[A-Z]{2})?$/, 'Idioma no formato pt_BR').nullable().or(z.literal('')).transform((v) => v || null),
}).refine((b) => b.days_before_low <= b.days_before_medium && b.days_before_medium <= b.days_before_high, {
  message: 'O risco alto avisa com mais (ou a mesma) antecedência que o médio, e o médio que o baixo', path: ['days_before_high'],
});
const msgParam = z.object({ step: z.enum(STEPS), channel: z.enum(CHANNELS) });
const msgBody = z.object({
  subject: z.string().trim().min(1, 'Informe o assunto').max(200).nullable().optional(),
  body: z.string().trim().min(1, 'Escreva a mensagem').max(4000),
});
const sendsQuery = z.object({
  days: z.coerce.number().int().min(1).max(365).default(30),
  status: z.enum(['queued', 'skipped']).optional(),
  customerId: z.string().uuid().optional(),
});

export async function dunningRoutes(app: FastifyInstance, deps: Deps) {
  const { db } = deps;
  const pre = { preHandler: guard(deps, 'manager') };

  /** Configuração, textos (com os padrões), canais conectados e as próximas parcelas a lembrar. */
  app.get('/dunning', pre, async (req) => {
    const a = authOf(req);
    const today = todaySP();
    return db.withAuth(a, async (c) => {
      const settings = await loadSettings(c);
      const channels = {
        whatsapp: !!(await c.query('SELECT 1 FROM wa_numbers WHERE secret_enc IS NOT NULL LIMIT 1')).rowCount,
        email: !!(await c.query(`SELECT 1 FROM tenant_channels WHERE channel = 'email' AND settings ? 'fromEmail'`)).rowCount,
      };
      // Próximos 14 dias: quando cada parcela em aberto recebe o primeiro lembrete, pelo risco
      const rows = (await c.query(
        `SELECT r.id, r.customer_id, cu.name AS customer_name, r.due_date::text AS due_date, r.number, r.installments,
                r.amount_cents - r.paid_cents AS open_cents
           FROM receivables r JOIN customers cu ON cu.id = r.customer_id
          WHERE r.status = 'open' AND r.due_date BETWEEN $1::date AND $1::date + 14
          ORDER BY r.due_date, cu.name LIMIT 200`, [today],
      )).rows;
      const risks = await risksFor(c, rows.map((r) => r.customer_id), today);
      const upcoming = rows.map((r) => {
        const k = risks.get(r.customer_id)!;
        const before = daysBefore(settings, k.level);
        return {
          ...r, open_cents: Number(r.open_cents), risk: { level: k.level, reason: k.reason },
          remind_on: before > 0 ? addDays(r.due_date, -before) : (settings.on_due ? r.due_date : null),
        };
      });
      return {
        canEdit: atLeast(a.role, 'manager'), today, settings, messages: await loadMessages(c), variables: VARIABLES, channels,
        riskLabels: RISK_LABEL, upcoming,
      };
    });
  });

  app.put('/dunning/settings', pre, async (req) => {
    const a = authOf(req);
    const b = settingsBody.parse(req.body);
    return db.withAuth(a, async (c) => {
      const vals = [b.enabled, b.channel, b.days_before_low, b.days_before_medium, b.days_before_high, b.on_due, b.days_after, b.send_hour, b.wa_template, b.wa_language];
      const r = (await c.query(
        `INSERT INTO dunning_settings (tenant_id, ${SETTINGS_COLS}, updated_by, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, now())
         ON CONFLICT (tenant_id) DO UPDATE SET enabled = $2, channel = $3, days_before_low = $4, days_before_medium = $5,
           days_before_high = $6, on_due = $7, days_after = $8, send_hour = $9, wa_template = $10, wa_language = $11, updated_by = $12, updated_at = now()
         RETURNING ${SETTINGS_COLS}, updated_at`,
        [a.tenantId, ...vals, a.userId],
      )).rows[0];
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'dunning.settings_saved', metadata: b });
      return r;
    });
  });

  /** Edita o texto de uma etapa/canal (variáveis entre chaves duplas). */
  app.put('/dunning/messages/:step/:channel', pre, async (req) => {
    const a = authOf(req);
    const { step, channel } = msgParam.parse(req.params);
    const b = msgBody.parse(req.body);
    const subject = channel === 'email' ? (b.subject ?? null) : null;
    if (channel === 'email' && !subject) throw unprocessable('Informe o assunto do e-mail', 'subject_required');
    return db.withAuth(a, async (c) => {
      await c.query(
        `INSERT INTO dunning_messages (tenant_id, step, channel, subject, body, updated_by) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (tenant_id, step, channel) DO UPDATE SET subject = $4, body = $5, updated_by = $6, updated_at = now()`,
        [a.tenantId, step, channel, subject, b.body, a.userId],
      );
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'dunning.message_saved', metadata: { step, channel } });
      return (await loadMessages(c)).find((m) => m.step === step && m.channel === channel);
    });
  });

  /** Volta o texto de uma etapa/canal ao padrão. */
  app.delete('/dunning/messages/:step/:channel', pre, async (req) => {
    const a = authOf(req);
    const { step, channel } = msgParam.parse(req.params);
    return db.withAuth(a, async (c) => {
      await c.query('DELETE FROM dunning_messages WHERE step = $1 AND channel = $2', [step, channel]);
      return (await loadMessages(c)).find((m) => m.step === step && m.channel === channel);
    });
  });

  /** Histórico: o que a régua enviou (com a situação final da mensagem) e o que pulou. */
  app.get('/dunning/sends', pre, async (req) => {
    const a = authOf(req);
    const f = sendsQuery.parse(req.query);
    return db.withAuth(a, async (c) => (await c.query(
      `SELECT d.id::text AS id, d.receivable_id, d.customer_id, cu.name AS customer_name, d.step, d.channel, d.due_date::text AS due_date,
              d.risk_level, d.risk_reason, d.address, d.subject, d.body, d.status, d.note, d.created_at,
              r.number, r.installments, r.amount_cents,
              CASE WHEN d.status = 'skipped' THEN 'skipped' ELSE coalesce(wm.status, em.status, 'sending') END AS delivery,
              coalesce(wm.error, em.error) AS delivery_error
         FROM dunning_sends d
         JOIN customers cu ON cu.id = d.customer_id
         JOIN receivables r ON r.id = d.receivable_id
         LEFT JOIN wa_messages wm ON wm.id = d.wa_message_id AND wm.tenant_id = d.tenant_id
         LEFT JOIN email_messages em ON em.id = d.email_message_id AND em.tenant_id = d.tenant_id
        WHERE d.created_at >= now() - make_interval(days => $1)
          AND ($2::text IS NULL OR d.status = $2) AND ($3::uuid IS NULL OR d.customer_id = $3)
        ORDER BY d.created_at DESC, d.id DESC LIMIT 300`,
      [f.days, f.status ?? null, f.customerId ?? null],
    )).rows.map((x) => ({ ...x, amount_cents: Number(x.amount_cents) })));
  });
}
