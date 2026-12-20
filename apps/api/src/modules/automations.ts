import type { FastifyInstance } from 'fastify';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import type { Client } from '../db/db.js';
import { authOf, type TenantAuth } from '../auth/guards.js';
import { conflict, notFound, unprocessable } from '../lib/errors.js';
import { audit } from '../lib/limits.js';
import { featureGuard, idParam, params } from './common.js';
import { EMPTY_GRAPH, graphSchema, readinessProblems, TRIGGER_EVENTS, triggerOf, type Graph } from '../automation/graph.js';
import { startRun } from '../automation/engine.js';

/**
 * Automações (migration 041): fluxos visuais por empresa. Gerente ou acima cria, edita, liga e
 * vê os logs. Toda alteração guarda uma cópia no histórico (automation_versions). O motor está
 * em automation/engine.ts.
 */
export const MAX_AUTOMATIONS = 200;

const text = (max: number) => z.string().trim().max(max).optional().nullable().transform((v) => (v ? v : null));
const meta = z.object({
  name: z.string().trim().min(1).max(100),
  description: text(500),
  group: text(60),
});
const createBody = meta.extend({ graph: graphSchema.optional(), source: z.enum(['blank', 'template', 'import']).default('blank') });
const saveBody = z.object({ graph: graphSchema, version: z.number().int().positive().optional() });
const patchBody = meta.partial();
const enableBody = z.object({ enabled: z.boolean() });
const versionParam = z.object({ id: z.string().uuid(), vid: z.coerce.number().int().positive() });
const logsQuery = z.object({
  node: z.string().regex(/^[A-Za-z0-9_-]{1,60}$/).optional(),
  outcome: z.enum(['entered', 'success', 'alert', 'canceled', 'error']).optional(),
  days: z.coerce.number().int().min(1).max(90).default(7),
  leadId: z.string().uuid().optional(),
});
const runBody = z.object({ leadIds: z.array(z.string().uuid()).min(1).max(200) });

const webhookBody = z.object({ ratePerMin: z.number().int().min(1).max(600).optional() });

const LIST_COLS = `a.id, a.name, a.description, a.group_name, a.enabled, a.trigger_type, a.version, a.created_at, a.updated_at`;

function triggerInfo(g: Graph) {
  const t = triggerOf(g);
  return { type: t?.data.kind ?? null, events: t ? TRIGGER_EVENTS[t.data.kind] : [] };
}

