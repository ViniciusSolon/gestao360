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
  'birthday', 'scheduled', 'conversation_closed', 'connection_lost', 'webhook_in',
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
  // Os gatilhos abaixo não vêm do histórico do lead: o worker (aniversário, agendada), o
  // aviso do WhatsApp (conexão) e o webhook de entrada procuram as automações por este nome.
  birthday: ['birthday'],
  scheduled: ['scheduled'],
  conversation_closed: ['conversation_closed'],
  connection_lost: ['connection_lost'],
  webhook_in: ['webhook_in'],
};

/** Gatilhos sem lead: o fluxo só pode avisar pessoas, esperar, sortear e chamar API. */
export const LEADLESS_TRIGGERS: readonly TriggerKind[] = ['connection_lost'];

/** Variável da execução: letras minúsculas, números e _ */
export const VAR_NAME = /^[a-z_][a-z0-9_]{0,30}$/;
const varName = z.string().regex(VAR_NAME, { message: 'Nome de variável: letras minúsculas, números e _' });

const schedule = z.object({
  mode: z.enum(['daily', 'weekly', 'monthly', 'once']),
  time: hhmm.default('09:00'),
  days: days.optional(),
  dayOfMonth: z.number().int().min(1).max(31).optional(),
  /** 'once': data e hora exatas */
  at: z.string().datetime({ offset: true }).optional(),
});
export type Schedule = z.infer<typeof schedule>;

const triggerData = z.object({
  kind: z.enum(TRIGGER_KINDS),
  stageIds: uuids.optional(),
  tagIds: uuids.optional(),
  /** Mensagem recebida: só a primeira mensagem do contato (primeiro contato) */
  firstOnly: z.boolean().optional(),
  /** Execução agendada: quando roda */
  schedule: schedule.optional(),
  /** Execução agendada / aniversário: situação dos leads que entram (padrão: abertos) */
  leadStatus: z.enum(['open', 'won', 'lost', 'any']).optional(),
  /** Aniversário: horário do disparo no dia (padrão 09:00) */
  time: hhmm.optional(),
  /** Conexão desconectada: só estes números (vazio = qualquer um) */
  numberIds: uuids.optional(),
  /** Webhook de entrada: cria o lead quando não acha pelo telefone ou e-mail (padrão: sim) */
  createLead: z.boolean().optional(),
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
  z.object({
    type: z.literal('notify'),
    /** owner = responsável pelo lead; managers = gerentes e acima; users = os escolhidos */
    to: z.enum(['owner', 'managers', 'users']),
    userIds: uuids.optional(),
    title: z.string().trim().min(1).max(200),
    body: z.string().max(1000).optional(),
  }),
  /** Apagar o lead: precisa digitar APAGAR no editor; fica na auditoria */
  z.object({ type: z.literal('delete_lead'), confirm: z.literal('APAGAR', { message: 'Digite APAGAR para confirmar' }) }),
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
  /** Espera a resposta do lead no WhatsApp: saída "replied" (respondeu) ou "no_reply" (parou de responder) */
  z.object({ mode: z.literal('no_reply'), amount: z.number().int().min(1).max(100000), unit: z.enum(['minutes', 'hours', 'days']) }),
  z.object({ mode: z.literal('delay'), amount: z.number().int().min(1).max(100000), unit: z.enum(['seconds', 'minutes', 'hours', 'days']) }),
  z.object({ mode: z.literal('window'), days: days.min(1), from: hhmm, to: hhmm }),
  z.object({ mode: z.literal('until'), at: z.string().datetime({ offset: true }) }),
]);

const branch = z.object({ id: z.string().regex(/^[a-z0-9_-]{1,20}$/), label: z.string().max(30), weight: z.number().int().min(0).max(100) });
const randomData = z.object({ branches: z.array(branch).min(2).max(6) });

