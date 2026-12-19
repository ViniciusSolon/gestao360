import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import { authOf } from '../auth/guards.js';
import { conflict, notFound, unprocessable } from '../lib/errors.js';
import { guard, idParam, params } from './common.js';
import { audit } from '../lib/limits.js';
import { isWithinHours, loadBusinessHours } from './goals.js';
import { loadWaCreds } from './wa-numbers.js';
import { requireChannelKey } from './channels.js';
import { ProviderError } from '../messaging/providers.js';

/** Limites por empresa (evitam lista sem fim no Atendimento). */
export const MAX_QUICK_REPLIES = 300;
export const MAX_TEMPLATES = 100;

const quickBody = z.object({
  shortcut: z.string().trim().toLowerCase().transform((v) => v.replace(/^\//, '')).pipe(z.string().regex(/^[a-z0-9_-]{1,30}$/, 'Atalho: letras minúsculas, números, - e _ (até 30)')),
  body: z.string().trim().min(1).max(1000),
});
const quickPatch = quickBody.partial().refine((b) => b.shortcut !== undefined || b.body !== undefined, 'Nada para alterar');

/** Maior {{n}} do texto do modelo (a Meta numera as variáveis a partir de 1). */
export function templateParams(body: string) {
  const ns = [...body.matchAll(/\{\{(\d{1,2})\}\}/g)].map((m) => Number(m[1]));
  return ns.length ? Math.max(...ns) : 0;
}
const templateBody = z.object({
  name: z.string().trim().regex(/^[a-z0-9_]{1,512}$/, 'Nome do modelo na Meta: letras minúsculas, números e _'),
  language: z.string().trim().regex(/^[a-z]{2,3}(_[A-Z]{2})?$/, 'Idioma no formato pt_BR').default('pt_BR'),
  label: z.string().trim().min(1).max(80),
  body: z.string().trim().min(1).max(1024),
});
/** Novo modelo enviado para a Meta aprovar (pelo número escolhido: vai para a conta dele). */
const submitBody = templateBody.extend({
  numberId: z.string().uuid(),
  category: z.enum(['MARKETING', 'UTILITY']),
  /** Um exemplo para cada variável {{1}}, {{2}}… (a Meta exige para analisar) */
  examples: z.array(z.string().trim().min(1).max(200)).max(10).default([]),
});
const listQuery = z.object({ all: z.enum(['1', 'true']).optional() });
const TEMPLATE_COLS = 'id, name, language, label, body, params, status, category, rejected_reason, sendable, meta_id, waba_id, synced_at';
/** "pedido_confirmado" → "Pedido confirmado" (nome de exibição dos modelos que vêm da Meta) */
const labelOf = (name: string) => { const t = name.replace(/_+/g, ' ').trim().slice(0, 80) || name.slice(0, 80); return t[0].toUpperCase() + t.slice(1); };
const templatePatch = templateBody.pick({ label: true, body: true }).partial().refine((b) => b.label !== undefined || b.body !== undefined, 'Nada para alterar');

async function unique<T>(fn: () => Promise<T>, msg: string, code: string): Promise<T> {
  try {
    return await fn();
  } catch (e: any) {
    if (e?.code === '23505') throw conflict(msg, code);
    throw e;
  }
}

const settingsBody = z.object({
  awayEnabled: z.boolean(),
  awayMessage: z.string().trim().min(1).max(1000),
});
const usageQuery = z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Mês no formato AAAA-MM').optional() });
const DEFAULT_AWAY = 'Olá! Recebemos sua mensagem fora do nosso horário de atendimento. Assim que voltarmos, um vendedor responde por aqui.';
// mês no fuso de Brasília
const MONTH_START = `(($1::date)::timestamp AT TIME ZONE 'America/Sao_Paulo')`;
const MONTH_END = `((($1::date + interval '1 month'))::timestamp AT TIME ZONE 'America/Sao_Paulo')`;

const menuOption = z.object({
  label: z.string().trim().min(1).max(60),
  target: z.enum(['novos', 'rotation', 'user']),
  userId: z.string().uuid().nullable().optional(),
  tagId: z.string().uuid().nullable().optional(),
  reply: z.string().trim().max(1000).nullable().optional().transform((v) => v || null),
}).refine((o) => o.target !== 'user' || !!o.userId, { message: 'Escolha o vendedor da opção', path: ['userId'] });
const menuBody = z.object({
  enabled: z.boolean(),
  greeting: z.string().trim().min(1).max(600),
  options: z.array(menuOption).max(9),
}).refine((b) => !b.enabled || b.options.length > 0, { message: 'Cadastre ao menos uma opção para ligar o menu', path: ['options'] });
const DEFAULT_GREETING = 'Olá! Obrigado pelo contato. Responda com o número da opção:';

export async function waLibraryRoutes(app: FastifyInstance, deps: Deps) {
  const { db } = deps;

  // ---------- Menu automático ----------
  app.get('/whatsapp/menu', { preHandler: guard(deps, 'manager') }, async (req) =>
    db.withAuth(authOf(req), async (c) => {
      const st = (await c.query('SELECT menu_enabled, menu_greeting FROM wa_inbox_settings')).rows[0];
      const options = (await c.query('SELECT position, label, target, user_id, tag_id, reply FROM wa_menu_options ORDER BY position')).rows;
      return {
        enabled: st?.menu_enabled ?? false,
        greeting: st?.menu_greeting ?? DEFAULT_GREETING,
        options: options.map((o) => ({ position: o.position, label: o.label, target: o.target, userId: o.user_id, tagId: o.tag_id, reply: o.reply })),
      };
    }),
  );

  /** Salva o menu inteiro (as opções são numeradas na ordem enviada). */
  app.put('/whatsapp/menu', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const b = menuBody.parse(req.body);
    return db.withAuth(a, async (c) => {
      const userIds = [...new Set(b.options.filter((o) => o.target === 'user').map((o) => o.userId!))];
      if (userIds.length) {
        const n = (await c.query('SELECT count(*)::int AS n FROM users WHERE id = ANY($1) AND active', [userIds])).rows[0].n;
        if (n !== userIds.length) throw unprocessable('Vendedor inválido ou inativo numa das opções', 'invalid_user');
      }
      const tagIds = [...new Set(b.options.map((o) => o.tagId).filter(Boolean) as string[])];
      if (tagIds.length) {
        const n = (await c.query('SELECT count(*)::int AS n FROM tags WHERE id = ANY($1)', [tagIds])).rows[0].n;
        if (n !== tagIds.length) throw unprocessable('Etiqueta inválida numa das opções', 'invalid_tag');
      }
      await c.query(
        `INSERT INTO wa_inbox_settings (tenant_id, menu_enabled, menu_greeting, updated_by) VALUES ($1, $2, $3, $4)
         ON CONFLICT (tenant_id) DO UPDATE SET menu_enabled = EXCLUDED.menu_enabled, menu_greeting = EXCLUDED.menu_greeting,
                updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [a.tenantId, b.enabled, b.greeting, a.userId],
      );
      await c.query('DELETE FROM wa_menu_options');
      for (const [i, o] of b.options.entries()) {
        await c.query(
          'INSERT INTO wa_menu_options (tenant_id, position, label, target, user_id, tag_id, reply) VALUES ($1, $2, $3, $4, $5, $6, $7)',
          [a.tenantId, i + 1, o.label, o.target, o.target === 'user' ? o.userId : null, o.tagId ?? null, o.reply],
        );
      }
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'whatsapp.menu', metadata: { enabled: b.enabled, options: b.options.length } });
      return { ok: true };
    });
  });

  // ---------- Configuração do atendimento (fora do horário) ----------
  app.get('/whatsapp/settings', { preHandler: guard(deps) }, async (req) =>
    db.withAuth(authOf(req), async (c) => {
      const r = (await c.query('SELECT away_enabled, away_message FROM wa_inbox_settings')).rows[0];
      const hours = await loadBusinessHours(c);
      return { awayEnabled: r?.away_enabled ?? false, awayMessage: r?.away_message ?? DEFAULT_AWAY, hours, openNow: isWithinHours(new Date(), hours) };
    }),
  );

  app.put('/whatsapp/settings', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const b = settingsBody.parse(req.body);
    return db.withAuth(a, async (c) => {
      await c.query(
        `INSERT INTO wa_inbox_settings (tenant_id, away_enabled, away_message, updated_by) VALUES ($1, $2, $3, $4)
         ON CONFLICT (tenant_id) DO UPDATE SET away_enabled = EXCLUDED.away_enabled, away_message = EXCLUDED.away_message,
                updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [a.tenantId, b.awayEnabled, b.awayMessage, a.userId],
      );
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'whatsapp.settings', metadata: { awayEnabled: b.awayEnabled } });
      return b;
    });
  });

  // ---------- Consumo do mês ----------
  /**
   * Quanto o WhatsApp foi usado no mês: mensagens recebidas e enviadas, modelos (a Meta
   * cobra por modelo enviado; texto dentro das 24 h não é cobrado), respostas automáticas,
   * falhas e conversas novas, com o detalhe por vendedor.
   */
  app.get('/whatsapp/usage', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const q = usageQuery.parse(req.query);
    const month = q.month ?? new Date(Date.now() - 3 * 3600000).toISOString().slice(0, 7);
    return db.withAuth(a, async (c) => {
      const p = [`${month}-01`];
      const totals = (await c.query(
        `SELECT count(*) FILTER (WHERE direction = 'in')::int AS received,
                count(*) FILTER (WHERE direction = 'out' AND type <> 'template' AND auto IS NULL)::int AS sent_text,
                count(*) FILTER (WHERE direction = 'out' AND type = 'template')::int AS sent_templates,
                count(*) FILTER (WHERE direction = 'out' AND auto IS NOT NULL)::int AS auto_replies,
                count(*) FILTER (WHERE direction = 'out' AND status = 'failed')::int AS failed
           FROM wa_messages WHERE created_at >= ${MONTH_START} AND created_at < ${MONTH_END}`, p)).rows[0];
      const convs = (await c.query(
        `SELECT count(*)::int AS n FROM wa_conversations WHERE created_at >= ${MONTH_START} AND created_at < ${MONTH_END}`, p)).rows[0].n;
      const byUser = (await c.query(
        `SELECT u.id, u.name,
                count(*) FILTER (WHERE m.type <> 'template')::int AS sent_text,
                count(*) FILTER (WHERE m.type = 'template')::int AS sent_templates,
                count(DISTINCT m.conversation_id)::int AS conversations
           FROM wa_messages m JOIN users u ON u.id = m.sent_by
          WHERE m.direction = 'out' AND m.status <> 'failed' AND m.created_at >= ${MONTH_START} AND m.created_at < ${MONTH_END}
          GROUP BY u.id, u.name ORDER BY count(*) DESC, u.name`, p)).rows;
      return { month, ...totals, new_conversations: convs, by_user: byUser };
    });
  });

  // ---------- Respostas rápidas ----------
  app.get('/whatsapp/quick-replies', { preHandler: guard(deps) }, async (req) =>
    db.withAuth(authOf(req), async (c) => (await c.query('SELECT id, shortcut, body FROM wa_quick_replies ORDER BY shortcut')).rows),
  );

  app.post('/whatsapp/quick-replies', { preHandler: guard(deps, 'manager') }, async (req, reply) => {
    const a = authOf(req);
    const b = quickBody.parse(req.body);
    const r = await db.withAuth(a, async (c) => {
      if ((await c.query('SELECT count(*)::int AS n FROM wa_quick_replies')).rows[0].n >= MAX_QUICK_REPLIES) {
        throw unprocessable(`Limite de ${MAX_QUICK_REPLIES} respostas rápidas`, 'quick_reply_limit');
      }
      return unique(async () => (await c.query(
        'INSERT INTO wa_quick_replies (tenant_id, shortcut, body, created_by) VALUES ($1, $2, $3, $4) RETURNING id, shortcut, body',
        [a.tenantId, b.shortcut, b.body, a.userId],
      )).rows[0], 'Já existe uma resposta com esse atalho', 'shortcut_exists');
    });
    return reply.status(201).send(r);
  });

  app.patch('/whatsapp/quick-replies/:id', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const b = quickPatch.parse(req.body);
    return db.withAuth(a, (c) => unique(async () => {
      const r = (await c.query(
        'UPDATE wa_quick_replies SET shortcut = coalesce($2, shortcut), body = coalesce($3, body), updated_at = now() WHERE id = $1 RETURNING id, shortcut, body',
        [id, b.shortcut ?? null, b.body ?? null],
      )).rows[0];
      if (!r) throw notFound('Resposta rápida não encontrada');
      return r;
    }, 'Já existe uma resposta com esse atalho', 'shortcut_exists'));
  });

  app.delete('/whatsapp/quick-replies/:id', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    return db.withAuth(a, async (c) => {
      if (!(await c.query('DELETE FROM wa_quick_replies WHERE id = $1', [id])).rowCount) throw notFound('Resposta rápida não encontrada');
      return { ok: true };
    });
  });

  // ---------- Modelos (catálogo dos aprovados na Meta) ----------
  /**
   * Modelos para usar (envio): só os que dá para mandar — cadastrados à mão ou aprovados na Meta.
   * `?all=1`: todos, com status (pendente, recusado…), para a tela de cadastro.
   */
  app.get('/whatsapp/templates', { preHandler: guard(deps) }, async (req) => {
    const all = !!listQuery.parse(req.query).all;
    return db.withAuth(authOf(req), async (c) => (await c.query(
      `SELECT ${TEMPLATE_COLS} FROM wa_templates ${all ? '' : `WHERE sendable AND (status IS NULL OR status = 'APPROVED')`} ORDER BY lower(label)`,
    )).rows);
  });

  /**
   * Busca na Meta os modelos de cada conta do WhatsApp (WABA) ligada a um número conectado e
   * atualiza a lista: os novos entram, os existentes (mesmo nome e idioma) ganham o status da
   * Meta. O apelido escolhido na Lever é mantido. Nada é apagado.
   */
  app.post('/whatsapp/templates/sync', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const key = requireChannelKey(deps);
    const wabas = await db.withAuth(a, async (c) => (await c.query(
      `SELECT DISTINCT ON (waba_id) id, waba_id FROM wa_numbers WHERE waba_id IS NOT NULL AND secret_enc IS NOT NULL ORDER BY waba_id, is_default DESC, created_at`,
    )).rows as { id: string; waba_id: string }[]);
    if (!wabas.length) throw unprocessable('Nenhum número conectado tem a conta do WhatsApp (WABA) informada. Use "Conectar com a Meta" ou informe o ID da conta no número.', 'no_waba');
    const res = { accounts: wabas.length, imported: 0, updated: 0, skipped: 0, errors: [] as string[] };
    for (const w of wabas) {
      const creds = await db.withAuth(a, (c) => loadWaCreds(c, a.tenantId, w.id, key));
      if (!creds) continue;
      let list;
      try {
        list = await deps.messaging.listWaTemplates(creds.creds.accessToken, w.waba_id);
      } catch (e) {
        if (!(e instanceof ProviderError)) throw e;
        res.errors.push(`Conta ${w.waba_id}: ${e.message}`.slice(0, 300));
        continue;
      }
      await db.withAuth(a, async (c) => {
        let count = (await c.query('SELECT count(*)::int AS n FROM wa_templates')).rows[0].n as number;
        for (const t of list) {
          const cur = (await c.query('SELECT id FROM wa_templates WHERE (name = $1 AND language = $2) OR meta_id = $3 LIMIT 1', [t.name, t.language, t.id])).rows[0];
          if (cur) {
            await c.query(
              `UPDATE wa_templates SET body = $2, params = $3, waba_id = $4, meta_id = $5, status = $6, category = $7, rejected_reason = $8, sendable = $9, synced_at = now()
                WHERE id = $1`,
              [cur.id, t.body, t.params, w.waba_id, t.id, t.status, t.category, t.rejectedReason, t.sendable],
            );
            res.updated++;
          } else if (count >= MAX_TEMPLATES) {
            res.skipped++;
          } else {
            await c.query(
              `INSERT INTO wa_templates (tenant_id, name, language, label, body, params, created_by, waba_id, meta_id, status, category, rejected_reason, sendable, synced_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, now())`,
              [a.tenantId, t.name, t.language, labelOf(t.name), t.body, t.params, a.userId, w.waba_id, t.id, t.status, t.category, t.rejectedReason, t.sendable],
            );
            count++;
            res.imported++;
          }
        }
        await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'whatsapp.templates_synced', targetType: 'wa_number', targetId: w.id,
          metadata: { wabaId: w.waba_id, total: list.length }, ip: req.ip });
      });
    }
    return res;
  });

  /** Cria o modelo na Meta (ela analisa e aprova ou recusa; o aviso chega pelo webhook). */
  app.post('/whatsapp/templates/submit', { preHandler: guard(deps, 'manager') }, async (req, reply) => {
    const a = authOf(req);
    const b = submitBody.parse(req.body);
    const n = templateParams(b.body);
    if (n > 10) throw unprocessable('O modelo pode ter no máximo 10 variáveis ({{1}} a {{10}})', 'too_many_params');
    if (b.examples.length !== n) throw unprocessable(`Informe um exemplo para cada variável (${n})`, 'examples_required');
    const key = requireChannelKey(deps);
    const num = await db.withAuth(a, async (c) => {
      const r = (await c.query('SELECT waba_id FROM wa_numbers WHERE id = $1 AND secret_enc IS NOT NULL', [b.numberId])).rows[0];
      if (!r) throw unprocessable('Número desconectado ou inexistente', 'number_disconnected');
      if (!r.waba_id) throw unprocessable('Este número não tem a conta do WhatsApp (WABA) informada', 'no_waba');
      if ((await c.query('SELECT 1 FROM wa_templates WHERE name = $1 AND language = $2', [b.name, b.language])).rowCount) {
        throw conflict('Esse modelo (nome e idioma) já está cadastrado', 'template_exists');
      }
      if ((await c.query('SELECT count(*)::int AS n FROM wa_templates')).rows[0].n >= MAX_TEMPLATES) {
        throw unprocessable(`Limite de ${MAX_TEMPLATES} modelos`, 'template_limit');
      }
      return { wabaId: r.waba_id as string, creds: await loadWaCreds(c, a.tenantId, b.numberId, key) };
    });
    let created;
    try {
      created = await deps.messaging.createWaTemplate(num.creds!.creds.accessToken, num.wabaId,
        { name: b.name, language: b.language, category: b.category, body: b.body, examples: b.examples });
    } catch (e) {
      if (e instanceof ProviderError) throw unprocessable(e.message, 'provider_error');
      throw e;
    }
    const status = /^[A-Z_]{1,30}$/.test(created.status) ? created.status : 'PENDING';
    const category = created.category === 'MARKETING' || created.category === 'UTILITY' ? created.category : b.category;
    const r = await db.withAuth(a, async (c) => {
      const row = await unique(async () => (await c.query(
        `INSERT INTO wa_templates (tenant_id, name, language, label, body, params, created_by, waba_id, meta_id, status, category, synced_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now()) RETURNING ${TEMPLATE_COLS}`,
        [a.tenantId, b.name, b.language, b.label, b.body, n, a.userId, num.wabaId, created.id, status, category],
      )).rows[0], 'Esse modelo (nome e idioma) já está cadastrado', 'template_exists');
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'whatsapp.template_submitted', targetType: 'wa_template', targetId: row.id,
        metadata: { name: b.name, language: b.language, category, metaId: created.id }, ip: req.ip });
      return row;
    });
    return reply.status(201).send(r);
  });

  app.post('/whatsapp/templates', { preHandler: guard(deps, 'manager') }, async (req, reply) => {
    const a = authOf(req);
    const b = templateBody.parse(req.body);
    const n = templateParams(b.body);
    if (n > 10) throw unprocessable('O modelo pode ter no máximo 10 variáveis ({{1}} a {{10}})', 'too_many_params');
    const r = await db.withAuth(a, async (c) => {
      if ((await c.query('SELECT count(*)::int AS n FROM wa_templates')).rows[0].n >= MAX_TEMPLATES) {
        throw unprocessable(`Limite de ${MAX_TEMPLATES} modelos`, 'template_limit');
      }
      return unique(async () => (await c.query(
        `INSERT INTO wa_templates (tenant_id, name, language, label, body, params, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING ${TEMPLATE_COLS}`,
        [a.tenantId, b.name, b.language, b.label, b.body, n, a.userId],
      )).rows[0], 'Esse modelo (nome e idioma) já está cadastrado', 'template_exists');
    });
    return reply.status(201).send(r);
  });

  app.patch('/whatsapp/templates/:id', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const b = templatePatch.parse(req.body);
    const n = b.body !== undefined ? templateParams(b.body) : null;
    if (n !== null && n > 10) throw unprocessable('O modelo pode ter no máximo 10 variáveis ({{1}} a {{10}})', 'too_many_params');
    return db.withAuth(a, async (c) => {
      const cur = (await c.query('SELECT meta_id FROM wa_templates WHERE id = $1', [id])).rows[0];
      if (!cur) throw notFound('Modelo não encontrado');
      // o texto de um modelo da Meta só muda lá (aqui é cópia); o apelido pode mudar
      if (cur.meta_id && b.body !== undefined) throw unprocessable('O texto deste modelo vem da Meta. Para mudar, edite lá e clique em "Sincronizar com a Meta".', 'meta_template_locked');
      const r = (await c.query(
        `UPDATE wa_templates SET label = coalesce($2, label), body = coalesce($3, body), params = coalesce($4, params)
          WHERE id = $1 RETURNING ${TEMPLATE_COLS}`,
        [id, b.label ?? null, b.body ?? null, n],
      )).rows[0];
      if (!r) throw notFound('Modelo não encontrado');
      return r;
    });
  });

  app.delete('/whatsapp/templates/:id', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    return db.withAuth(a, async (c) => {
      if (!(await c.query('DELETE FROM wa_templates WHERE id = $1', [id])).rowCount) throw notFound('Modelo não encontrado');
      return { ok: true };
    });
  });
}
