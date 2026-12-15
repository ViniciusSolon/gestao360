import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import type { Client } from '../db/db.js';
import { authOf, type TenantAuth } from '../auth/guards.js';
import { atLeast } from '../auth/roles.js';
import { AppError, conflict, notFound, unprocessable } from '../lib/errors.js';
import { audit } from '../lib/limits.js';
import { featureGuard, idParam, params } from './common.js';
import { loadVisibleLead, moveLead, updateLead } from './leads.js';
import { takeIfUnassigned } from './whatsapp.js';
import { completeActivity, createActivity } from './activities.js';
import type { AiTool } from '../ai/model.js';
import { enqueue } from '../jobs/queue.js';
import { normalizeBrPhone } from '../lib/phone.js';
import { fill, varsFor } from '../messaging/render.js';
import { newToken } from '../messaging/email-inbox.js';
import { newMessageId } from '../messaging/mailbox.js';
import { loadAttendanceSettings, senderFor } from '../lib/attendance.js';
import { requireChannelKey } from './channels.js';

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
  /** Prévia da mensagem (envios), já com as variáveis do primeiro lead */
  message?: { label: string; text: string };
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
  sem_resposta_ha_dias: z.number().int().min(1).max(3650).optional(),
}).strict();
type LeadFilter = z.infer<typeof leadFilter>;
const leadFilterSchema = {
  type: 'object', additionalProperties: false,
  description: 'Seleciona os leads por filtro (use quando a pessoa descreve um grupo, ex.: "parados há 30 dias na etapa Contato").',
  properties: {
    texto: { type: 'string', description: 'nome ou empresa' }, etapa: { type: 'string', description: 'etapa atual' },
    situacao: { type: 'string', enum: ['open', 'won', 'lost'] }, responsavel: { type: 'string' },
    parados_ha_dias: { type: 'integer', minimum: 1, description: 'sem movimento há pelo menos N dias' },
    sem_resposta_ha_dias: { type: 'integer', minimum: 1, description: 'o lead não mandou mensagem (WhatsApp ou e-mail) há pelo menos N dias; inclui quem nunca respondeu' },
  },
};
const leadIdsSchema = { type: 'array', items: { type: 'string' }, maxItems: MAX_ACTION_ITEMS, description: 'ids vindos de buscar_leads' };

interface PickedLead {
  id: string; name: string; company: string | null; stage: string | null; stage_id: string; pipeline_id: string | null; owner: string | null;
  phone: string | null; email: string | null;
}

/**
 * Leads alvo de uma proposta, pela sessão da pessoa. Vendedor: só os leads em que ele é o
 * responsável (o banco já garante isso pela migration 018; a condição aqui repete a regra).
 */
