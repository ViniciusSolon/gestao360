import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import { authOf } from '../auth/guards.js';
import { conflict, notFound, unprocessable } from '../lib/errors.js';
import { guard, idParam, params } from './common.js';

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
const templatePatch = templateBody.pick({ label: true, body: true }).partial().refine((b) => b.label !== undefined || b.body !== undefined, 'Nada para alterar');

async function unique<T>(fn: () => Promise<T>, msg: string, code: string): Promise<T> {
  try {
    return await fn();
  } catch (e: any) {
    if (e?.code === '23505') throw conflict(msg, code);
    throw e;
  }
}

export async function waLibraryRoutes(app: FastifyInstance, deps: Deps) {
  const { db } = deps;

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
  app.get('/whatsapp/templates', { preHandler: guard(deps) }, async (req) =>
    db.withAuth(authOf(req), async (c) => (await c.query('SELECT id, name, language, label, body, params FROM wa_templates ORDER BY lower(label)')).rows),
  );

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
         RETURNING id, name, language, label, body, params`,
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
      const r = (await c.query(
        `UPDATE wa_templates SET label = coalesce($2, label), body = coalesce($3, body), params = coalesce($4, params)
          WHERE id = $1 RETURNING id, name, language, label, body, params`,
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
