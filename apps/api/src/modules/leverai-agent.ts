import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import type { Client } from '../db/db.js';
import { authOf, type TenantAuth } from '../auth/guards.js';
import { atLeast } from '../auth/roles.js';
import { AppError, conflict, notFound, unprocessable } from '../lib/errors.js';
import { audit } from '../lib/limits.js';
import { featureGuard, idParam, params } from './common.js';
import { moveLead, updateLead } from './leads.js';
import { completeActivity, createActivity } from './activities.js';
import type { AiTool } from '../ai/model.js';

/**
 * LeverAI modo Agente (migration 031).
 *
 * A IA NUNCA executa nada. As ferramentas "propor_*" só conferem o pedido (com a sessão da
 * pessoa, então vendedor só enxerga e só pode propor sobre os próprios leads) e gravam uma
 * proposta em leverai_actions. A tela mostra a proposta como um cartão; quem executa é o
 * clique em "Confirmar", que chama POST /leverai/actions/:id/confirm direto, sem passar pela IA
 * (um texto malicioso num lead ou num e-mail não consegue confirmar nada).
 *
 * A execução reaproveita as mesmas funções das telas (moveLead, updateLead, createActivity,
 * completeActivity), roda com a sessão de quem confirmou e acontece uma vez só: a troca
 * pending -> done é feita na mesma transação, com a linha travada.
 */

export const MAX_ACTION_ITEMS = 200;
const TYPE_PT: Record<string, string> = { task: 'tarefa', call: 'ligação', meeting: 'reunião', email: 'e-mail', note: 'nota', visit: 'visita' };

export interface ActionCard {
  id: string;
  kind: string;
  title: string;
  columns: { key: string; label: string }[];
  rows: Record<string, string | number | null>[];
  expiresAt: string;
  status: 'pending' | 'done' | 'cancelled';
}

/** Resultado de uma ferramenta propor_*: o cartão vai para a tela; a IA recebe só o resumo. */
export class Proposed {
  constructor(readonly card: ActionCard) {}
}

interface AgentTool {
  tool: AiTool;
  input: z.ZodTypeAny;
  run: (c: Client, a: TenantAuth, input: any) => Promise<unknown>;
}

const obj = (properties: Record<string, unknown>, required: string[] = []) =>
  ({ type: 'object' as const, properties, required, additionalProperties: false });
const dmy = (d: unknown) => (d ? new Intl.DateTimeFormat('pt-BR', { timeZone: 'UTC' }).format(new Date(d as string)) : null);
const dmyHm = (d: unknown) => (d ? new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', dateStyle: 'short', timeStyle: 'short' }).format(new Date(d as string)) : null);
const likeOf = (s?: string) => (s ? `%${s.replace(/[\\%_]/g, (m) => `\\${m}`)}%` : null);
const brl = (cents: unknown) => (cents === null || cents === undefined ? '—' : (Number(cents) / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }));

/** Prazo dito pela pessoa: "AAAA-MM-DD" (9h) ou "AAAA-MM-DDTHH:MM", no horário de São Paulo. */
const dueSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/, 'Use AAAA-MM-DD ou AAAA-MM-DDTHH:MM')
  .transform((v) => (v.includes('T') ? `${v}:00-03:00` : `${v}T09:00:00-03:00`))
  .refine((v) => !Number.isNaN(Date.parse(v)), 'Data inválida');

const leadFilter = z.object({
  texto: z.string().max(100).optional(),
  etapa: z.string().max(100).optional(),
  situacao: z.enum(['open', 'won', 'lost']).optional(),
  responsavel: z.string().max(100).optional(),
  parados_ha_dias: z.number().int().min(1).max(3650).optional(),
}).strict();
type LeadFilter = z.infer<typeof leadFilter>;
const leadFilterSchema = {
  type: 'object', additionalProperties: false,
  description: 'Seleciona os leads por filtro (use quando a pessoa descreve um grupo, ex.: "parados há 30 dias na etapa Contato").',
  properties: {
    texto: { type: 'string', description: 'nome ou empresa' }, etapa: { type: 'string', description: 'etapa atual' },
    situacao: { type: 'string', enum: ['open', 'won', 'lost'] }, responsavel: { type: 'string' },
    parados_ha_dias: { type: 'integer', minimum: 1, description: 'sem movimento há pelo menos N dias' },
  },
};
const leadIdsSchema = { type: 'array', items: { type: 'string' }, maxItems: MAX_ACTION_ITEMS, description: 'ids vindos de buscar_leads' };