async function pickLeads(c: Client, a: TenantAuth, ids: string[] | undefined, f: LeadFilter | undefined): Promise<PickedLead[] | { erro: string }> {
  const hasFilter = !!f && Object.values(f).some((v) => v !== undefined && v !== '');
  if (!ids?.length && !hasFilter) return { erro: 'Diga quais leads: passe lead_ids (de buscar_leads) ou um filtro.' };
  const r = (await c.query(
    `SELECT * FROM (
       SELECT l.id, l.name, l.company, l.stage_id, s.name AS stage, s.pipeline_id, u.name AS owner, l.owner_id, l.status, l.phone, l.email,
              greatest(l.updated_at, (SELECT max(e.created_at) FROM lead_events e WHERE e.lead_id = l.id)) AS last_move,
              -- última mensagem RECEBIDA do lead (WhatsApp ou e-mail), pela conversa ligada a ele ou pelo mesmo número/e-mail
              greatest(
                (SELECT max(w.last_inbound_at) FROM wa_conversations w
                  WHERE w.lead_id = l.id OR (l.phone IS NOT NULL AND w.phone IN (regexp_replace(l.phone, '[^0-9]', '', 'g'), '55' || regexp_replace(l.phone, '[^0-9]', '', 'g')))),
                (SELECT max(ec.last_inbound_at) FROM email_conversations ec WHERE ec.lead_id = l.id OR ec.email = lower(l.email))) AS last_reply
         FROM leads l LEFT JOIN pipeline_stages s ON s.id = l.stage_id LEFT JOIN users u ON u.id = l.owner_id
        WHERE ($1::uuid[] IS NULL OR l.id = ANY($1))
          AND ($2::text IS NULL OR l.name ILIKE $2 OR l.company ILIKE $2)
          AND ($3::text IS NULL OR s.name ILIKE $3)
          AND ($4::text IS NULL OR l.status = $4)
          AND ($5::text IS NULL OR u.name ILIKE $5)
          AND ($7::uuid IS NULL OR l.owner_id = $7)) x
      WHERE ($6::int IS NULL OR x.last_move < now() - make_interval(days => $6))
        AND ($8::int IS NULL OR x.last_reply IS NULL OR x.last_reply < now() - make_interval(days => $8))
      ORDER BY x.name LIMIT ${MAX_ACTION_ITEMS + 1}`,
    [ids?.length ? ids : null, likeOf(f?.texto), likeOf(f?.etapa), f?.situacao ?? null, likeOf(f?.responsavel), f?.parados_ha_dias ?? null,
      atLeast(a.role, 'manager') ? null : a.userId, f?.sem_resposta_ha_dias ?? null],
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
  columns: ActionCard['columns'], rows: ActionCard['rows'], message?: ActionCard['message']): Promise<Proposed> {
  const r = (await c.query(
    `INSERT INTO leverai_actions (tenant_id, user_id, kind, summary, payload) VALUES ($1, $2, $3, $4, $5) RETURNING id, expires_at`,
    [a.tenantId, a.userId, kind, summary.slice(0, 300), JSON.stringify({ ...payload, preview: { columns, rows, message } })],
  )).rows[0];
  await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'leverai.action_proposed', targetType: 'leverai_action', targetId: r.id, metadata: { kind, items: rows.length } });
  return new Proposed({ id: r.id, kind, title: summary.slice(0, 300), columns, rows, expiresAt: new Date(r.expires_at).toISOString(), status: 'pending', ...(message ? { message } : {}) });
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
  {
    tool: {
      name: 'modelos_whatsapp',
      description: 'Modelos (templates) de WhatsApp que a empresa já usou, com a última data de uso. Use para sugerir um modelo quando a pessoa não disser qual.',
      input_schema: obj({}),
    },
    input: z.object({}),
    run: async (c) => {
      const r = (await c.query(
        `SELECT template, max(at) AS last FROM (
           SELECT m.template, m.created_at AS at FROM wa_messages m WHERE m.direction = 'out' AND m.template IS NOT NULL
           UNION ALL SELECT k.content->>'template', k.created_at FROM campaigns k WHERE k.channel = 'whatsapp' AND k.content ? 'template') x
          WHERE template IS NOT NULL GROUP BY template ORDER BY max(at) DESC LIMIT 30`)).rows;
      const connected = !!(await c.query(`SELECT 1 FROM tenant_channels WHERE channel = 'whatsapp'`)).rowCount;
      return { whatsapp_conectado: connected, modelos: r.map((x) => ({ nome: x.template, ultimo_uso: dmy(x.last) })),
        aviso: r.length ? undefined : 'Nenhum modelo usado ainda: pergunte o nome exato do modelo aprovado na Meta.' };
    },
  },
  {
    tool: {
      name: 'propor_whatsapp',
      description: 'PROPÕE enviar WhatsApp pelo número da empresa para um ou mais leads (lead_ids ou filtro; com filtro, só leads em aberto, salvo se disser a situacao). Duas formas: modelo = template aprovado na Meta (obrigatório para quem não mandou mensagem nas últimas 24 h; parametros preenchem {{1}}, {{2}}… do modelo, na ordem) OU texto = texto livre (só chega a quem mandou mensagem nas últimas 24 h). Personalize com {{primeiro_nome}}, {{nome}} e {{empresa}}: o sistema preenche. Você nunca vê telefones. Não executa: a pessoa confirma no cartão.',
      input_schema: obj({
        lead_ids: leadIdsSchema, filtro: leadFilterSchema, modelo: { type: 'string' }, idioma: { type: 'string', description: 'ex.: pt_BR (padrão: o do canal)' },
        parametros: { type: 'array', items: { type: 'string' }, maxItems: 10 }, texto: { type: 'string' },
      }),
    },
    input: z.object({
      lead_ids: z.array(z.string().uuid()).max(MAX_ACTION_ITEMS).optional(), filtro: leadFilter.optional(),
      modelo: z.string().trim().regex(/^[a-z0-9_]{1,512}$/, 'Nome do modelo: letras minúsculas, números e _ (como está na Meta)').optional(),
      idioma: z.string().trim().regex(/^[a-z]{2,3}(_[A-Z]{2})?$/, 'Idioma no formato pt_BR').optional(),
      parametros: z.array(z.string().trim().min(1).max(1024)).max(10).default([]),
      texto: z.string().trim().min(1).max(4096).optional(),
    }).refine((i) => !!i.modelo !== !!i.texto, 'Informe modelo OU texto (um dos dois)'),
    run: async (c, a, i) => {
      if (!(await c.query(`SELECT 1 FROM tenant_channels WHERE channel = 'whatsapp'`)).rowCount) return { erro: 'O WhatsApp da empresa não está conectado (Marketing › Canais).' };
      const leads = await pickLeads(c, a, i.lead_ids, i.filtro && !i.filtro.situacao ? { ...i.filtro, situacao: 'open' } : i.filtro);
      if ('erro' in leads) return leads;
      const phones = leads.map((l) => normalizeBrPhone(l.phone)).filter((x): x is string => !!x);
      const opted = new Set((await c.query(`SELECT address FROM contact_opt_outs WHERE channel = 'whatsapp' AND address = ANY($1)`, [phones])).rows.map((r) => r.address));
      const windowOpen = new Set((await c.query(
        `SELECT phone FROM wa_conversations WHERE phone = ANY($1) AND last_inbound_at > now() - interval '24 hours'`, [phones])).rows.map((r) => r.phone));
      const seen = new Set<string>();
      const rows: ActionCard['rows'] = [];
      const targets: PickedLead[] = [];
      for (const l of leads) {
        const ph = normalizeBrPhone(l.phone);
        let why: string | null = null;
        if (!ph) why = 'sem celular válido';
        else if (opted.has(ph)) why = 'pediu para não receber';
        else if (seen.has(ph)) why = 'número repetido';
        else if (i.texto && !windowOpen.has(ph)) why = 'fora da janela de 24 h (só modelo)';
        if (ph) seen.add(ph);
        if (!why) targets.push(l);
        rows.push({ lead: l.name, empresa: l.company, whatsapp: ph ? `+${ph}` : null, envio: why ?? 'vai receber' });
      }
      if (!targets.length) {
        return { erro: `Nenhum dos ${leads.length} lead(s) pode receber esta mensagem${i.texto ? ' (texto livre só chega a quem falou com a empresa nas últimas 24 h; use um modelo aprovado)' : ''}. Motivos: ${[...new Set(rows.map((r) => r.envio))].join(', ')}.` };
      }
      const v = varsFor(targets[0]);
      const params = (i.parametros as string[]).map((x) => fill(x, v));
      const message = i.texto
        ? { label: `Prévia (para ${targets[0].name})`, text: fill(i.texto, v) }
        : { label: `Prévia (para ${targets[0].name})`, text: `Modelo "${i.modelo}"${params.length ? ` com: ${params.join(' · ')}` : ''}` };
      const skipped = leads.length - targets.length;
      const summary = `Enviar WhatsApp${i.modelo ? ` (modelo "${i.modelo}")` : ''} para ${targets.length} lead(s)${skipped ? ` · ${skipped} fora` : ''}`;
      return saveProposal(c, a, 'send_whatsapp', summary,
        { template: i.modelo ?? null, language: i.idioma ?? null, params: i.parametros, text: i.texto ?? null, leads: targets.map((l) => ({ id: l.id, name: l.name })) },
        [{ key: 'lead', label: 'Lead' }, { key: 'empresa', label: 'Empresa' }, { key: 'whatsapp', label: 'WhatsApp' }, { key: 'envio', label: 'Envio' }], rows, message);
    },
  },
  {
    tool: {
      name: 'propor_email',
      description: 'PROPÕE enviar um e-mail para um ou mais leads (lead_ids ou filtro; com filtro, só leads em aberto, salvo se disser a situacao). Sai pela caixa de e-mail da própria pessoa (se conectada) ou pelo e-mail da empresa, e entra na conversa do lead no Atendimento. Personalize com {{primeiro_nome}}, {{nome}} e {{empresa}}. Escreva assunto e texto prontos, em português, curtos e cordiais. Você nunca vê os e-mails dos leads. Não executa: a pessoa confirma no cartão.',
      input_schema: obj({ lead_ids: leadIdsSchema, filtro: leadFilterSchema, assunto: { type: 'string' }, texto: { type: 'string' } }, ['assunto', 'texto']),
    },
    input: z.object({
      lead_ids: z.array(z.string().uuid()).max(MAX_ACTION_ITEMS).optional(), filtro: leadFilter.optional(),
      assunto: z.string().trim().min(1).max(200).refine((x) => !/[\r\n]/.test(x), 'Assunto em uma linha'),
      texto: z.string().trim().min(1).max(20000),
    }),
    run: async (c, a, i) => {
      const sender = await emailSender(c, a);
      if ('erro' in sender) return sender;
      const leads = await pickLeads(c, a, i.lead_ids, i.filtro && !i.filtro.situacao ? { ...i.filtro, situacao: 'open' } : i.filtro);
      if ('erro' in leads) return leads;
      const emails = leads.map((l) => emailOf(l.email)).filter((x): x is string => !!x);
      const opted = new Set((await c.query(`SELECT address FROM contact_opt_outs WHERE channel = 'email' AND address = ANY($1)`, [emails])).rows.map((r) => r.address));
      const seen = new Set<string>();
      const rows: ActionCard['rows'] = [];
      const targets: PickedLead[] = [];
      for (const l of leads) {
        const em = emailOf(l.email);
        let why: string | null = null;
        if (!em) why = 'sem e-mail válido';
        else if (opted.has(em)) why = 'pediu para não receber';
        else if (seen.has(em)) why = 'e-mail repetido';
        if (em) seen.add(em);
        if (!why) targets.push(l);
        rows.push({ lead: l.name, empresa: l.company, email: em, envio: why ?? 'vai receber' });
      }
      if (!targets.length) return { erro: `Nenhum dos ${leads.length} lead(s) pode receber o e-mail. Motivos: ${[...new Set(rows.map((r) => r.envio))].join(', ')}.` };
      const v = varsFor(targets[0]);
      const skipped = leads.length - targets.length;
      return saveProposal(c, a, 'send_email', `Enviar e-mail "${i.assunto}" para ${targets.length} lead(s)${skipped ? ` · ${skipped} fora` : ''}`,
        { subject: i.assunto, text: i.texto, leads: targets.map((l) => ({ id: l.id, name: l.name })) },
        [{ key: 'lead', label: 'Lead' }, { key: 'empresa', label: 'Empresa' }, { key: 'email', label: 'E-mail' }, { key: 'envio', label: 'Envio' }], rows,
        { label: `Prévia (para ${targets[0].name}) · de ${sender.label}`, text: `Assunto: ${oneLine(fill(i.assunto, v))}\n\n${fill(i.texto, v)}` });
    },
  },
];

