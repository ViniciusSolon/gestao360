/**
 * Automações: tipos do fluxo, catálogos (gatilhos, condições, ações, esperas), modelos prontos
 * e utilitários (resumo de cada bloco, organizar layout, exportar). O formato é validado de novo
 * no servidor (apps/api/src/automation/graph.ts).
 */

export type NodeType = 'trigger' | 'condition' | 'action' | 'message' | 'wait' | 'random' | 'http' | 'fields' | 'ai';
export interface FlowNode { id: string; type: NodeType; position: { x: number; y: number }; data: any }
export interface FlowEdge { id: string; source: string; target: string; sourceHandle?: string | null }
export interface Graph { nodes: FlowNode[]; edges: FlowEdge[] }

export interface AutomationSummary {
  id: string; name: string; description: string | null; group: string | null; enabled: boolean;
  triggerType: string | null; version: number; updatedAt: string; activeRuns?: number;
}
export interface WebhookInfo { hasKey: boolean; keyHint: string | null; ratePerMin: number; path: string }
export interface Automation extends AutomationSummary {
  webhook?: WebhookInfo;
  graph: Graph; createdAt: string; updatedByName?: string | null; problems?: string[];
}
export type Stats = Record<string, Partial<Record<'entered' | 'success' | 'alert' | 'canceled' | 'error', number>>>;

export interface CatalogItem { key: string; label: string; desc: string; icon: string; soon?: boolean; warn?: boolean }
export interface Category { key: string; label: string; icon: string; hint: string; items: CatalogItem[] }

export const TRIGGERS: Category[] = [
  { key: 'leads', label: 'Leads', icon: '👤', hint: 'Adicione gatilhos para ações em leads', items: [
    { key: 'manual', label: 'Execução manual da automação por lead', desc: 'Você executa a automação a partir do lead (botão "Executar automação")', icon: '▶' },
    { key: 'lead_created', label: 'Lead criado', desc: 'Quando um lead é criado (tela, WhatsApp, Caçada, importação)', icon: '➕' },
    { key: 'tag_added', label: 'Etiqueta adicionada ao lead', desc: 'Quando uma etiqueta é adicionada ao lead', icon: '🏷' },
    { key: 'tag_removed', label: 'Etiqueta removida do lead', desc: 'Quando uma etiqueta é removida do lead', icon: '⊖' },
    { key: 'birthday', label: 'É aniversário do lead', desc: 'Todos os dias, para os leads que fazem aniversário', icon: '🎂' },
  ] },
  { key: 'funil', label: 'Negócios (funil)', icon: '💼', hint: 'Adicione gatilhos para o lead no funil', items: [
    { key: 'stage_changed', label: 'Lead movido de etapa', desc: 'Quando o lead é movido para a etapa', icon: '→' },
    { key: 'lead_won', label: 'Negócio ganho', desc: 'Quando o lead vai para uma etapa de ganho', icon: '👍' },
    { key: 'lead_lost', label: 'Negócio perdido', desc: 'Quando o lead vai para uma etapa de perda', icon: '👎' },
    { key: 'proposal_created', label: 'Proposta criada', desc: 'Quando uma proposta é criada para o lead', icon: '📄' },
    { key: 'proposal_accepted', label: 'Proposta aceita', desc: 'Quando o cliente aceita a proposta', icon: '✅' },
  ] },
  { key: 'mensagens', label: 'Mensagens', icon: '💬', hint: 'Adicione gatilhos para ações em mensagens', items: [
    { key: 'message_received', label: 'Mensagem recebida (WhatsApp)', desc: 'Quando o contato manda mensagem. Dá para limitar ao primeiro contato.', icon: '💬' },
    { key: 'conversation_closed', label: 'Atendimento finalizado', desc: 'Quando um atendimento (WhatsApp ou e-mail) é concluído', icon: '☑' },
  ] },
  { key: 'atividades', label: 'Atividades', icon: '📅', hint: 'Adicione gatilhos para ações em atividades', items: [
    { key: 'activity_done', label: 'Atividade concluída', desc: 'Quando uma atividade do lead é concluída', icon: '✔' },
  ] },
  { key: 'sistema', label: 'Sistema', icon: '⚙', hint: 'Adicione gatilhos para ações no sistema', items: [
    { key: 'scheduled', label: 'Execução agendada', desc: 'Todo dia, semana, mês ou numa data: roda para os leads filtrados', icon: '⏱' },
    { key: 'webhook_in', label: 'Requisição HTTP (webhook)', desc: 'Outro sistema chama uma URL própria (com chave) e o lead entra no fluxo', icon: '{}' },
    { key: 'connection_lost', label: 'Conexão desconectada', desc: 'Quando um número de WhatsApp fica desconectado (avise a equipe)', icon: '🔌' },
  ] },
  { key: 'redes', label: 'Instagram / Facebook', icon: '📷', hint: 'Gatilhos das redes sociais', items: [
    { key: 'ig_comment', label: 'Comentário do Instagram recebido', desc: 'Quando um comentário do Instagram é recebido', icon: '📷', soon: true },
    { key: 'fb_form', label: 'Formulário do Facebook', desc: 'Quando um lead preenche um formulário de Lead Ads', icon: 'f', soon: true },
  ] },
];