interface PickedLead { id: string; name: string; company: string | null; stage: string | null; stage_id: string; pipeline_id: string | null; owner: string | null }

/**
 * Leads alvo de uma proposta, pela sessão da pessoa. Vendedor: só os leads em que ele é o
 * responsável (o banco já garante isso pela migration 018; a condição aqui repete a regra).
 */
async function pickLeads(c: Client, a: TenantAuth, ids: string[] | undefined, f: LeadFilter | undefined): Promise<PickedLead[] | { erro: string }> {
  const hasFilter = !!f && Object.values(f).some((v) => v !== undefined && v !== '');
  if (!ids?.length && !hasFilter) return { erro: 'Diga quais leads: passe lead_ids (de buscar_leads) ou um filtro.' };
  const r = (await c.query(
    `SELECT * FROM (
       SELECT l.id, l.name, l.company, l.stage_id, s.name AS stage, s.pipeline_id, u.name AS owner, l.owner_id, l.status,
              greatest(l.updated_at, (SELECT max(e.created_at) FROM lead_events e WHERE e.lead_id = l.id)) AS last_move
         FROM leads l LEFT JOIN pipeline_stages s ON s.id = l.stage_id LEFT JOIN users u ON u.id = l.owner_id
        WHERE ($1::uuid[] IS NULL OR l.id = ANY($1))
          AND ($2::text IS NULL OR l.name ILIKE $2 OR l.company ILIKE $2)
          AND ($3::text IS NULL OR s.name ILIKE $3)
          AND ($4::text IS NULL OR l.status = $4)
          AND ($5::text IS NULL OR u.name ILIKE $5)
          AND ($7::uuid IS NULL OR l.owner_id = $7)) x
      WHERE ($6::int IS NULL OR x.last_move < now() - make_interval(days => $6))
      ORDER BY x.name LIMIT ${MAX_ACTION_ITEMS + 1}`,
    [ids?.length ? ids : null, likeOf(f?.texto), likeOf(f?.etapa), f?.situacao ?? null, likeOf(f?.responsavel), f?.parados_ha_dias ?? null,
      atLeast(a.role, 'manager') ? null : a.userId],
  )).rows;
  if (r.length > MAX_ACTION_ITEMS) return { erro: `Mais de ${MAX_ACTION_ITEMS} leads nesse filtro. Peça para a pessoa restringir (por etapa, responsável ou período).` };
  if (!r.length) return { erro: atLeast(a.role, 'manager') ? 'Nenhum lead encontrado com esses critérios.' : 'Nenhum lead seu encontrado com esses critérios (vendedor só age nos leads em que é o responsável).' };
  return r;
}

/** Etapa pelo nome; havendo a mesma etapa em mais de um funil, usa o funil dos leads ou pede para escolher. */
async function findStage(c: Client, name: string, leads: PickedLead[]) {
  let rows = (await c.query(
    `SELECT s.id, s.name, s.kind, s.pipeline_id, p.name AS pipeline FROM pipeline_stages s JOIN pipelines p ON p.id = s.pipeline_id
      WHERE lower(s.name) = lower($1) ORDER BY p.position, s.position`, [name.trim()])).rows;
  if (!rows.length) {
    rows = (await c.query(
      `SELECT s.id, s.name, s.kind, s.pipeline_id, p.name AS pipeline FROM pipeline_stages s JOIN pipelines p ON p.id = s.pipeline_id
        WHERE s.name ILIKE $1 ORDER BY p.position, s.position`, [likeOf(name.trim())])).rows;
  }
  if (!rows.length) {
    const all = (await c.query(`SELECT s.name, p.name AS pipeline FROM pipeline_stages s JOIN pipelines p ON p.id = s.pipeline_id ORDER BY p.position, s.position`)).rows;
    return { erro: `Etapa "${name}" não existe. Etapas: ${all.map((s) => `${s.name} (${s.pipeline})`).join(', ')}` };
  }
  if (rows.length === 1) return rows[0];
  const pipes = new Set(leads.map((l) => l.pipeline_id));
  const same = rows.filter((s) => pipes.size === 1 && pipes.has(s.pipeline_id));
  if (same.length === 1) return same[0];
  return { erro: `Mais de uma etapa combina com "${name}": ${rows.map((s) => `${s.name} (funil ${s.pipeline})`).join(', ')}. Pergunte qual.` };
}