const EMAIL_RE = /^[^@\s<>"]+@[^@\s<>"]+\.[^@\s<>"]+$/;
const emailOf = (e: string | null) => { const x = String(e ?? '').trim().toLowerCase(); return EMAIL_RE.test(x) && x.length <= 254 ? x : null; };
const oneLine = (x: string) => x.replace(/[\r\n]+/g, ' ').trim().slice(0, 200);

/** Por onde o e-mail sai: caixa do próprio vendedor (Meu e-mail) ou o e-mail da empresa (mesma regra do Atendimento). */
async function emailSender(c: Client, a: TenantAuth): Promise<{ erro: string } | { email: string; name: string; mailboxId: string | null; label: string }> {
  const mb = (await c.query(`SELECT id, email, display_name FROM user_mailboxes WHERE kind = 'seller' AND user_id = $1`, [a.userId])).rows[0];
  if (mb) return { email: mb.email, name: mb.display_name, mailboxId: mb.id, label: mb.email };
  const ch = (await c.query(`SELECT settings FROM tenant_channels WHERE channel = 'email'`)).rows[0];
  if (!ch?.settings?.fromEmail) return { erro: 'Nenhum e-mail conectado: conecte o seu em "Meu e-mail" ou o da empresa em Marketing › Canais.' };
  const me = (await c.query('SELECT name, email FROM users WHERE id = $1', [a.userId])).rows[0] ?? null;
  const s = senderFor({ fromEmail: ch.settings.fromEmail, fromName: ch.settings.fromName ?? '' }, me, (await loadAttendanceSettings(c, a.tenantId)).emailPerSeller);
  return { email: s.fromEmail, name: s.fromName, mailboxId: null, label: s.fromEmail };
}

/** Mensagens que a pessoa já mandou pelo LeverAI nas últimas 24 h (limite por pessoa). */
async function messagesLast24h(c: Client, a: TenantAuth) {
  return Number((await c.query(
    `SELECT coalesce(sum((result->>'ok')::int), 0) AS n FROM leverai_actions
      WHERE user_id = $1 AND kind IN ('send_whatsapp','send_email') AND status = 'done' AND decided_at > now() - interval '24 hours'`, [a.userId])).rows[0].n);
}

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

async function execute(deps: Deps, c: Client, a: TenantAuth, kind: string, p: any): Promise<ExecResult> {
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
    case 'send_whatsapp':
    case 'send_email': {
      requireChannelKey(deps);
      const used = await messagesLast24h(c, a);
      const cap = deps.config.LEVERAI_MSG_PER_USER_DAY;
      if (used + p.leads.length > cap) {
        throw unprocessable(`Limite de ${cap} mensagens por pessoa em 24 h pelo LeverAI (já foram ${used}). Reduza a lista ou tente amanhã.`, 'message_limit');
      }
      return kind === 'send_whatsapp' ? queueWhatsApp(c, a, p) : queueEmail(c, a, p);
    }
    default:
      throw unprocessable('Ação desconhecida', 'unknown_action');
  }
}