export const CONDITIONS: Category[] = [
  { key: 'leads', label: 'Leads', icon: '👤', hint: 'Adicione condições em dados do lead', items: [
    { key: 'has_tag', label: 'Lead possui uma das etiquetas', desc: 'Verifica se o lead possui uma das etiquetas informadas', icon: '🏷' },
    { key: 'not_has_tag', label: 'Lead não possui as etiquetas', desc: 'Verifica se o lead não possui nenhuma das etiquetas', icon: '⊘' },
    { key: 'has_owner', label: 'Lead possui responsável', desc: 'Verifica se o lead tem vendedor responsável', icon: '🧑' },
    { key: 'owner_is', label: 'Responsável é um destes', desc: 'Verifica se o responsável é um dos usuários escolhidos', icon: '👥' },
  ] },
  { key: 'funil', label: 'Negócios (funil)', icon: '💼', hint: 'Adicione condições do lead no funil', items: [
    { key: 'in_stage', label: 'Lead está na etapa', desc: 'Verifica se o lead está em uma das etapas', icon: '▦' },
    { key: 'status:won', label: 'Negócio está ganho', desc: 'Verifica se o negócio está ganho', icon: '👍' },
    { key: 'status:lost', label: 'Negócio está perdido', desc: 'Verifica se o negócio está perdido', icon: '👎' },
    { key: 'status:open', label: 'Negócio está em andamento', desc: 'Verifica se o negócio está aberto', icon: '◌' },
  ] },
  { key: 'tempo', label: 'Tempo', icon: '🕐', hint: 'Adicione condições de tempo', items: [
    { key: 'time_window', label: 'Hora atual está no intervalo de dia/hora', desc: 'Dias da semana e horário (horário de Brasília)', icon: '=' },
  ] },
  { key: 'mensagens', label: 'Mensagens', icon: '💬', hint: 'Adicione condições em mensagens', items: [
    { key: 'has_conversation', label: 'Lead possui conversa em aberto', desc: 'Existe atendimento de WhatsApp aberto com o lead', icon: '💬' },
    { key: 'wa_window_open', label: 'Janela de 24 h está aberta', desc: 'O cliente mandou mensagem nas últimas 24 h (dá para enviar texto livre)', icon: '🕐' },
  ] },
  { key: 'campos', label: 'Campos', icon: '▭', hint: 'Adicione condições de campos do lead', items: [
    { key: 'field:any_of', label: 'Campo contém algum dos textos', desc: 'Separe os textos por vírgula', icon: '≡' },
    { key: 'field:equals', label: 'Campo com valor igual', desc: 'Valor exatamente igual (sem diferenciar maiúsculas)', icon: '=' },
    { key: 'field:contains', label: 'Campo contém valor', desc: 'Verifica se o campo contém o texto', icon: '⊃' },
    { key: 'field:has_value', label: 'Campo possui valor', desc: 'Verifica se o campo está preenchido', icon: '⊙' },
    { key: 'field:empty', label: 'Campo está vazio', desc: 'Verifica se o campo não está preenchido', icon: '○' },
    { key: 'field:between', label: 'Valor entre dois números', desc: 'Para o valor do negócio (R$)', icon: '↔' },
  ] },
];