const header = z.object({
  name: z.string().regex(/^[A-Za-z0-9-]{1,60}$/, { message: 'Nome de cabeçalho inválido' }),
  value: z.string().max(2000).refine((v) => !/[\r\n]/.test(v), { message: 'Cabeçalho com quebra de linha' }),
});
const httpData = z.object({
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).default('POST'),
  url: z.string().trim().max(2000),
  headers: z.array(header).max(10).default([]),
  body: z.string().max(8000).optional(),
  saveAs: varName.optional(),
});

export const FIELD_OPS = ['set', 'add', 'sub', 'mul', 'div', 'concat', 'upper', 'lower', 'trim', 'replace', 'date_add_days', 'date_format'] as const;
/** Onde o resultado vai: variável (var:nome) ou campo do lead */
export const FIELD_TARGETS = ['value', 'campaign', 'company', 'notes', 'birth_date'] as const;
const fieldOp = z.object({
  target: z.union([z.string().regex(/^var:[a-z_][a-z0-9_]{0,30}$/), z.enum(FIELD_TARGETS)]),
  op: z.enum(FIELD_OPS),
  a: z.string().max(1000).default(''),
  b: z.string().max(1000).optional(),
  c: z.string().max(1000).optional(),
});
const fieldsData = z.object({ ops: z.array(fieldOp).max(20).default([]) });

const aiOption = z.object({ id: z.string().regex(/^[a-z0-9_-]{1,20}$/), label: z.string().trim().min(1).max(60) });
const aiData = z.object({
  mode: z.enum(['text', 'classify']).default('text'),
  prompt: z.string().max(4000).default(''),
  /** text: guarda a resposta nesta variável */
  saveAs: varName.optional(),
  /** classify: a IA escolhe uma das opções e o fluxo segue pela saída dela */
  options: z.array(aiOption).max(6).optional(),
});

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
  z.object({ ...base, type: z.literal('http'), data: httpData }),
  z.object({ ...base, type: z.literal('fields'), data: fieldsData }),
  z.object({ ...base, type: z.literal('ai'), data: aiData }),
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
    if (n.type === 'http' && !/^https:\/\//i.test(n.data.url)) out.push('O bloco API precisa de um endereço https://');
    if (n.type === 'fields' && !n.data.ops.length) out.push('Há um bloco de operações sem operações');
    if (n.type === 'ai') {
      if (!n.data.prompt.trim()) out.push('Há um bloco de IA sem instrução');
      if (n.data.mode === 'classify' && (n.data.options?.length ?? 0) < 2) out.push('A IA que classifica precisa de pelo menos 2 opções');
      if (n.data.mode === 'text' && !n.data.saveAs) out.push('Diga em qual variável guardar a resposta da IA');
    }
    for (const act of n.type === 'action' ? n.data.actions : []) {
      if (act.type === 'notify' && act.to === 'users' && !act.userIds?.length) out.push('Escolha quem recebe a notificação');
    }
  }
  if (t?.data.kind === 'scheduled') {
    const sc = t.data.schedule;
    if (!sc) out.push('Diga quando a execução agendada roda');
    else if (sc.mode === 'weekly' && !sc.days?.length) out.push('Escolha os dias da semana da execução agendada');
    else if (sc.mode === 'monthly' && !sc.dayOfMonth) out.push('Escolha o dia do mês da execução agendada');
    else if (sc.mode === 'once' && !sc.at) out.push('Escolha a data da execução agendada');
  }
  if (t && LEADLESS_TRIGGERS.includes(t.data.kind)) {
    const bad = g.nodes.some((n) =>
      n.type === 'message' || n.type === 'fields' || n.type === 'ai'
      || (n.type === 'wait' && n.data.mode === 'no_reply')
      || (n.type === 'condition' && n.data.rules.some((r) => r.type !== 'time_window'))
      || (n.type === 'action' && n.data.actions.some((x) => x.type !== 'notify' || x.to === 'owner')));
    if (bad) out.push('Este gatilho não tem lead: use só notificação (para gerentes ou pessoas escolhidas), espera, horário, randomizador e API');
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
