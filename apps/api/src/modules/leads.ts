import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { pageQuery, pageRows, pageSql } from '../lib/paging.js';
import type { Deps } from '../deps.js';
import type { Client } from '../db/db.js';
import { authOf, type TenantAuth } from '../auth/guards.js';
import { atLeast } from '../auth/roles.js';
import { forbidden, notFound, unprocessable } from '../lib/errors.js';
import { audit, consumeLeadQuota, releaseLeadQuota } from '../lib/limits.js';
import { MQL_THRESHOLD, scoreLead } from '../lib/pricing.js';
import { isValidCnpj, normalizeCnpj } from '../lib/cnpj.js';
import { SOURCE_KEYS } from '../lib/sources.js';
import { contactTypes, inactivityOf, lastContactSql, loadInactivityRules } from './settings.js';
import { guard, idParam, optionalText, params } from './common.js';
import { leadTags, tagsJsonSql } from './tags.js';

/** Fontes de aquisição (ver lib/sources.ts). Mantido o nome antigo para compatibilidade. */
export const CHANNELS = SOURCE_KEYS;

/** Campos do lead SEM valores padrão (base da edição parcial). */
const leadFields = z.object({
  name: z.string().trim().min(1).max(160),
  company: optionalText(160),
  /** Com ou sem máscara; numérico ou alfanumérico. Validado pelos dígitos verificadores. */
  cnpj: z
    .string()
    .trim()
    .max(30)
    .optional()
    .nullable()
    .transform((v) => (v ? normalizeCnpj(v) : null))
    .refine((v) => v === null || isValidCnpj(v), 'CNPJ inválido (confira os dígitos)'),
  email: z.string().trim().toLowerCase().email().max(200).optional().nullable().or(z.literal('')).transform((v) => v || null),
  phone: optionalText(40),
  channel: z.enum(CHANNELS),
  /** Campanha de marketing (ex.: "Black Friday"), detalha a fonte no painel */
  campaign: optionalText(120),
  valueCents: z.number().int().min(0).max(1e13),
  expectedCloseDate: z.string().date().optional().nullable(),
  /** Data de nascimento (gatilho "Aniversário do lead" das automações) */
  birthDate: z.string().date().refine((d) => d >= '1900-01-01' && d <= new Date().toISOString().slice(0, 10), 'Data de nascimento inválida').optional().nullable(),
  stageId: z.string().uuid().optional(),
  ownerId: z.string().uuid().optional().nullable(),
  isRecurring: z.boolean(),
  /** Instagram sem o @ (aceita colar com @ ou o link do perfil) */
  instagram: z
    .string()
    .trim()
    .max(80)
    .optional()
    .nullable()
    .transform((v) => (v ? v.replace(/^https?:\/\/(www\.)?instagram\.com\//i, '').replace(/^@/, '').replace(/\/.*$/, '') : null))
    .refine((v) => v === null || /^[A-Za-z0-9._]{1,30}$/.test(v), 'Instagram inválido (só letras, números, . e _)'),
  /** Notas internas (não vão para o cliente) */
  notes: optionalText(2000),
});
/** Criação: aqui (e só aqui) entram os padrões. */
export const leadBody = leadFields.extend({
  channel: z.enum(CHANNELS).default('outro'),
  valueCents: z.number().int().min(0).max(1e13).default(0),
  isRecurring: z.boolean().default(false),
});
/**
 * Edição parcial: parte dos campos SEM padrão. Com .partial() sobre campos que têm
 * .default(), o Zod preenche o padrão quando o campo não vem — e a edição apagava
 * o canal e o valor do lead.
 */
export const patchLead = leadFields.omit({ stageId: true }).partial();
const contactsQuery = z.object({
  q: z.string().trim().max(100).optional(),
  tags: z.string().regex(/^[0-9a-f-]{36}(,[0-9a-f-]{36}){0,49}$/).optional(),
});
const moveBody = z.object({ stageId: z.string().uuid(), lostReason: optionalText(300) });
/** Máximo de leads por página (o Kanban pede o resto com "Carregar mais"). */
const LEADS_MAX = 1000;
const listQuery = z.object({
  q: z.string().trim().max(100).optional(),
  status: z.enum(['open', 'won', 'lost']).optional(),
  ownerId: z.string().uuid().optional(),
  pipelineId: z.string().uuid().optional(),
  recurring: z.enum(['true', 'false']).optional(),
  /** Etiquetas (ids separados por vírgula): leads com QUALQUER uma delas */
  tags: z.string().regex(/^[0-9a-f-]{36}(,[0-9a-f-]{36}){0,49}$/).optional(),
  /** Cadastro de Leads: vendedor vê só os leads em que é o responsável (sem os "sem responsável") */
  onlyMine: z.enum(['true', 'false']).optional(),
  ...pageQuery(LEADS_MAX),
});

/**
 * Regra de visibilidade dentro do tenant: vendedor só vê os leads em que ELE é o
 * responsável (migration 018 garante o mesmo no banco). Gerente+ vê todos. Aplicada em TODA leitura/escrita por id.
 */
export function leadScope(a: TenantAuth, alias = 'l'): { sql: string; params: unknown[] } {
  if (atLeast(a.role, 'manager')) return { sql: 'true', params: [] };
  return { sql: `${alias}.owner_id = $X`, params: [a.userId] };
}

function withScope(base: string, scope: { sql: string; params: unknown[] }, existing: unknown[]) {
  const idx = existing.length + 1;
  return { sql: base.replace('$SCOPE', scope.sql.replace('$X', `$${idx}`)), params: [...existing, ...scope.params] };
}

/** Busca um lead respeitando a visibilidade; 404 se não puder ver (não revela existência). */
export async function loadVisibleLead(c: Client, a: TenantAuth, id: string, forUpdate = false) {
  const q = withScope(`SELECT l.* FROM leads l WHERE l.id = $1 AND $SCOPE${forUpdate ? ' FOR UPDATE' : ''}`, leadScope(a), [id]);
  const lead = (await c.query(q.sql, q.params)).rows[0];
  if (!lead) throw notFound('Lead não encontrado');
  return lead;
}

function resolveOwner(a: TenantAuth, requested: string | null | undefined): string | null {
  if (requested === undefined) return a.userId;
  if (!atLeast(a.role, 'manager') && requested !== a.userId) throw forbidden('Vendedor só pode atribuir leads a si mesmo');
  return requested;
}

/** Edição parcial do lead (tela e LeverAI). Respeita a visibilidade e a regra de responsável. */
export async function updateLead(c: Client, a: TenantAuth, id: string, b: z.infer<typeof patchLead>) {
  const lead = await loadVisibleLead(c, a, id, true);
  const ownerId = b.ownerId === undefined ? lead.owner_id : resolveOwner(a, b.ownerId);
  const merged = {
    name: b.name ?? lead.name,
    company: b.company !== undefined ? b.company : lead.company,
    cnpj: b.cnpj !== undefined ? b.cnpj : lead.cnpj,
    campaign: b.campaign !== undefined ? b.campaign : lead.campaign,
    email: b.email !== undefined ? b.email : lead.email,
    phone: b.phone !== undefined ? b.phone : lead.phone,
    channel: b.channel ?? lead.channel,
    valueCents: b.valueCents ?? Number(lead.value_cents),
    expectedCloseDate: b.expectedCloseDate !== undefined ? b.expectedCloseDate : lead.expected_close_date,
    isRecurring: b.isRecurring ?? lead.is_recurring,
    instagram: b.instagram !== undefined ? b.instagram : lead.instagram,
    notes: b.notes !== undefined ? b.notes : lead.notes,
    birthDate: b.birthDate !== undefined ? b.birthDate : lead.birth_date,
  };
  const score = scoreLead(merged);
  const r = await c.query(
    `UPDATE leads SET name=$2, company=$3, email=$4, phone=$5, channel=$6, value_cents=$7, expected_close_date=$8,
            owner_id=$9, score=$10, is_mql = is_mql OR $11, cnpj=$12, campaign=$13, is_recurring=$14, instagram=$15, notes=$16, birth_date=$17, updated_at = now()
      WHERE id = $1 RETURNING *`,
    [id, merged.name, merged.company, merged.email, merged.phone, merged.channel, merged.valueCents, merged.expectedCloseDate, ownerId, score, score >= MQL_THRESHOLD, merged.cnpj, merged.campaign, merged.isRecurring, merged.instagram, merged.notes, merged.birthDate],
  );
  await c.query(`INSERT INTO lead_events (tenant_id, lead_id, user_id, type, data) VALUES ($1, $2, $3, 'updated', $4)`, [a.tenantId, id, a.userId, JSON.stringify(Object.keys(b))]);
  return r.rows[0];
}

/** Move o lead de etapa (tela e LeverAI). Etapa de perda exige motivo. */
/**
 * Da etapa da proposta em diante (e Ganho) o card do funil é a proposta: o lead só chega lá
 * vinculando uma proposta. Vale para a tela, as automações e o LeverAI (o servidor move o lead
 * sozinho quando a proposta é enviada/aceita, por moveLead, sem passar por aqui).
 */
export async function assertLeadStageWithoutProposal(c: Client, stageId: string) {
  const st = (await c.query(
    `SELECT s.kind, s.position, ps.position AS proposal_pos FROM pipeline_stages s
       LEFT JOIN pipeline_stages ps ON ps.pipeline_id = s.pipeline_id AND ps.requires_proposal
      WHERE s.id = $1`, [stageId],
  )).rows[0];
  if (st && st.proposal_pos !== null && (st.kind === 'won' || (st.kind === 'open' && st.position >= st.proposal_pos))) {
    throw unprocessable('Vincule uma proposta a este lead para colocá-lo nesta etapa', 'proposal_required');
  }
}

export async function moveLead(c: Client, a: TenantAuth, id: string, stageId: string, lostReason: string | null | undefined) {
  const lead = await loadVisibleLead(c, a, id, true);
  const stage = (await c.query('SELECT id, name, kind FROM pipeline_stages WHERE id = $1', [stageId])).rows[0];
  if (!stage) throw unprocessable('Etapa inválida', 'invalid_stage');
  if (lead.stage_id === stage.id) return lead;
  const status = stage.kind; // open | won | lost
  if (status === 'lost' && !lostReason) throw unprocessable('Informe o motivo da perda', 'lost_reason_required');
  const r = await c.query(
    `UPDATE leads SET stage_id = $2, status = $3, lost_reason = CASE WHEN $3 = 'lost' THEN $4 ELSE NULL END,
            closed_at = CASE WHEN $3 = 'open' THEN NULL ELSE now() END, updated_at = now()
      WHERE id = $1 RETURNING *`,
    [id, stage.id, status, lostReason ?? null],
  );
  await c.query(`INSERT INTO lead_events (tenant_id, lead_id, user_id, type, data) VALUES ($1, $2, $3, 'stage_changed', $4)`, [
    a.tenantId, id, a.userId, JSON.stringify({ from: lead.stage_id, to: stage.id, stageName: stage.name }),
  ]);
  return r.rows[0];
}

/** Cria o lead (etapa inicial, cota do plano, pontuação). Usado pela tela de leads e pelas Caçadas. */
export async function insertLead(c: Client, a: TenantAuth, b: z.infer<typeof leadBody>) {
  const ownerId = resolveOwner(a, b.ownerId);
  const score = scoreLead(b);
  const stage = b.stageId
    ? (await c.query('SELECT id, kind FROM pipeline_stages WHERE id = $1', [b.stageId])).rows[0]
    : (
        await c.query(
          `SELECT s.id, s.kind FROM pipeline_stages s JOIN pipelines p ON p.id = s.pipeline_id
            WHERE s.kind = 'open' ORDER BY p.position, p.created_at, s.position LIMIT 1`,
        )
      ).rows[0];
  if (!stage) throw unprocessable('Etapa inválida', 'invalid_stage');
  if (stage.kind !== 'open') throw unprocessable('Novos leads entram em etapa aberta', 'invalid_stage');
  await consumeLeadQuota(c);
  const r = await c.query(
    `INSERT INTO leads (tenant_id, name, company, email, phone, channel, owner_id, stage_id, score, is_mql, value_cents, expected_close_date, cnpj, campaign, is_recurring, instagram, notes, birth_date)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING *`,
    [a.tenantId, b.name, b.company, b.email, b.phone, b.channel, ownerId, stage.id, score, score >= MQL_THRESHOLD, b.valueCents, b.expectedCloseDate ?? null, b.cnpj ?? null, b.campaign, b.isRecurring, b.instagram ?? null, b.notes ?? null, b.birthDate ?? null],
  );
  await c.query(`INSERT INTO lead_events (tenant_id, lead_id, user_id, type, data) VALUES ($1, $2, $3, 'created', '{}')`, [a.tenantId, r.rows[0].id, a.userId]);
  return r.rows[0];
}

export async function leadRoutes(app: FastifyInstance, deps: Deps) {
  const { db } = deps;

  /**
   * Contatos do Atendimento: leads que a pessoa enxerga, em ordem alfabética, com a
   * conversa de WhatsApp (se houver uma que ela também enxergue).
   */
  app.get('/contacts', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const f = contactsQuery.parse(req.query);
    return db.withAuth(a, async (c) => {
      const p: unknown[] = [];
      const where = ['$SCOPE'];
      if (f.q) {
        const t = p.push(`%${f.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
        const digits = f.q.replace(/\D/g, '');
        const conds = [`l.name ILIKE $${t}`, `l.company ILIKE $${t}`, `l.email ILIKE $${t}`, `l.instagram ILIKE $${t}`];
        if (digits.length >= 3) conds.push(`regexp_replace(coalesce(l.phone, ''), '[^0-9]', '', 'g') LIKE $${p.push(`%${digits}%`)}`);
        where.push(`(${conds.join(' OR ')})`);
      }
      if (f.tags) { p.push(f.tags.split(',')); where.push(`EXISTS (SELECT 1 FROM lead_tags lt WHERE lt.lead_id = l.id AND lt.tag_id = ANY($${p.length}::uuid[]))`); }
      const q = withScope(
        `SELECT l.id, l.name, l.company, l.phone, l.email, l.instagram, l.status, u.name AS owner_name, ${tagsJsonSql('l')} AS tags,
                (SELECT w.id FROM wa_conversations w WHERE w.lead_id = l.id ORDER BY w.last_message_at DESC NULLS LAST LIMIT 1) AS conversation_id
           FROM leads l LEFT JOIN users u ON u.id = l.owner_id
          WHERE ${where.join(' AND ')}
          ORDER BY lower(l.name), l.created_at LIMIT 500`,
        leadScope(a),
        p,
      );
      return (await c.query(q.sql, q.params)).rows;
    });
  });

  app.get('/leads', { preHandler: guard(deps) }, async (req, reply) => {
    const a = authOf(req);
    const f = listQuery.parse(req.query);
    const pg = pageSql(f, LEADS_MAX);
    return db.withAuth(a, async (c) => {
      const p: unknown[] = [];
      const where: string[] = ['$SCOPE'];
      if (f.status) { p.push(f.status); where.push(`l.status = $${p.length}`); }
      if (f.ownerId) { p.push(f.ownerId); where.push(`l.owner_id = $${p.length}`); }
      if (f.pipelineId) { p.push(f.pipelineId); where.push(`l.stage_id IN (SELECT id FROM pipeline_stages WHERE pipeline_id = $${p.length})`); }
      if (f.recurring) { p.push(f.recurring === 'true'); where.push(`l.is_recurring = $${p.length}`); }
      if (f.tags) { p.push(f.tags.split(',')); where.push(`EXISTS (SELECT 1 FROM lead_tags lt WHERE lt.lead_id = l.id AND lt.tag_id = ANY($${p.length}::uuid[]))`); }
      if (f.onlyMine === 'true' && !atLeast(a.role, 'manager')) { p.push(a.userId); where.push(`l.owner_id = $${p.length}`); }
      if (f.q) {
        const text = p.push(`%${f.q}%`);
        const conds = [`l.name ILIKE $${text}`, `l.company ILIKE $${text}`, `l.email ILIKE $${text}`];
        // Busca por CNPJ digitado com ou sem máscara
        const cnpjTerm = normalizeCnpj(f.q);
        if (/^[0-9A-Z]{3,14}$/.test(cnpjTerm)) conds.push(`l.cnpj LIKE $${p.push(`%${cnpjTerm}%`)}`);
        where.push(`(${conds.join(' OR ')})`);
      }
      const rules = await loadInactivityRules(c);
      p.push(contactTypes(rules));
      const typesIdx = p.length;
      const q = withScope(
        `SELECT l.id, l.name, l.company, l.cnpj, l.email, l.phone, l.channel, l.campaign, l.stage_id, l.status, l.is_mql, l.score,
                l.value_cents, l.expected_close_date, l.owner_id, u.name AS owner_name, l.created_at, l.updated_at, l.is_recurring,
                l.stage_entered_at, ${lastContactSql(typesIdx)} AS last_contact_at, ${tagsJsonSql('l')} AS tags,
                EXISTS (SELECT 1 FROM proposals pr WHERE pr.lead_id = l.id AND pr.stage_id IS NOT NULL) AS has_proposal_card
           FROM leads l LEFT JOIN users u ON u.id = l.owner_id
          WHERE ${where.join(' AND ')}
          ORDER BY l.updated_at DESC, l.id ${pg.sql}`,
        leadScope(a),
        p,
      );
      const now = new Date();
      return pageRows(reply, (await c.query(q.sql, q.params)).rows, pg).map((l) => {
        const i = inactivityOf(rules, l, now);
        return { ...l, inactivity: i.level, inactive_days: i.days };
      });
    });
  });

  app.post('/leads', { preHandler: guard(deps) }, async (req, reply) => {
    const a = authOf(req);
    const b = leadBody.parse(req.body);
    const lead = await db.withAuth(a, (c) => insertLead(c, a, b));
    return reply.status(201).send(lead);
  });

  app.get('/leads/:id', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    return db.withAuth(a, async (c) => {
      const lead = await loadVisibleLead(c, a, id);
      const rules = await loadInactivityRules(c);
      lead.last_contact_at = (await c.query(`SELECT ${lastContactSql(2)} AS d FROM leads l WHERE l.id = $1`, [id, contactTypes(rules)])).rows[0]?.d ?? null;
      const inact = inactivityOf(rules, lead);
      lead.inactivity = inact.level;
      lead.inactive_days = inact.days;
      /** data pura (AAAA-MM-DD): sem fuso, para não virar o dia anterior no navegador */
      lead.birth_date = (await c.query(`SELECT to_char(birth_date, 'YYYY-MM-DD') AS d FROM leads WHERE id = $1`, [id])).rows[0]?.d ?? null;
      const [events, activities, proposals] = await Promise.all([
        c.query(`SELECT e.id, e.type, e.data, e.created_at, u.name AS user_name, e.automation_name FROM lead_events e LEFT JOIN users u ON u.id = e.user_id WHERE e.lead_id = $1 ORDER BY e.created_at DESC LIMIT 200`, [id]),
        c.query(`SELECT id, type, title, due_at, done_at, assigned_to FROM activities WHERE lead_id = $1 ORDER BY coalesce(due_at, created_at)`, [id]),
        c.query(`SELECT id, number, status, total_cents, created_at, stage_id FROM proposals WHERE lead_id = $1 ORDER BY number DESC`, [id]),
      ]);
      return { ...lead, tags: await leadTags(c, id), events: events.rows, activities: activities.rows, proposals: proposals.rows };
    });
  });

  app.patch('/leads/:id', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const b = patchLead.parse(req.body);
    return db.withAuth(a, (c) => updateLead(c, a, id, b));
  });

  app.post('/leads/:id/move', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const b = moveBody.parse(req.body);
    return db.withAuth(a, async (c) => {
      await assertLeadStageWithoutProposal(c, b.stageId);
      return moveLead(c, a, id, b.stageId, b.lostReason);
    });
  });

  app.delete('/leads/:id', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    return db.withAuth(a, async (c) => {
      const r = await c.query('DELETE FROM leads WHERE id = $1 RETURNING id', [id]);
      if (!r.rowCount) throw notFound('Lead não encontrado');
      // Só quem efetivamente apagou devolve a cota (delete duplo não devolve duas vezes)
      await releaseLeadQuota(c);
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'lead.deleted', targetType: 'lead', targetId: id, ip: req.ip });
      return { ok: true };
    });
  });
}