export const ACTIONS: Category[] = [
  { key: 'leads', label: 'Leads', icon: '👤', hint: 'Adicione ações em leads', items: [
    { key: 'add_tags', label: 'Adicionar etiquetas', desc: 'Adicione uma ou mais etiquetas ao lead', icon: '🏷' },
    { key: 'remove_tags', label: 'Remover etiquetas', desc: 'Remova uma ou mais etiquetas do lead', icon: '⊖' },
    { key: 'add_note', label: 'Adicionar nota no lead', desc: 'Registra uma nota no histórico do lead', icon: '📝' },
    { key: 'distribute', label: 'Distribuidor de atendentes', desc: 'Entrega o lead ao vendedor (entre os escolhidos) com menos leads abertos', icon: '👥' },
    { key: 'assign_owner', label: 'Transferir responsável do lead', desc: 'Define o vendedor responsável', icon: '🧑' },
    { key: 'remove_owner', label: 'Remover responsável do lead', desc: 'Deixa o lead sem responsável', icon: '🚫' },
    { key: 'set_field', label: 'Alterar campo do lead', desc: 'Valor, campanha, origem ou empresa', icon: '✎' },
    { key: 'delete_lead', label: 'Deletar lead', desc: 'Apaga o lead de vez (pede confirmação e fica na auditoria)', icon: '🗑', warn: true },
  ] },
  { key: 'funil', label: 'Negócios (funil)', icon: '💼', hint: 'Adicione ações no funil', items: [
    { key: 'move_stage', label: 'Mover lead de etapa', desc: 'Move para outra etapa (do mesmo ou de outro funil). Ganho e perda também.', icon: '⇄' },
  ] },
  { key: 'atividades', label: 'Atividades', icon: '📅', hint: 'Adicione ações para criar atividades', items: [
    { key: 'create_activity', label: 'Criar atividade', desc: 'Cria uma tarefa, ligação, reunião… para o lead', icon: '📋' },
  ] },
  { key: 'sistema', label: 'Sistema', icon: '⚙', hint: 'Adicione ações no sistema', items: [
    { key: 'start_automation', label: 'Iniciar outra automação', desc: 'Coloca o lead em outra automação ligada', icon: '🔗' },
    { key: 'notify', label: 'Enviar notificação', desc: 'Avisa usuários no sino do sistema', icon: '🔔' },
  ] },
];

export const WAITS: Category[] = [
  { key: 'tempo', label: 'Tempo', icon: '🕐', hint: 'Adicione espera com base em tempo', items: [
    { key: 'window', label: 'Espera um intervalo de hora nos dias da semana', desc: 'Continua quando estiver dentro dos dias e horários escolhidos', icon: '🕐' },
    { key: 'delay:minutes', label: 'Espera de alguns minutos', desc: 'Espera a quantidade de minutos para continuar', icon: '🕐' },
    { key: 'delay:hours', label: 'Espera de algumas horas', desc: 'Espera a quantidade de horas para continuar', icon: '🕐' },
    { key: 'delay:days', label: 'Espera de alguns dias', desc: 'Espera a quantidade de dias para continuar', icon: '🕐' },
    { key: 'delay:seconds', label: 'Espera de alguns segundos', desc: 'Espera a quantidade de segundos para continuar', icon: '🕐' },
    { key: 'until', label: 'Espera o dia/horário', desc: 'Espera um dia e horário para continuar', icon: '📅' },
  ] },
  { key: 'mensagens', label: 'Mensagens', icon: '💬', hint: 'Adicione espera com base em mensagens', items: [
    { key: 'no_reply', label: 'Usuário parou de responder', desc: 'Segue por "respondeu" ou "parou de responder" depois do prazo', icon: '🔕' },
  ] },
];