/** Pessoa da equipe pelo nome. Vendedor só pode escolher a si mesmo. */
async function findUser(c: Client, a: TenantAuth, name: string) {
  const rows = (await c.query(`SELECT id, name FROM users WHERE active AND name ILIKE $1 ORDER BY name LIMIT 5`, [likeOf(name.trim())])).rows;
  if (!rows.length) return { erro: `Ninguém ativo na equipe com o nome "${name}".` };
  const exact = rows.filter((u) => u.name.toLowerCase() === name.trim().toLowerCase());
  const u = exact.length === 1 ? exact[0] : rows.length === 1 ? rows[0] : null;
  if (!u) return { erro: `Mais de uma pessoa combina com "${name}": ${rows.map((x) => x.name).join(', ')}. Pergunte qual.` };
  if (!atLeast(a.role, 'manager') && u.id !== a.userId) return { erro: 'Vendedor só pode atribuir a si mesmo.' };
  return u as { id: string; name: string };
}

async function saveProposal(c: Client, a: TenantAuth, kind: string, summary: string, payload: Record<string, unknown>,
  columns: ActionCard['columns'], rows: ActionCard['rows']): Promise<Proposed> {
  const r = (await c.query(
    `INSERT INTO leverai_actions (tenant_id, user_id, kind, summary, payload) VALUES ($1, $2, $3, $4, $5) RETURNING id, expires_at`,
    [a.tenantId, a.userId, kind, summary.slice(0, 300), JSON.stringify({ ...payload, preview: { columns, rows } })],
  )).rows[0];
  await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'leverai.action_proposed', targetType: 'leverai_action', targetId: r.id, metadata: { kind, items: rows.length } });
  return new Proposed({ id: r.id, kind, title: summary.slice(0, 300), columns, rows, expiresAt: new Date(r.expires_at).toISOString(), status: 'pending' });
}

const LEAD_COLS = [{ key: 'lead', label: 'Lead' }, { key: 'empresa', label: 'Empresa' }, { key: 'etapa', label: 'Etapa atual' }, { key: 'responsavel', label: 'Responsável' }];
const leadRow = (l: PickedLead) => ({ lead: l.name, empresa: l.company, etapa: l.stage, responsavel: l.owner });