async function loadAutomation(c: Client, id: string, lock = false) {
  const r = (await c.query(`SELECT * FROM automations WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [id])).rows[0];
  if (!r) throw notFound('Automação não encontrada');
  return r;
}

async function snapshot(c: Client, a: TenantAuth, row: any, action: string) {
  await c.query(
    `INSERT INTO automation_versions (tenant_id, automation_id, version, action, name, description, group_name, enabled, graph, changed_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [a.tenantId, row.id, row.version, action, row.name, row.description, row.group_name, row.enabled, JSON.stringify(row.graph), a.userId],
  );
}

function present(row: any) {
  return {
    id: row.id, name: row.name, description: row.description, group: row.group_name, enabled: row.enabled,
    triggerType: row.trigger_type, version: row.version, graph: row.graph, createdAt: row.created_at, updatedAt: row.updated_at,
    webhook: { hasKey: !!row.webhook_key_hash, keyHint: row.webhook_key_hint ?? null, ratePerMin: row.webhook_rate_per_min, path: `/api/webhooks/automacoes/${row.id}` },
  };
}

async function create(c: Client, a: TenantAuth, b: { name: string; description: string | null; group: string | null; graph: Graph }, action: string) {
  const n = (await c.query('SELECT count(*)::int AS n FROM automations')).rows[0].n;
  if (n >= MAX_AUTOMATIONS) throw unprocessable(`Limite de ${MAX_AUTOMATIONS} automações por empresa`, 'limit');
  const t = triggerInfo(b.graph);
  const row = (await c.query(
    `INSERT INTO automations (tenant_id, name, description, group_name, graph, trigger_type, trigger_events, created_by, updated_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8) RETURNING *`,
    [a.tenantId, b.name, b.description, b.group, JSON.stringify(b.graph), t.type, t.events, a.userId])).rows[0];
  await snapshot(c, a, row, action);
  return row;
}

export async function automationRoutes(app: FastifyInstance, deps: Deps) {
  const { db } = deps;
  const mgr = { preHandler: featureGuard(deps, 'automacoes', 'manager') };

  app.get('/automations', mgr, async (req) => {
    const a = authOf(req);
    return db.withAuth(a, async (c) => {
      const rows = (await c.query(
        `SELECT ${LIST_COLS},
                (SELECT count(*)::int FROM automation_runs r WHERE r.automation_id = a.id AND r.status IN ('running','waiting')) AS active_runs
           FROM automations a ORDER BY coalesce(a.group_name, '~'), a.name`)).rows;
      return {
        automations: rows.map((r) => ({
          id: r.id, name: r.name, description: r.description, group: r.group_name, enabled: r.enabled,
          triggerType: r.trigger_type, version: r.version, updatedAt: r.updated_at, activeRuns: r.active_runs,
        })),
      };
    });
  });

  app.post('/automations', mgr, async (req, reply) => {
    const a = authOf(req);
    const b = createBody.parse(req.body);
    const row = await db.withAuth(a, async (c) => {
      const r = await create(c, a, { ...b, graph: b.graph ?? EMPTY_GRAPH }, b.source === 'import' ? 'imported' : 'created');
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'automation.created', targetType: 'automation', targetId: r.id, metadata: { source: b.source }, ip: req.ip });
      return r;
    });
    reply.code(201);
    return { automation: present(row) };
  });

  app.get('/automations/:id', mgr, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    return db.withAuth(a, async (c) => {
      const row = await loadAutomation(c, id);
      const stats: Record<string, Record<string, number>> = {};
      for (const s of (await c.query('SELECT node_id, outcome, count(*)::int AS n FROM automation_logs WHERE automation_id = $1 GROUP BY 1, 2', [id])).rows) {
        (stats[s.node_id] ??= {})[s.outcome] = s.n;
      }
      const by = (await c.query('SELECT u.name FROM users u WHERE u.id = $1', [row.updated_by])).rows[0]?.name ?? null;
      return { automation: { ...present(row), updatedByName: by, problems: readinessProblems(graphSchema.parse(row.graph)) }, stats };
    });
  });

  /** Salvar o fluxo. Com `version`, recusa se outra pessoa salvou antes (não sobrescreve sem ver). */
  app.put('/automations/:id', mgr, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const b = saveBody.parse(req.body);
    return db.withAuth(a, async (c) => {
      const cur = await loadAutomation(c, id, true);
      if (b.version && b.version !== cur.version) throw conflict('Outra pessoa salvou esta automação enquanto você editava. Recarregue para ver a versão atual.', 'version_conflict');
      if (cur.enabled) {
        const p = readinessProblems(b.graph);
        if (p.length) throw unprocessable(`Para salvar com a automação ligada: ${p[0]}`, 'not_ready');
      }
      const t = triggerInfo(b.graph);
      const row = (await c.query(
        `UPDATE automations SET graph = $2, trigger_type = $3, trigger_events = $4, version = version + 1, updated_by = $5, updated_at = now(),
                schedule_last_slot = now()
          WHERE id = $1 RETURNING *`, [id, JSON.stringify(b.graph), t.type, t.events, a.userId])).rows[0];
      await snapshot(c, a, row, 'saved');
      return { automation: { ...present(row), problems: readinessProblems(b.graph) } };
    });
  });

  app.patch('/automations/:id', mgr, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const b = patchBody.parse(req.body);
    return db.withAuth(a, async (c) => {
      const cur = await loadAutomation(c, id, true);
      const row = (await c.query(
        `UPDATE automations SET name = $2, description = $3, group_name = $4, version = version + 1, updated_by = $5, updated_at = now()
          WHERE id = $1 RETURNING *`,
        [id, b.name ?? cur.name, b.description !== undefined ? b.description : cur.description, b.group !== undefined ? b.group : cur.group_name, a.userId])).rows[0];
      await snapshot(c, a, row, 'edited');
      return { automation: present(row) };
    });
  });

  app.post('/automations/:id/enable', mgr, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const b = enableBody.parse(req.body);
    return db.withAuth(a, async (c) => {
      const cur = await loadAutomation(c, id, true);
      if (b.enabled) {
        const p = readinessProblems(graphSchema.parse(cur.graph));
        if (p.length) throw unprocessable(`Antes de ativar: ${p[0]}`, 'not_ready');
      }
      if (cur.enabled === b.enabled) return { automation: present(cur) };
      // as ações rodam como o usuário "Automação"; quem ligou fica no histórico e na auditoria.
      // Ao ligar, horários agendados que já passaram não disparam (schedule_last_slot = agora).
      const row = (await c.query(
        `UPDATE automations SET enabled = $2, version = version + 1, updated_by = $3, updated_at = now(),
                schedule_last_slot = CASE WHEN $2 THEN now() ELSE schedule_last_slot END WHERE id = $1 RETURNING *`,
        [id, b.enabled, a.userId])).rows[0];
      await snapshot(c, a, row, b.enabled ? 'enabled' : 'disabled');
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: b.enabled ? 'automation.enabled' : 'automation.disabled', targetType: 'automation', targetId: id, ip: req.ip });
      return { automation: present(row) };
    });
  });

  app.post('/automations/:id/duplicate', mgr, async (req, reply) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const row = await db.withAuth(a, async (c) => {
      const cur = await loadAutomation(c, id);
      const r = await create(c, a, { name: `${cur.name} (cópia)`.slice(0, 100), description: cur.description, group: cur.group_name, graph: graphSchema.parse(cur.graph) }, 'duplicated');
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'automation.created', targetType: 'automation', targetId: r.id, metadata: { source: 'duplicate', from: id }, ip: req.ip });
      return r;
    });
    reply.code(201);
    return { automation: present(row) };
  });

  app.delete('/automations/:id', mgr, async (req, reply) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    await db.withAuth(a, async (c) => {
      const cur = await loadAutomation(c, id, true);
      await c.query('DELETE FROM automations WHERE id = $1', [id]);
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'automation.deleted', targetType: 'automation', targetId: id, metadata: { name: cur.name }, ip: req.ip });
    });
    reply.code(204);
  });

  /**
   * Webhook de entrada: gera (ou troca) a chave. A chave aparece UMA vez; o banco guarda só o
   * hash e os 4 últimos caracteres. Trocar a chave invalida a anterior na hora.
   */
  app.post('/automations/:id/webhook-key', mgr, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const b = webhookBody.parse(req.body ?? {});
    return db.withAuth(a, async (c) => {
      const cur = await loadAutomation(c, id, true);
      if (cur.trigger_type !== 'webhook_in') throw unprocessable('Escolha o gatilho "Webhook HTTP de entrada" e salve antes de gerar a chave', 'not_webhook');
      const key = `lvh_${randomBytes(24).toString('base64url')}`;
      const row = (await c.query(
        `UPDATE automations SET webhook_key_hash = $2, webhook_key_hint = $3, webhook_rate_per_min = coalesce($4, webhook_rate_per_min) WHERE id = $1 RETURNING *`,
        [id, createHash('sha256').update(key).digest('hex'), key.slice(-4), b.ratePerMin ?? null])).rows[0];
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: cur.webhook_key_hash ? 'automation.webhook_key_rotated' : 'automation.webhook_key_created', targetType: 'automation', targetId: id, ip: req.ip });
      return { key, automation: present(row) };
    });
  });

  /** Webhook de entrada: muda o limite por minuto (sem trocar a chave). */
  app.patch('/automations/:id/webhook', mgr, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const b = webhookBody.parse(req.body ?? {});
    return db.withAuth(a, async (c) => {
      await loadAutomation(c, id, true);
      const row = (await c.query('UPDATE automations SET webhook_rate_per_min = coalesce($2, webhook_rate_per_min) WHERE id = $1 RETURNING *', [id, b.ratePerMin ?? null])).rows[0];
      return { automation: present(row) };
    });
  });

  /** Webhook de entrada: apaga a chave (a URL para de aceitar chamadas). */
  app.delete('/automations/:id/webhook-key', mgr, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    return db.withAuth(a, async (c) => {
      await loadAutomation(c, id, true);
      const row = (await c.query('UPDATE automations SET webhook_key_hash = NULL, webhook_key_hint = NULL WHERE id = $1 RETURNING *', [id])).rows[0];
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'automation.webhook_key_deleted', targetType: 'automation', targetId: id, ip: req.ip });
      return { automation: present(row) };
    });
  });

  app.get('/automations/:id/history', mgr, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    return db.withAuth(a, async (c) => {
      await loadAutomation(c, id);
      const rows = (await c.query(
        `SELECT v.id, v.version, v.action, v.name, v.enabled, v.created_at, u.name AS user_name,
                jsonb_array_length(coalesce(v.graph->'nodes', '[]')) AS nodes
           FROM automation_versions v LEFT JOIN users u ON u.id = v.changed_by
          WHERE v.automation_id = $1 ORDER BY v.id DESC LIMIT 100`, [id])).rows;
      return { history: rows.map((r) => ({ id: Number(r.id), version: r.version, action: r.action, name: r.name, enabled: r.enabled, nodes: r.nodes, userName: r.user_name, createdAt: r.created_at })) };
    });
  });

  /** Restaurar uma versão do histórico: o fluxo, o nome e o grupo voltam; ligado/desligado não muda. */
  app.post('/automations/:id/history/:vid/restore', mgr, async (req) => {
    const a = authOf(req);
    const { id, vid } = params(versionParam, req);
    return db.withAuth(a, async (c) => {
      const cur = await loadAutomation(c, id, true);
      const v = (await c.query('SELECT * FROM automation_versions WHERE id = $1 AND automation_id = $2', [vid, id])).rows[0];
      if (!v) throw notFound('Versão não encontrada');
      const g = graphSchema.parse(v.graph);
      if (cur.enabled) {
        const p = readinessProblems(g);
        if (p.length) throw unprocessable(`Desligue a automação para restaurar esta versão: ${p[0]}`, 'not_ready');
      }
      const t = triggerInfo(g);
      const row = (await c.query(
        `UPDATE automations SET graph = $2, name = $3, description = $4, group_name = $5, trigger_type = $6, trigger_events = $7,
                version = version + 1, updated_by = $8, updated_at = now() WHERE id = $1 RETURNING *`,
        [id, JSON.stringify(g), v.name, v.description, v.group_name, t.type, t.events, a.userId])).rows[0];
      await snapshot(c, a, row, 'restored');
      return { automation: present(row) };
    });
  });

  app.get('/automations/:id/logs', mgr, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const q = logsQuery.parse(req.query);
    return db.withAuth(a, async (c) => {
      await loadAutomation(c, id);
      const p: unknown[] = [id, q.days];
      const where = [`g.automation_id = $1`, `g.created_at > now() - ($2::int * interval '1 day')`];
      if (q.node) where.push(`g.node_id = $${p.push(q.node)}`);
      if (q.outcome) where.push(`g.outcome = $${p.push(q.outcome)}`);
      if (q.leadId) where.push(`g.lead_id = $${p.push(q.leadId)}`);
      const rows = (await c.query(
        `SELECT g.id, g.node_id, g.outcome, g.message, g.created_at, g.lead_id, l.name AS lead_name, r.status AS run_status
           FROM automation_logs g LEFT JOIN leads l ON l.id = g.lead_id JOIN automation_runs r ON r.id = g.run_id
          WHERE ${where.join(' AND ')} ORDER BY g.id DESC LIMIT 200`, p)).rows;
      return { logs: rows.map((r) => ({ id: Number(r.id), nodeId: r.node_id, outcome: r.outcome, message: r.message, createdAt: r.created_at, leadId: r.lead_id, leadName: r.lead_name, runStatus: r.run_status })) };
    });
  });

  /** Automações com gatilho "Execução manual" que estão ligadas (para o botão no lead). */
  app.get('/automations-manual', mgr, async (req) => {
    const a = authOf(req);
    return db.withAuth(a, async (c) => ({
      automations: (await c.query(`SELECT id, name, group_name FROM automations WHERE enabled AND trigger_type = 'manual' ORDER BY name`)).rows
        .map((r) => ({ id: r.id, name: r.name, group: r.group_name })),
    }));
  });

  app.post('/automations/:id/run', mgr, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const b = runBody.parse(req.body);
    return db.withAuth(a, async (c) => {
      const cur = await loadAutomation(c, id);
      if (!cur.enabled) throw unprocessable('Ative a automação antes de executar', 'disabled');
      if (cur.trigger_type !== 'manual') throw unprocessable('Só automações com o gatilho "Execução manual" podem ser executadas assim', 'not_manual');
      const g = graphSchema.parse(cur.graph);
      const leads = (await c.query('SELECT id FROM leads WHERE id = ANY($1)', [b.leadIds])).rows.map((r) => r.id as string);
      if (leads.length !== new Set(b.leadIds).size) throw notFound('Lead não encontrado');
      const req1 = randomUUID();
      let started = 0;
      for (const leadId of leads) {
        if (await startRun(c, { tenantId: a.tenantId, automationId: id, graph: g, leadId, sourceKey: `manual:${req1}:${leadId}` })) started++;
      }
      return { started };
    });
  });
}