export const BLOCKS: { type: NodeType | 'js'; label: string; icon: string; color: string; soon?: boolean }[] = [
  { type: 'message', label: 'Mensagem', icon: '💬', color: '#3b82f6' },
  { type: 'action', label: 'Ações', icon: '⚡', color: '#eab308' },
  { type: 'condition', label: 'Condições', icon: '⏷', color: '#06b6d4' },
  { type: 'wait', label: 'Espera', icon: '🕐', color: '#8b5cf6' },
  { type: 'random', label: 'Randomizador', icon: '🔀', color: '#f97316' },
  { type: 'http', label: 'API', icon: '{ }', color: '#22c55e' },
  { type: 'fields', label: 'Operações de campos', icon: '⚙', color: '#84cc16' },
  { type: 'ai', label: 'IA', icon: '🧠', color: '#a855f7' },
  { type: 'js', label: 'JavaScript', icon: '</>', color: '#f97316', soon: true },
];
export const BLOCK_META: Record<NodeType, { title: string; icon: string; color: string; desc: string }> = {
  trigger: { title: 'Início', icon: '▷', color: '#22c55e', desc: 'O gatilho é responsável por iniciar a automação.' },
  message: { title: 'Mensagem', icon: '💬', color: '#3b82f6', desc: 'Envia uma mensagem de WhatsApp para o lead.' },
  action: { title: 'Ação', icon: '⚡', color: '#eab308', desc: 'Executa ações no sistema.' },
  condition: { title: 'Condição', icon: '⏷', color: '#06b6d4', desc: 'Faça filtros para seguir caminhos diferentes.' },
  wait: { title: 'Espera', icon: '🕐', color: '#8b5cf6', desc: 'Espera um tempo para continuar.' },
  random: { title: 'Randomizador', icon: '🔀', color: '#f97316', desc: 'Divide o fluxo em ramificações aleatórias.' },
  http: { title: 'API', icon: '{ }', color: '#22c55e', desc: 'Chama um endereço https de outro sistema.' },
  fields: { title: 'Operações de campos', icon: '⚙', color: '#84cc16', desc: 'Contas, textos e datas em variáveis ou campos do lead.' },
  ai: { title: 'IA', icon: '🧠', color: '#a855f7', desc: 'LeverAI escreve um texto ou escolhe um caminho.' },
};

/** Saídas de cada bloco (sourceHandle) e o rótulo mostrado no bloco. */
export function outputsOf(n: FlowNode): { id: string; label: string; tone: 'ok' | 'bad' | 'neutral' }[] {
  switch (n.type) {
    case 'trigger': return [{ id: 'next', label: 'Quando o gatilho disparar', tone: 'ok' }];
    case 'condition': return [
      { id: 'yes', label: n.data.mode === 'any' ? 'Alguma condição for verdadeira' : 'Todas as condições forem verdadeiras', tone: 'ok' },
      { id: 'no', label: 'Quando não atender', tone: 'bad' },
    ];
    case 'action': return [{ id: 'error', label: 'Caso ocorra erro na ação', tone: 'bad' }, { id: 'next', label: 'Próximo passo', tone: 'ok' }];
    case 'message': return [{ id: 'error', label: 'Caso ocorra erro no envio', tone: 'bad' }, { id: 'next', label: 'Próximo passo', tone: 'ok' }];
    case 'wait': return n.data.mode === 'no_reply'
      ? [{ id: 'replied', label: 'Respondeu', tone: 'ok' }, { id: 'no_reply', label: 'Parou de responder', tone: 'bad' }]
      : [{ id: 'next', label: 'Próximo passo', tone: 'ok' }];
    case 'http': return [{ id: 'error', label: 'Caso dê erro ou não responda 2xx', tone: 'bad' }, { id: 'next', label: 'Próximo passo', tone: 'ok' }];
    case 'fields': return [{ id: 'error', label: 'Caso ocorra erro na operação', tone: 'bad' }, { id: 'next', label: 'Próximo passo', tone: 'ok' }];
    case 'ai': return [
      { id: 'error', label: 'Caso a IA falhe', tone: 'bad' },
      ...(n.data.mode === 'classify'
        ? (n.data.options ?? []).map((o: any) => ({ id: o.id, label: o.label || o.id, tone: 'neutral' as const }))
        : [{ id: 'next', label: 'Próximo passo', tone: 'ok' as const }]),
    ];
    case 'random': return (n.data.branches ?? []).map((b: any) => ({ id: b.id, label: `${b.label} · ${b.weight}%`, tone: 'neutral' as const }));
  }
}