export const ACTION_TOOLS: AgentTool[] = [
  {
    tool: {
      name: 'propor_mover_leads',
      description: 'PROPÕE mover um ou mais leads para outra etapa do funil (inclui marcar como ganho/perdido, que são etapas). Não executa: a pessoa confirma no cartão. Etapa de perda exige motivo_perda.',
      input_schema: obj({ lead_ids: leadIdsSchema, filtro: leadFilterSchema, etapa_destino: { type: 'string' }, motivo_perda: { type: 'string' } }, ['etapa_destino']),
    },
    input: z.object({
      lead_ids: z.array(z.string().uuid()).max(MAX_ACTION_ITEMS).optional(), filtro: leadFilter.optional(),
      etapa_destino: z.string().trim().min(1).max(100), motivo_perda: z.string().trim().max(300).optional(),
    }),
    run: async (c, a, i) => {
      const leads = await pickLeads(c, a, i.lead_ids, i.filtro);
      if ('erro' in leads) return leads;
      const stage = await findStage(c, i.etapa_destino, leads);
      if ('erro' in stage) return stage;
      if (stage.kind === 'lost' && !i.motivo_perda) return { erro: `A etapa "${stage.name}" é de perda: pergunte o motivo da perda antes de propor.` };
      const todo = leads.filter((l) => l.stage_id !== stage.id);
      if (!todo.length) return { erro: `Esses leads já estão na etapa "${stage.name}". Nada a fazer.` };
      const summary = `Mover ${todo.length} lead(s) para "${stage.name}"${stage.kind === 'lost' ? ` (motivo: ${i.motivo_perda})` : ''}`;
      return saveProposal(c, a, 'move_leads', summary,
        { stageId: stage.id, stageName: stage.name, lostReason: stage.kind === 'lost' ? i.motivo_perda : null, leads: todo.map((l) => ({ id: l.id, name: l.name })) },
        LEAD_COLS, todo.map(leadRow));
    },
  },
  {
    tool: {
      name: 'propor_criar_atividades',
      description: 'PROPÕE criar uma tarefa/ligação/reunião/e-mail/nota/visita. Com lead_ids ou filtro cria uma para cada lead; sem eles, cria uma só, sem lead. prazo: AAAA-MM-DD ou AAAA-MM-DDTHH:MM (horário de São Paulo). responsavel: nome (padrão: quem pediu). Não executa: a pessoa confirma no cartão.',
      input_schema: obj({
        lead_ids: leadIdsSchema, filtro: leadFilterSchema, tipo: { type: 'string', enum: ['task', 'call', 'meeting', 'email', 'note', 'visit'] },
        titulo: { type: 'string' }, notas: { type: 'string' }, prazo: { type: 'string' }, responsavel: { type: 'string' },
      }, ['tipo', 'titulo']),
    },
    input: z.object({
      lead_ids: z.array(z.string().uuid()).max(MAX_ACTION_ITEMS).optional(), filtro: leadFilter.optional(),
      tipo: z.enum(['task', 'call', 'meeting', 'email', 'note', 'visit']), titulo: z.string().trim().min(1).max(200),
      notas: z.string().trim().max(5000).optional(), prazo: dueSchema.optional(), responsavel: z.string().trim().max(100).optional(),
    }),
    run: async (c, a, i) => {
      const anyTarget = !!i.lead_ids?.length || (!!i.filtro && Object.values(i.filtro).some((v) => v !== undefined));
      const leads = anyTarget ? await pickLeads(c, a, i.lead_ids, i.filtro) : [];
      if ('erro' in leads) return leads;
      const who = i.responsavel ? await findUser(c, a, i.responsavel) : { id: a.userId, name: a.name };
      if ('erro' in who) return who;
      const n = Math.max(leads.length, 1);
      const due = i.prazo ? ` para ${dmyHm(i.prazo)}` : '';
      const summary = `Criar ${n} ${TYPE_PT[i.tipo]}(s) "${i.titulo}"${due}${who.id !== a.userId ? ` para ${who.name}` : ''}`;
      const cols = leads.length
        ? [{ key: 'lead', label: 'Lead' }, { key: 'empresa', label: 'Empresa' }, { key: 'responsavel', label: 'Responsável pela atividade' }, { key: 'prazo', label: 'Prazo' }]
        : [{ key: 'titulo', label: 'Atividade' }, { key: 'responsavel', label: 'Responsável' }, { key: 'prazo', label: 'Prazo' }];
      const rows = leads.length
        ? leads.map((l) => ({ lead: l.name, empresa: l.company, responsavel: who.name, prazo: dmyHm(i.prazo) ?? 'sem prazo' }))
        : [{ titulo: i.titulo, responsavel: who.name, prazo: dmyHm(i.prazo) ?? 'sem prazo' }];
      return saveProposal(c, a, 'create_activities', summary,
        { type: i.tipo, title: i.titulo, notes: i.notas ?? null, dueAt: i.prazo ?? null, assignedTo: who.id, leads: leads.map((l) => ({ id: l.id, name: l.name })) },
        cols, rows);
    },
  },
  {
    tool: {
      name: 'propor_atualizar_lead',
      description: 'PROPÕE alterar um lead: valor (em reais), previsao_fechamento (AAAA-MM-DD) e/ou responsavel (nome). Não executa: a pessoa confirma no cartão.',
      input_schema: obj({ lead_id: { type: 'string' }, valor: { type: 'number', minimum: 0 }, previsao_fechamento: { type: 'string' }, responsavel: { type: 'string' } }, ['lead_id']),
    },
    input: z.object({
      lead_id: z.string().uuid(), valor: z.number().min(0).max(1e11).optional(),
      previsao_fechamento: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), responsavel: z.string().trim().max(100).optional(),
    }),
    run: async (c, a, i) => {
      if (i.valor === undefined && !i.previsao_fechamento && !i.responsavel) return { erro: 'Diga o que mudar: valor, previsão de fechamento ou responsável.' };
      const picked = await pickLeads(c, a, [i.lead_id], undefined);
      if ('erro' in picked) return picked;
      const lead = (await c.query(`SELECT l.id, l.name, l.value_cents, l.expected_close_date, u.name AS owner FROM leads l LEFT JOIN users u ON u.id = l.owner_id WHERE l.id = $1`, [i.lead_id])).rows[0];
      const changes: Record<string, unknown> = {};
      const rows: ActionCard['rows'] = [];
      if (i.valor !== undefined) {
        changes.valueCents = Math.round(i.valor * 100);
        rows.push({ campo: 'Valor', antes: brl(lead.value_cents), depois: brl(changes.valueCents) });
      }
      if (i.previsao_fechamento) {
        changes.expectedCloseDate = i.previsao_fechamento;
        rows.push({ campo: 'Previsão de fechamento', antes: dmy(lead.expected_close_date) ?? '—', depois: dmy(i.previsao_fechamento) });
      }
      if (i.responsavel) {
        const who = await findUser(c, a, i.responsavel);
        if ('erro' in who) return who;
        changes.ownerId = who.id;
        rows.push({ campo: 'Responsável', antes: lead.owner ?? '—', depois: who.name });
      }
      return saveProposal(c, a, 'update_lead', `Atualizar o lead "${lead.name}"`, { leadId: lead.id, leadName: lead.name, changes },
        [{ key: 'campo', label: 'Campo' }, { key: 'antes', label: 'Antes' }, { key: 'depois', label: 'Depois' }], rows);
    },
  },
  {
    tool: {
      name: 'propor_concluir_atividades',
      description: 'PROPÕE marcar atividades pendentes como feitas (ids vindos da ferramenta agenda). Não executa: a pessoa confirma no cartão.',
      input_schema: obj({ atividade_ids: { type: 'array', items: { type: 'string' }, maxItems: MAX_ACTION_ITEMS } }, ['atividade_ids']),
    },
    input: z.object({ atividade_ids: z.array(z.string().uuid()).min(1).max(MAX_ACTION_ITEMS) }),
    run: async (c, a, i) => {
      const mgr = atLeast(a.role, 'manager');
      const r = (await c.query(
        `SELECT act.id, act.title, act.due_at, l.name AS lead FROM activities act LEFT JOIN leads l ON l.id = act.lead_id
          WHERE act.id = ANY($1) AND act.done_at IS NULL AND ($2::boolean OR act.assigned_to = $3 OR act.created_by = $3)
          ORDER BY act.due_at NULLS LAST`, [i.atividade_ids, mgr, a.userId])).rows;
      if (!r.length) return { erro: 'Nenhuma atividade pendente sua com esses ids.' };
      return saveProposal(c, a, 'complete_activities', `Concluir ${r.length} atividade(s)`, { activities: r.map((x) => ({ id: x.id, title: x.title })) },
        [{ key: 'atividade', label: 'Atividade' }, { key: 'lead', label: 'Lead' }, { key: 'prazo', label: 'Prazo' }],
        r.map((x) => ({ atividade: x.title, lead: x.lead, prazo: dmyHm(x.due_at) })));
    },
  },
];

