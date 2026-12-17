import { z } from 'zod';

/**
 * Formato do fluxo de uma automação (migration 041). O fluxo é um grafo: blocos (nodes) e
 * ligações (edges) de uma saída (sourceHandle) de um bloco para a entrada de outro.
 * Cada saída leva a no máximo um bloco (a primeira ligação vale).
 *
 * Blocos que o servidor executa: trigger (gatilho), condition, action, message, wait, random.
 */
export const MAX_NODES = 80;
export const MAX_EDGES = 160;

const uuid = z.string().uuid();
const uuids = z.array(uuid).max(50);
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const days = z.array(z.number().int().min(0).max(6)).max(7);

export const TRIGGER_KINDS = [
  'lead_created', 'stage_changed', 'lead_won', 'lead_lost', 'tag_added', 'tag_removed',
  'activity_done', 'proposal_created', 'proposal_accepted', 'message_received', 'manual',
] as const;
export type TriggerKind = (typeof TRIGGER_KINDS)[number];

/** Tipo de evento (lead_events.type ou 'wa_in') que cada gatilho escuta. */
export const TRIGGER_EVENTS: Record<TriggerKind, string[]> = {
  lead_created: ['created'],
  stage_changed: ['stage_changed'],
  lead_won: ['stage_changed'],
  lead_lost: ['stage_changed'],
  tag_added: ['tags_changed'],
  tag_removed: ['tags_changed'],
  activity_done: ['activity_done'],
  proposal_created: ['proposal_created'],
  proposal_accepted: ['proposal_accepted'],
  message_received: ['wa_in'],
  manual: [],
};

const triggerData = z.object({
  kind: z.enum(TRIGGER_KINDS),
  stageIds: uuids.optional(),
  tagIds: uuids.optional(),
  /** Mensagem recebida: só a primeira mensagem do contato (primeiro contato) */
  firstOnly: z.boolean().optional(),
});

export const FIELDS = ['name', 'company', 'email', 'phone', 'channel', 'campaign', 'value', 'notes', 'instagram'] as const;
const rule = z.discriminatedUnion('type', [
  z.object({ type: z.literal('has_tag'), tagIds: uuids.min(1) }),
  z.object({ type: z.literal('not_has_tag'), tagIds: uuids.min(1) }),
  z.object({ type: z.literal('in_stage'), stageIds: uuids.min(1) }),
  z.object({ type: z.literal('status'), status: z.enum(['open', 'won', 'lost']) }),
  z.object({ type: z.literal('has_owner'), value: z.boolean() }),
  z.object({ type: z.literal('owner_is'), userIds: uuids.min(1) }),
  z.object({
    type: z.literal('field'),
    field: z.enum(FIELDS),
    op: z.enum(['equals', 'contains', 'any_of', 'has_value', 'empty', 'between', 'gt', 'lt']),
    value: z.string().max(500).optional(),
    value2: z.string().max(100).optional(),
  }),
  z.object({ type: z.literal('time_window'), days: days.min(1), from: hhmm, to: hhmm }),
  z.object({ type: z.literal('wa_window_open') }),
  z.object({ type: z.literal('has_conversation') }),
]);
export type Rule = z.infer<typeof rule>;
const conditionData = z.object({ mode: z.enum(['all', 'any']).default('all'), rules: z.array(rule).max(20).default([]) });

const action = z.discriminatedUnion('type', [
  z.object({ type: z.literal('add_tags'), tagIds: uuids.min(1) }),
  z.object({ type: z.literal('remove_tags'), tagIds: uuids.min(1) }),
  z.object({ type: z.literal('move_stage'), stageId: uuid, lostReason: z.string().trim().max(300).optional() }),
  z.object({ type: z.literal('assign_owner'), userId: uuid }),
  z.object({ type: z.literal('distribute'), userIds: uuids.min(1) }),
  z.object({ type: z.literal('remove_owner') }),
  z.object({
    type: z.literal('create_activity'),
    activityType: z.enum(['task', 'call', 'meeting', 'email', 'visit']),
    title: z.string().trim().min(1).max(200),
    notes: z.string().max(2000).optional(),
    dueInHours: z.number().int().min(0).max(24 * 365).optional(),
    /** 'owner' = responsável pelo lead; senão o id do usuário */
    assignTo: z.union([z.literal('owner'), uuid]).default('owner'),
  }),
  z.object({ type: z.literal('add_note'), text: z.string().trim().min(1).max(2000) }),
  z.object({
    type: z.literal('set_field'),
    field: z.enum(['value', 'campaign', 'channel', 'company']),
    value: z.string().trim().max(160),
  }),
  z.object({ type: z.literal('start_automation'), automationId: uuid }),
]);
export type Action = z.infer<typeof action>;
const actionData = z.object({ actions: z.array(action).max(20).default([]) });

const messageData = z.object({
  mode: z.enum(['text', 'template']).default('text'),
  text: z.string().max(4096).optional(),
  template: z.string().regex(/^[a-z0-9_]{1,512}$/).optional(),
  language: z.string().regex(/^[a-z]{2}(_[A-Z]{2})?$/).optional(),
  params: z.array(z.string().max(1024)).max(20).optional(),
});