export const FIELD_LABEL: Record<string, string> = {
  name: 'Nome', company: 'Empresa', email: 'E-mail', phone: 'Telefone', channel: 'Origem', campaign: 'Campanha',
  value: 'Valor (R$)', notes: 'Notas', instagram: 'Instagram',
};
export const DAY_LABEL = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];
export const UNIT_LABEL: Record<string, string> = { seconds: 'segundos', minutes: 'minutos', hours: 'horas', days: 'dias' };
export const FIELD_OP_LABEL: Record<string, string> = {
  set: 'Definir valor', add: 'Somar (A + B)', sub: 'Subtrair (A − B)', mul: 'Multiplicar (A × B)', div: 'Dividir (A ÷ B)',
  concat: 'Juntar textos (A + B)', upper: 'MAIÚSCULAS', lower: 'minúsculas', trim: 'Tirar espaços', replace: 'Trocar texto',
  date_add_days: 'Somar dias a uma data', date_format: 'Formatar data',
};
export const FIELD_TARGET_LABEL: Record<string, string> = {
  value: 'Lead: valor (R$)', campaign: 'Lead: campanha', company: 'Lead: empresa', notes: 'Lead: notas', birth_date: 'Lead: data de nascimento',
};
/** Triggers sem lead: só alguns blocos funcionam (o servidor confere). */
export const LEADLESS_TRIGGERS = ['connection_lost'];
export const VAR_HELP = '{{nome}} {{primeiro_nome}} {{empresa}} {{hoje}} {{lead.email}} {{lead.telefone}} {{lead.valor}} {{var.nome}} {{webhook.campo}} {{conexao.nome}}';
export const ACTIVITY_LABEL: Record<string, string> = { task: 'Tarefa', call: 'Ligação', meeting: 'Reunião', email: 'E-mail', visit: 'Visita' };

export const allItems = (cats: Category[]) => cats.flatMap((c) => c.items);
export const labelOf = (cats: Category[], key: string) => allItems(cats).find((i) => i.key === key)?.label ?? key;

/** Bloco novo com dados iniciais válidos. */
export function newNode(type: NodeType, position: { x: number; y: number }, data?: any): FlowNode {
  const id = `${type}_${Math.random().toString(36).slice(2, 8)}`;
  const defaults: Record<NodeType, any> = {
    trigger: { kind: null },
    condition: { mode: 'all', rules: [] },
    action: { actions: [] },
    message: { mode: 'text', text: '' },
    wait: { mode: 'delay', amount: 1, unit: 'days' },
    random: { branches: [{ id: 'a', label: 'A', weight: 50 }, { id: 'b', label: 'B', weight: 50 }] },
    http: { method: 'POST', url: 'https://', headers: [], body: '', saveAs: 'resposta' },
    fields: { ops: [{ target: 'var:resultado', op: 'set', a: '' }] },
    ai: { mode: 'classify', prompt: '', options: [{ id: 'sim', label: 'Interessado' }, { id: 'nao', label: 'Sem interesse' }] },
  };
  return { id, type, position, data: data ?? defaults[type] };
}

