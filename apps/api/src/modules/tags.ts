import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import type { Client } from '../db/db.js';
import { authOf, type TenantAuth } from '../auth/guards.js';
import { conflict, notFound, unprocessable } from '../lib/errors.js';
import { audit } from '../lib/limits.js';
import { guard, idParam, params } from './common.js';
import { loadVisibleLead } from './leads.js';

/** Etiquetas por empresa (evita lista sem fim no filtro). */
export const MAX_TAGS = 200;
/** Etiquetas num mesmo lead. */
export const MAX_TAGS_PER_LEAD = 20;

const tagBody = z.object({
  name: z.string().trim().min(1).max(40),
  color: z.string().trim().toLowerCase().regex(/^#[0-9a-f]{6}$/, 'Cor no formato #rrggbb'),
});
const tagPatch = tagBody.partial().refine((b) => b.name !== undefined || b.color !== undefined, 'Nada para alterar');
const leadTagsBody = z.object({ tagIds: z.array(z.string().uuid()).max(MAX_TAGS_PER_LEAD) });

/** Nome repetido (sem diferenciar maiúsculas) vira 409 em vez de erro interno. */
async function uniqueName<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e: any) {
    if (e?.code === '23505') throw conflict('Já existe uma etiqueta com esse nome', 'tag_exists');
    throw e;
  }
}

/**
 * Troca as etiquetas do lead pelo conjunto informado (só as da empresa; o banco só
 * deixa o vendedor mexer nos leads dele). Registra no histórico do lead quando muda.
 */
export async function setLeadTags(c: Client, a: TenantAuth, leadId: string, tagIds: string[]) {
  await loadVisibleLead(c, a, leadId, true);
  const wanted = [...new Set(tagIds)];
  if (wanted.length) {
    const found = (await c.query('SELECT id FROM tags WHERE id = ANY($1)', [wanted])).rowCount;
    if (found !== wanted.length) throw unprocessable('Etiqueta inválida', 'invalid_tag');
  }
  const before = (await c.query('SELECT tag_id FROM lead_tags WHERE lead_id = $1', [leadId])).rows.map((r) => r.tag_id as string);
  const added = wanted.filter((t) => !before.includes(t));
  const removed = before.filter((t) => !wanted.includes(t));
  if (removed.length) await c.query('DELETE FROM lead_tags WHERE lead_id = $1 AND tag_id = ANY($2)', [leadId, removed]);
  if (added.length) {
    await c.query(
      `INSERT INTO lead_tags (tenant_id, lead_id, tag_id, created_by) SELECT $1, $2, unnest($3::uuid[]), $4 ON CONFLICT DO NOTHING`,
      [a.tenantId, leadId, added, a.userId],
    );
  }
  if (added.length || removed.length) {
    const names = async (ids: string[]) => (ids.length ? (await c.query('SELECT name FROM tags WHERE id = ANY($1) ORDER BY name', [ids])).rows.map((r) => r.name) : []);
    await c.query(`INSERT INTO lead_events (tenant_id, lead_id, user_id, type, data) VALUES ($1, $2, $3, 'tags_changed', $4)`, [
      a.tenantId, leadId, a.userId, JSON.stringify({ added: await names(added), removed: await names(removed) }),
    ]);
  }
  return leadTags(c, leadId);
}

export async function leadTags(c: Client, leadId: string) {
  return (await c.query(
    `SELECT t.id, t.name, t.color FROM lead_tags lt JOIN tags t ON t.id = lt.tag_id WHERE lt.lead_id = $1 ORDER BY t.name`,
    [leadId],
  )).rows;
}

/** SQL de um array JSON com as etiquetas do lead (alias do lead em `alias`). */
export const tagsJsonSql = (alias: string) =>
  `coalesce((SELECT json_agg(json_build_object('id', t.id, 'name', t.name, 'color', t.color) ORDER BY t.name)
               FROM lead_tags lt JOIN tags t ON t.id = lt.tag_id WHERE lt.lead_id = ${alias}.id), '[]'::json)`;

export async function tagRoutes(app: FastifyInstance, deps: Deps) {
  const { db } = deps;

  /** Etiquetas da empresa, com quantos leads (que a pessoa enxerga) têm cada uma. */
  app.get('/tags', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    return db.withAuth(a, async (c) =>
      (await c.query(
        `SELECT t.id, t.name, t.color, (SELECT count(*)::int FROM lead_tags lt WHERE lt.tag_id = t.id) AS leads
           FROM tags t ORDER BY lower(t.name)`,
      )).rows,
    );
  });

  app.post('/tags', { preHandler: guard(deps) }, async (req, reply) => {
    const a = authOf(req);
    const b = tagBody.parse(req.body);
    const tag = await db.withAuth(a, async (c) => {
      if ((await c.query('SELECT count(*)::int AS n FROM tags')).rows[0].n >= MAX_TAGS) {
        throw unprocessable(`Limite de ${MAX_TAGS} etiquetas por empresa`, 'tag_limit');
      }
      return uniqueName(async () => (await c.query(
        'INSERT INTO tags (tenant_id, name, color, created_by) VALUES ($1, $2, $3, $4) RETURNING id, name, color',
        [a.tenantId, b.name, b.color, a.userId],
      )).rows[0]);
    });
    return reply.status(201).send(tag);
  });

  app.patch('/tags/:id', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const b = tagPatch.parse(req.body);
    return db.withAuth(a, (c) => uniqueName(async () => {
      const r = (await c.query(
        'UPDATE tags SET name = coalesce($2, name), color = coalesce($3, color) WHERE id = $1 RETURNING id, name, color',
        [id, b.name ?? null, b.color ?? null],
      )).rows[0];
      if (!r) throw notFound('Etiqueta não encontrada');
      return r;
    }));
  });

  app.delete('/tags/:id', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    return db.withAuth(a, async (c) => {
      const r = (await c.query('DELETE FROM tags WHERE id = $1 RETURNING name', [id])).rows[0];
      if (!r) throw notFound('Etiqueta não encontrada');
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'tag.deleted', targetType: 'tag', targetId: id, metadata: { name: r.name } });
      return { ok: true };
    });
  });

  /** Etiquetas de um lead: manda o conjunto completo (põe as novas e tira as que saíram). */
  app.put('/leads/:id/tags', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const { tagIds } = leadTagsBody.parse(req.body);
    return db.withAuth(a, (c) => setLeadTags(c, a, id, tagIds));
  });
}