// ---------------------------------------------------------------------------
// Execução (só pelo clique em Confirmar)
// ---------------------------------------------------------------------------
interface ExecResult { ok: number; falhas: { item: string; motivo: string }[] }

/** Cada item num SAVEPOINT: um lead que falhar (ex.: mudou de dono) não desfaz os outros. */
async function each<T>(c: Client, items: T[], name: (t: T) => string, fn: (t: T) => Promise<unknown>): Promise<ExecResult> {
  const res: ExecResult = { ok: 0, falhas: [] };
  for (const it of items) {
    await c.query('SAVEPOINT leverai_item');
    try {
      await fn(it);
      await c.query('RELEASE SAVEPOINT leverai_item');
      res.ok++;
    } catch (e) {
      await c.query('ROLLBACK TO SAVEPOINT leverai_item');
      res.falhas.push({ item: name(it), motivo: e instanceof AppError ? e.message : 'Falha inesperada' });
    }
  }
  return res;
}

async function execute(c: Client, a: TenantAuth, kind: string, p: any): Promise<ExecResult> {
  const nm = (x: { name?: string; title?: string }) => x.name ?? x.title ?? '';
  switch (kind) {
    case 'move_leads':
      return each(c, p.leads, nm, (l: any) => moveLead(c, a, l.id, p.stageId, p.lostReason));
    case 'create_activities': {
      const base = { type: p.type, title: p.title, notes: p.notes, dueAt: p.dueAt, assignedTo: p.assignedTo, meetingUrl: null, customerId: null };
      const targets = p.leads.length ? p.leads : [{ id: null, name: p.title }];
      return each(c, targets, nm, (l: any) => createActivity(c, a, { ...base, leadId: l.id }));
    }
    case 'update_lead':
      return each(c, [{ id: p.leadId, name: p.leadName }], nm, (l) => updateLead(c, a, l.id, p.changes));
    case 'complete_activities':
      return each(c, p.activities, nm, (x: any) => completeActivity(c, a, x.id));
    default:
      throw unprocessable('Ação desconhecida', 'unknown_action');
  }
}