/** Organizar layout: colunas por distância do gatilho, blocos soltos no fim. */
export function autoLayout(g: Graph): Graph {
  const start = g.nodes.find((n) => n.type === 'trigger') ?? g.nodes[0];
  if (!start) return g;
  const depth = new Map<string, number>([[start.id, 0]]);
  const queue = [start.id];
  while (queue.length) {
    const id = queue.shift()!;
    for (const e of g.edges.filter((x) => x.source === id)) {
      if (!depth.has(e.target)) { depth.set(e.target, depth.get(id)! + 1); queue.push(e.target); }
    }
  }
  let max = Math.max(0, ...depth.values());
  for (const n of g.nodes) if (!depth.has(n.id)) depth.set(n.id, ++max);
  const rows = new Map<number, number>();
  return {
    ...g,
    nodes: g.nodes.map((n) => {
      const d = depth.get(n.id)!;
      const r = rows.get(d) ?? 0;
      rows.set(d, r + 1);
      return { ...n, position: { x: d * 380, y: r * 300 } };
    }),
  };
}

export const EXPORT_FORMAT = 'lever360-automacao';
export function exportJson(a: { name: string; description: string | null; group: string | null; graph: Graph }) {
  return JSON.stringify({ format: EXPORT_FORMAT, version: 1, name: a.name, description: a.description, group: a.group, graph: a.graph }, null, 2);
}
export function parseImport(text: string): { name: string; description: string | null; group: string | null; graph: Graph } {
  const j = JSON.parse(text);
  if (j?.format !== EXPORT_FORMAT || !j.graph || !Array.isArray(j.graph.nodes) || !Array.isArray(j.graph.edges)) {
    throw new Error('Arquivo não é uma automação exportada da Lever 360');
  }
  return { name: String(j.name ?? 'Automação importada').slice(0, 100), description: j.description ?? null, group: j.group ?? null, graph: j.graph };
}