const waitData = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('delay'), amount: z.number().int().min(1).max(100000), unit: z.enum(['seconds', 'minutes', 'hours', 'days']) }),
  z.object({ mode: z.literal('window'), days: days.min(1), from: hhmm, to: hhmm }),
  z.object({ mode: z.literal('until'), at: z.string().datetime({ offset: true }) }),
]);

const branch = z.object({ id: z.string().regex(/^[a-z0-9_-]{1,20}$/), label: z.string().max(30), weight: z.number().int().min(0).max(100) });
const randomData = z.object({ branches: z.array(branch).min(2).max(6) });

const pos = z.object({ x: z.number().finite(), y: z.number().finite() });
const nodeId = z.string().regex(/^[A-Za-z0-9_-]{1,60}$/);
const base = { id: nodeId, position: pos };
export const nodeSchema = z.discriminatedUnion('type', [
  z.object({ ...base, type: z.literal('trigger'), data: triggerData }),
  z.object({ ...base, type: z.literal('condition'), data: conditionData }),
  z.object({ ...base, type: z.literal('action'), data: actionData }),
  z.object({ ...base, type: z.literal('message'), data: messageData }),
  z.object({ ...base, type: z.literal('wait'), data: waitData }),
  z.object({ ...base, type: z.literal('random'), data: randomData }),
]);
export type FlowNode = z.infer<typeof nodeSchema>;
const edgeSchema = z.object({
  id: z.string().max(200),
  source: nodeId,
  sourceHandle: z.string().max(40).nullable().optional(),
  target: nodeId,
});
export type FlowEdge = z.infer<typeof edgeSchema>;

export const graphSchema = z
  .object({ nodes: z.array(nodeSchema).max(MAX_NODES), edges: z.array(edgeSchema).max(MAX_EDGES) })
  .superRefine((g, ctx) => {
    const ids = new Set<string>();
    for (const n of g.nodes) {
      if (ids.has(n.id)) ctx.addIssue({ code: 'custom', message: 'Bloco repetido no fluxo' });
      ids.add(n.id);
    }
    if (g.nodes.filter((n) => n.type === 'trigger').length > 1) ctx.addIssue({ code: 'custom', message: 'O fluxo só pode ter um gatilho' });
    for (const e of g.edges) {
      if (!ids.has(e.source) || !ids.has(e.target)) ctx.addIssue({ code: 'custom', message: 'Ligação para um bloco que não existe' });
    }
  });
export type Graph = z.infer<typeof graphSchema>;

export const EMPTY_GRAPH: Graph = { nodes: [], edges: [] };

export const triggerOf = (g: Graph) => g.nodes.find((n): n is Extract<FlowNode, { type: 'trigger' }> => n.type === 'trigger') ?? null;

/** Saídas de cada bloco: o que o motor segue depois de executá-lo. */
export function nextNode(g: Graph, from: string, handle: string): string | null {
  const e = g.edges.find((x) => x.source === from && (x.sourceHandle ?? 'next') === handle);
  return e?.target ?? null;
}

/** O que impede ligar a automação (lista vazia = pode ligar). */
export function readinessProblems(g: Graph): string[] {
  const t = triggerOf(g);
  const out: string[] = [];
  if (!t) out.push('Adicione um gatilho');
  else if (!nextNode(g, t.id, 'next')) out.push('Ligue o gatilho ao próximo bloco');
  for (const n of g.nodes) {
    if (n.type === 'condition' && !n.data.rules.length) out.push('Há um bloco de condição sem condições');
    if (n.type === 'action' && !n.data.actions.length) out.push('Há um bloco de ação sem ações');
    if (n.type === 'message') {
      if (n.data.mode === 'text' && !n.data.text?.trim()) out.push('Há um bloco de mensagem sem texto');
      if (n.data.mode === 'template' && !n.data.template) out.push('Há um bloco de mensagem sem modelo');
    }
    if (n.type === 'random' && n.data.branches.reduce((s, b) => s + b.weight, 0) <= 0) out.push('O randomizador precisa de alguma porcentagem');
  }
  return [...new Set(out)];
}

/** Hora e dia da semana em São Paulo (as janelas de horário são no fuso da empresa). */
export function spNow(d = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Sao_Paulo', weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  const wd = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(get('weekday'));
  const h = Number(get('hour')) % 24;
  return { day: wd, minutes: h * 60 + Number(get('minute')) };
}
const toMin = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));

export function inWindow(w: { days: number[]; from: string; to: string }, d = new Date()) {
  const n = spNow(d);
  const f = toMin(w.from);
  const t = toMin(w.to);
  if (!w.days.includes(n.day)) return false;
  return f <= t ? n.minutes >= f && n.minutes < t : n.minutes >= f || n.minutes < t;
}

/** Próximo instante (de minuto em minuto, até 8 dias) dentro da janela. */
export function nextWindowStart(w: { days: number[]; from: string; to: string }, d = new Date()): Date {
  if (inWindow(w, d)) return d;
  const start = new Date(Math.ceil(d.getTime() / 60000) * 60000);
  for (let i = 0; i < 8 * 24 * 60; i++) {
    const t = new Date(start.getTime() + i * 60000);
    if (inWindow(w, t)) return t;
  }
  return d;
}