/**
 * Envio: cada mensagem entra na conversa do lead no Atendimento como "enviando" e vai para a
 * fila (o worker manda pelo provedor). Tudo na transação da confirmação: se ela não comitar,
 * nada entra na fila.
 */
async function queueWhatsApp(c: Client, a: TenantAuth, p: any): Promise<ExecResult> {
  if (!(await c.query(`SELECT 1 FROM tenant_channels WHERE channel = 'whatsapp'`)).rowCount) throw unprocessable('O WhatsApp da empresa não está conectado (Marketing › Canais).', 'channel_not_configured');
  return each(c, p.leads, (l: any) => l.name, async (l: any) => {
    const lead = await loadVisibleLead(c, a, l.id);
    const phone = normalizeBrPhone(lead.phone);
    if (!phone) throw unprocessable('Sem celular válido');
    if ((await c.query(`SELECT 1 FROM contact_opt_outs WHERE channel = 'whatsapp' AND address = $1`, [phone])).rowCount) throw unprocessable('Pediu para não receber mensagens');
    const assignee = a.role === 'seller' ? a.userId : (lead.owner_id ?? a.userId);
    await c.query(
      `INSERT INTO wa_conversations (tenant_id, phone, contact_name, lead_id, assigned_to) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (tenant_id, phone) DO NOTHING`,
      [a.tenantId, phone, String(lead.name).slice(0, 120), lead.id, assignee]);
    const conv = (await c.query(`SELECT id, assigned_to, last_inbound_at FROM wa_conversations WHERE tenant_id = $1 AND phone = $2`, [a.tenantId, phone])).rows[0];
    if (!conv) throw conflict('A conversa de WhatsApp deste contato está com outro vendedor');
    await takeIfUnassigned(c, a, conv);
    if (p.text && !(conv.last_inbound_at && Date.now() - new Date(conv.last_inbound_at).getTime() < 24 * 3600 * 1000)) {
      throw unprocessable('Fora da janela de 24 h: só dá para enviar um modelo aprovado');
    }
    const v = varsFor(lead);
    const params = (p.params ?? []).map((x: string) => fill(x, v).slice(0, 1024));
    const body = p.text ? fill(p.text, v).slice(0, 4096) : (params.length ? params.join(' · ').slice(0, 4096) : null);
    const msg = (await c.query(
      `INSERT INTO wa_messages (tenant_id, conversation_id, direction, type, body, template, status, sent_by)
       VALUES ($1, $2, 'out', $3, $4, $5, 'sending', $6) RETURNING id, created_at`,
      [a.tenantId, conv.id, p.text ? 'text' : 'template', body, p.text ? null : p.template, a.userId])).rows[0];
    await c.query(`UPDATE wa_conversations SET last_outbound_at = $2, last_message_at = $2, last_message_preview = $3 WHERE id = $1`,
      [conv.id, msg.created_at, (body ?? `Modelo: ${p.template}`).slice(0, 200)]);
    await enqueue(c, { type: 'leverai.whatsapp', tenantId: a.tenantId, payload: { messageId: String(msg.id), params, language: p.language }, dedupeKey: `leverai-wa:${msg.id}` });
  });
}