export async function leverAiActionRoutes(app: FastifyInstance, deps: Deps) {
  const pre = { preHandler: featureGuard(deps, 'leverai') };

  app.post('/leverai/actions/:id/confirm', pre, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    return deps.db.withAuth(a, async (c) => {
      // Linha travada: dois cliques simultâneos executam uma vez só; o segundo recebe o mesmo resultado
      const act = (await c.query(`SELECT *, expires_at < now() AS expired FROM leverai_actions WHERE id = $1 FOR UPDATE`, [id])).rows[0];
      if (!act) throw notFound('Proposta não encontrada');
      if (act.status === 'done') return { status: 'done', result: act.result };
      if (act.status === 'cancelled') throw conflict('Esta proposta foi cancelada. Peça de novo ao LeverAI.', 'action_cancelled');
      if (act.expired) throw unprocessable('Esta proposta venceu (30 minutos). Peça de novo ao LeverAI para conferir os dados atuais.', 'action_expired');
      const result = await execute(c, a, act.kind, act.payload);
      await c.query(`UPDATE leverai_actions SET status = 'done', result = $2, decided_at = now() WHERE id = $1`, [id, JSON.stringify(result)]);
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'leverai.action_executed', targetType: 'leverai_action', targetId: id,
        ip: req.ip, metadata: { kind: act.kind, ok: result.ok, failed: result.falhas.length } });
      return { status: 'done', result };
    });
  });

  app.post('/leverai/actions/:id/cancel', pre, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    return deps.db.withAuth(a, async (c) => {
      const act = (await c.query(`SELECT status FROM leverai_actions WHERE id = $1 FOR UPDATE`, [id])).rows[0];
      if (!act) throw notFound('Proposta não encontrada');
      if (act.status === 'done') throw conflict('Esta proposta já foi executada.', 'action_done');
      if (act.status === 'pending') await c.query(`UPDATE leverai_actions SET status = 'cancelled', decided_at = now() WHERE id = $1`, [id]);
      return { status: 'cancelled' };
    });
  });
}