// ---------------------------------------------------------------------------
// Modelos prontos (sem ids da empresa: etiquetas, etapas e usuários a pessoa escolhe depois)
// ---------------------------------------------------------------------------
const P = (x: number, y = 0) => ({ x, y });
export interface Template { key: string; name: string; desc: string; icon: string; group: string; graph: Graph }
export const TEMPLATES: Template[] = [
  {
    key: 'boas_vindas', name: 'Boas-vindas ao lead', icon: '👋', group: 'Vendas',
    desc: 'Envia uma mensagem de boas-vindas quando o contato chama no WhatsApp pela primeira vez',
    graph: {
      nodes: [
        { id: 't', type: 'trigger', position: P(0), data: { kind: 'message_received', firstOnly: true } },
        { id: 'c', type: 'condition', position: P(380), data: { mode: 'all', rules: [{ type: 'time_window', days: [1, 2, 3, 4, 5], from: '08:00', to: '18:00' }] } },
        { id: 'm1', type: 'message', position: P(760, -120), data: { mode: 'text', text: 'Olá {{primeiro_nome}}! 👋 Obrigado pelo contato. Já já um especialista te responde.' } },
        { id: 'm2', type: 'message', position: P(760, 200), data: { mode: 'text', text: 'Olá {{primeiro_nome}}! Estamos fora do horário agora, mas amanhã cedo te respondemos.' } },
      ],
      edges: [{ id: 'e1', source: 't', target: 'c', sourceHandle: 'next' }, { id: 'e2', source: 'c', target: 'm1', sourceHandle: 'yes' }, { id: 'e3', source: 'c', target: 'm2', sourceHandle: 'no' }],
    },
  },
  {
    key: 'follow_proposta', name: 'Follow-up de proposta', icon: '📄', group: 'Vendas',
    desc: 'Dois dias depois de criar a proposta, cria uma ligação de follow-up para o vendedor',
    graph: {
      nodes: [
        { id: 't', type: 'trigger', position: P(0), data: { kind: 'proposal_created' } },
        { id: 'w', type: 'wait', position: P(380), data: { mode: 'delay', amount: 2, unit: 'days' } },
        { id: 'c', type: 'condition', position: P(760), data: { mode: 'all', rules: [{ type: 'status', status: 'open' }] } },
        { id: 'a', type: 'action', position: P(1140), data: { actions: [{ type: 'create_activity', activityType: 'call', title: 'Follow-up da proposta', dueInHours: 4, assignTo: 'owner' }] } },
      ],
      edges: [{ id: 'e1', source: 't', target: 'w', sourceHandle: 'next' }, { id: 'e2', source: 'w', target: 'c', sourceHandle: 'next' }, { id: 'e3', source: 'c', target: 'a', sourceHandle: 'yes' }],
    },
  },
  {
    key: 'distribuir', name: 'Distribuir leads novos', icon: '👥', group: 'Vendas',
    desc: 'Lead criado sem responsável vai para o vendedor com menos leads abertos (escolha os vendedores)',
    graph: {
      nodes: [
        { id: 't', type: 'trigger', position: P(0), data: { kind: 'lead_created' } },
        { id: 'c', type: 'condition', position: P(380), data: { mode: 'all', rules: [{ type: 'has_owner', value: false }] } },
        { id: 'a', type: 'action', position: P(760), data: { actions: [] } },
      ],
      edges: [{ id: 'e1', source: 't', target: 'c', sourceHandle: 'next' }, { id: 'e2', source: 'c', target: 'a', sourceHandle: 'yes' }],
    },
  },
  {
    key: 'pos_venda', name: 'Pós-venda', icon: '🎉', group: 'Pós-venda',
    desc: 'Negócio ganho: agradece no WhatsApp (modelo aprovado) e agenda contato de pós-venda em 7 dias',
    graph: {
      nodes: [
        { id: 't', type: 'trigger', position: P(0), data: { kind: 'lead_won' } },
        { id: 'm', type: 'message', position: P(380), data: { mode: 'template', params: ['{{primeiro_nome}}'] } },
        { id: 'w', type: 'wait', position: P(760), data: { mode: 'delay', amount: 7, unit: 'days' } },
        { id: 'a', type: 'action', position: P(1140), data: { actions: [{ type: 'create_activity', activityType: 'call', title: 'Pós-venda: como foi a entrega?', dueInHours: 0, assignTo: 'owner' }] } },
      ],
      edges: [{ id: 'e1', source: 't', target: 'm', sourceHandle: 'next' }, { id: 'e2', source: 'm', target: 'w', sourceHandle: 'next' }, { id: 'e3', source: 'w', target: 'a', sourceHandle: 'next' }],
    },
  },
  {
    key: 'roteador', name: 'Roteador por palavra-chave', icon: '🔀', group: 'Atendimento',
    desc: 'Mensagem recebida: se o contato for de uma campanha, etiqueta e entrega para um vendedor',
    graph: {
      nodes: [
        { id: 't', type: 'trigger', position: P(0), data: { kind: 'message_received', firstOnly: true } },
        { id: 'c', type: 'condition', position: P(380), data: { mode: 'any', rules: [{ type: 'field', field: 'campaign', op: 'any_of', value: '' }] } },
        { id: 'a', type: 'action', position: P(760), data: { actions: [] } },
      ],
      edges: [{ id: 'e1', source: 't', target: 'c', sourceHandle: 'next' }, { id: 'e2', source: 'c', target: 'a', sourceHandle: 'yes' }],
    },
  },
  {
    key: 'perdido', name: 'Reativar negócio perdido', icon: '♻', group: 'Marketing',
    desc: 'Negócio perdido: espera 30 dias e cria uma tarefa para tentar de novo',
    graph: {
      nodes: [
        { id: 't', type: 'trigger', position: P(0), data: { kind: 'lead_lost' } },
        { id: 'w', type: 'wait', position: P(380), data: { mode: 'delay', amount: 30, unit: 'days' } },
        { id: 'a', type: 'action', position: P(760), data: { actions: [{ type: 'create_activity', activityType: 'task', title: 'Tentar reativar o cliente', dueInHours: 24, assignTo: 'owner' }] } },
      ],
      edges: [{ id: 'e1', source: 't', target: 'w', sourceHandle: 'next' }, { id: 'e2', source: 'w', target: 'a', sourceHandle: 'next' }],
    },
  },
];