async function queueEmail(c: Client, a: TenantAuth, p: any): Promise<ExecResult> {
  const sender = await emailSender(c, a);
  if ('erro' in sender) throw unprocessable(sender.erro, 'channel_not_configured');
  return each(c, p.leads, (l: any) => l.name, async (l: any) => {
    const lead = await loadVisibleLead(c, a, l.id);
    const email = emailOf(lead.email);
    if (!email) throw unprocessable('Sem e-mail válido');
    if ((await c.query(`SELECT 1 FROM contact_opt_outs WHERE channel = 'email' AND address = $1`, [email])).rowCount) throw unprocessable('Pediu para não receber e-mails');
    const assignee = a.role === 'seller' ? a.userId : (lead.owner_id ?? a.userId);
    await c.query(
      `INSERT INTO email_conversations (tenant_id, email, contact_name, reply_token, lead_id, assigned_to)
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (tenant_id, email) DO NOTHING`,
      [a.tenantId, email, String(lead.name).slice(0, 120), newToken(), lead.id, assignee]);
    const conv = (await c.query(`SELECT id, lead_id FROM email_conversations WHERE tenant_id = $1 AND email = $2`, [a.tenantId, email])).rows[0];
    if (!conv) throw conflict('A conversa com este e-mail está com outro vendedor');
    if (!conv.lead_id) await c.query('UPDATE email_conversations SET lead_id = $2 WHERE id = $1', [conv.id, lead.id]);
    const v = varsFor(lead);
    const subject = oneLine(fill(p.subject, v));
    const text = fill(p.text, v);
    const msg = (await c.query(
      `INSERT INTO email_messages (tenant_id, conversation_id, direction, from_email, from_name, to_emails, subject, body_text, status, sent_by, mailbox_id, message_id)
       VALUES ($1, $2, 'out', $3, $4, $5, $6, $7, 'sending', $8, $9, $10) RETURNING id, created_at`,
      [a.tenantId, conv.id, sender.email, sender.name?.slice(0, 120) || null, [email], subject, text, a.userId, sender.mailboxId,
        sender.mailboxId ? newMessageId(sender.email) : null])).rows[0];
    await c.query(
      `UPDATE email_conversations SET last_outbound_at = $2, last_message_at = $2, last_message_preview = $3, last_subject = $4 WHERE id = $1`,
      [conv.id, msg.created_at, text.split('\n').find((x) => x.trim())?.trim().slice(0, 200) ?? subject, subject]);
    await enqueue(c, { type: 'leverai.email', tenantId: a.tenantId, payload: { messageId: String(msg.id) }, dedupeKey: `leverai-email:${msg.id}` });
  });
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
      const result = await execute(deps, c, a, act.kind, act.payload);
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
