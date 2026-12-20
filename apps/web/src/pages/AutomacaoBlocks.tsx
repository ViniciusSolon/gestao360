import { createContext, memo, useContext, useState, type ReactNode } from 'react';
import { Handle, NodeToolbar, Position, type NodeProps } from '@xyflow/react';
import {
  ACTIONS, ACTIVITY_LABEL, BLOCK_META, CONDITIONS, DAY_LABEL, FIELD_LABEL, FIELD_OP_LABEL, FIELD_TARGET_LABEL, TRIGGERS, UNIT_LABEL,
  labelOf, outputsOf, type FlowNode, type Stats,
} from '../lib/automation';
import type { Pipeline } from '../lib/pipelines';

/** Dados de apoio para mostrar nomes (etiquetas, etapas, usuários) nos blocos e no painel. */
export interface RefData {
  tags: { id: string; name: string; color: string }[];
  pipelines: Pipeline[];
  users: { id: string; name: string; role: string; active: boolean }[];
  templates: { name: string; label: string; params: number; language: string }[];
  automations: { id: string; name: string; enabled: boolean; triggerType: string | null }[];
  numbers: { id: string; name: string }[];
}
export interface FlowCtx {
  ref: RefData;
  stats: Stats;
  openLogs: (nodeId: string, outcome?: string) => void;
  removeNode: (id: string) => void;
  duplicateNode: (id: string) => void;
  openPicker: (nodeId: string) => void;
}
export const FlowContext = createContext<FlowCtx | null>(null);
const useFlow = () => useContext(FlowContext)!;

const tagName = (r: RefData, id: string) => r.tags.find((t) => t.id === id)?.name ?? 'etiqueta removida';
const stageName = (r: RefData, id: string) => {
  for (const p of r.pipelines) {
    const s = p.stages.find((x) => x.id === id);
    if (s) return r.pipelines.length > 1 ? `${p.name} › ${s.name}` : s.name;
  }
  return 'etapa removida';
};
const userName = (r: RefData, id: string) => r.users.find((u) => u.id === id)?.name ?? 'usuário removido';
const list = (ids: string[] | undefined, f: (id: string) => string) => (ids?.length ? ids.map(f).join(', ') : '');

/** Frase curta para cada item configurado (gatilho, condição, ação, mensagem, espera). */
export function triggerText(r: RefData, d: any): string {
  if (!d?.kind) return '';
  let s = labelOf(TRIGGERS, d.kind);
  if (d.kind === 'stage_changed' && d.stageIds?.length) s += `: ${list(d.stageIds, (i) => stageName(r, i))}`;
  if ((d.kind === 'tag_added' || d.kind === 'tag_removed') && d.tagIds?.length) s += `: ${list(d.tagIds, (i) => tagName(r, i))}`;
  if (d.kind === 'message_received' && d.firstOnly) s += ' (só o primeiro contato)';
  if (d.kind === 'scheduled') s += `: ${scheduleText(d.schedule)}`;
  if (d.kind === 'birthday') s += ` às ${d.time ?? '09:00'}`;
  if (d.kind === 'connection_lost' && d.numberIds?.length) s += `: ${list(d.numberIds, (i) => r.numbers.find((n) => n.id === i)?.name ?? 'número removido')}`;
  if (d.kind === 'webhook_in' && d.createLead === false) s += ' (só leads que já existem)';
  return s;
}
export function scheduleText(sc: any): string {
  if (!sc) return 'defina quando';
  const t = sc.time ?? '09:00';
  if (sc.mode === 'daily') return `todo dia às ${t}`;
  if (sc.mode === 'weekly') return `${(sc.days ?? []).map((x: number) => DAY_LABEL[x]).join(', ') || '—'} às ${t}`;
  if (sc.mode === 'monthly') return `todo dia ${sc.dayOfMonth ?? '?'} às ${t}`;
  return sc.at ? new Date(sc.at).toLocaleString('pt-BR') : 'escolha a data';
}
export function ruleText(r: RefData, x: any): string {
  switch (x.type) {
    case 'has_tag': return `Tem etiqueta: ${list(x.tagIds, (i) => tagName(r, i)) || '—'}`;
    case 'not_has_tag': return `Não tem etiqueta: ${list(x.tagIds, (i) => tagName(r, i)) || '—'}`;
    case 'in_stage': return `Está na etapa: ${list(x.stageIds, (i) => stageName(r, i)) || '—'}`;
    case 'status': return { open: 'Negócio em andamento', won: 'Negócio ganho', lost: 'Negócio perdido' }[x.status as string] ?? '';
    case 'has_owner': return x.value ? 'Tem responsável' : 'Sem responsável';
    case 'owner_is': return `Responsável: ${list(x.userIds, (i) => userName(r, i)) || '—'}`;
    case 'time_window': return `${(x.days ?? []).map((d: number) => DAY_LABEL[d]).join(', ')} das ${x.from} às ${x.to}`;
    case 'wa_window_open': return 'Janela de 24 h aberta';
    case 'has_conversation': return 'Tem conversa aberta';
    case 'field': {
      const f = FIELD_LABEL[x.field] ?? x.field;
      const op: Record<string, string> = { equals: 'igual a', contains: 'contém', any_of: 'contém algum de', has_value: 'preenchido', empty: 'vazio', between: 'entre', gt: 'maior que', lt: 'menor que' };
      if (x.op === 'has_value' || x.op === 'empty') return `${f} ${op[x.op]}`;
      if (x.op === 'between') return `${f} entre ${x.value || '?'} e ${x.value2 || '?'}`;
      return `${f} ${op[x.op]} "${x.value ?? ''}"`;
    }
  }
  return labelOf(CONDITIONS, x.type);
}
export function actionText(r: RefData, x: any): string {
  switch (x.type) {
    case 'add_tags': return `Adicionar etiquetas: ${list(x.tagIds, (i) => tagName(r, i)) || '—'}`;
    case 'remove_tags': return `Remover etiquetas: ${list(x.tagIds, (i) => tagName(r, i)) || '—'}`;
    case 'move_stage': return `Mover para: ${x.stageId ? stageName(r, x.stageId) : '—'}`;
    case 'assign_owner': return `Responsável: ${x.userId ? userName(r, x.userId) : '—'}`;
    case 'distribute': return `Distribuir entre: ${list(x.userIds, (i) => userName(r, i)) || '—'}`;
    case 'remove_owner': return 'Remover responsável';
    case 'create_activity': return `${ACTIVITY_LABEL[x.activityType] ?? 'Atividade'}: ${x.title || '—'}`;
    case 'add_note': return `Nota: ${x.text || '—'}`;
    case 'set_field': return `${FIELD_LABEL[x.field] ?? x.field} = ${x.value || '(vazio)'}`;
    case 'start_automation': return `Iniciar: ${r.automations.find((a) => a.id === x.automationId)?.name ?? '—'}`;
    case 'notify': return `Notificar ${x.to === 'owner' ? 'o responsável' : x.to === 'managers' ? 'os gerentes' : list(x.userIds, (i) => userName(r, i)) || '—'}: ${x.title || '—'}`;
    case 'delete_lead': return x.confirm === 'APAGAR' ? '🗑 Apagar o lead' : '🗑 Apagar o lead (falta confirmar)';
  }
  return labelOf(ACTIONS, x.type);
}
export function waitText(d: any): string {
  if (d.mode === 'no_reply') return `Aguarda resposta por ${d.amount} ${UNIT_LABEL[d.unit]}`;
  if (d.mode === 'delay') return `Espera de ${d.amount} ${UNIT_LABEL[d.unit]}`;
  if (d.mode === 'window') return `Até ${(d.days ?? []).map((x: number) => DAY_LABEL[x]).join(', ')} das ${d.from} às ${d.to}`;
  return `Até ${d.at ? new Date(d.at).toLocaleString('pt-BR') : '—'}`;
}

function Counters({ id }: { id: string }) {
  const { stats, openLogs } = useFlow();
  const s = stats[id] ?? {};
  const item = (label: string, outcome: string, n = 0) => (
    <button type="button" className="nodrag af-count" onClick={(e) => { e.stopPropagation(); openLogs(id, outcome); }}>
      <b>{n}</b><span>{label}</span>
    </button>
  );
  return (
    <div className="af-counters">
      {item('Sucessos', 'success', s.success)}
      {item('Alertas', 'alert', s.alert)}
      {item('Erros', 'error', (s.error ?? 0) + (s.canceled ?? 0))}
    </div>
  );
}

function Body({ n }: { n: FlowNode }): ReactNode {
  const { ref, openPicker } = useFlow();
  const add = (label: string) => (
    <button type="button" className="nodrag af-add" onClick={(e) => { e.stopPropagation(); openPicker(n.id); }}>+ {label}</button>
  );
  switch (n.type) {
    case 'trigger':
      return n.data.kind ? <div className="af-item">{triggerText(ref, n.data)}</div> : add('Adicionar gatilho');
    case 'condition':
      return <>{n.data.rules.map((x: any, i: number) => <div key={i} className="af-item">{ruleText(ref, x)}</div>)}{add('Adicionar condição')}</>;
    case 'action':
      return <>{n.data.actions.map((x: any, i: number) => <div key={i} className="af-item">{actionText(ref, x)}</div>)}{add('Adicionar ação')}</>;
    case 'message':
      return (
        <div className="af-item af-msg">
          {n.data.mode === 'template'
            ? <>Modelo: <b>{ref.templates.find((t) => t.name === n.data.template)?.label ?? (n.data.template || 'escolha um modelo')}</b></>
            : (n.data.text?.trim() ? n.data.text : <i>Escreva a mensagem no painel</i>)}
        </div>
      );
    case 'wait':
      return <div className="af-item">{waitText(n.data)}</div>;
    case 'random':
      return null;
    case 'http':
      return <div className="af-item af-mono">{n.data.method} {n.data.url || '—'}{n.data.saveAs ? ` → var.${n.data.saveAs}` : ''}</div>;
    case 'fields':
      return <>{(n.data.ops ?? []).map((o: any, i: number) => (
        <div key={i} className="af-item">{o.target.startsWith('var:') ? `var.${o.target.slice(4)}` : FIELD_TARGET_LABEL[o.target] ?? o.target} = {FIELD_OP_LABEL[o.op] ?? o.op}</div>
      ))}</>;
    case 'ai':
      return <div className="af-item">{n.data.mode === 'classify' ? 'Classifica a conversa e escolhe um caminho' : `Escreve um texto → var.${n.data.saveAs || '?'}`}</div>;
  }
}

/** Bloco do fluxo: título, conteúdo, saídas (cada uma com a sua bolinha) e contadores. */
export const BlockNode = memo(function BlockNode({ id, data, selected }: NodeProps) {
  const n = (data as { n: FlowNode }).n;
  const { removeNode, duplicateNode } = useFlow();
  const meta = BLOCK_META[n.type];
  return (
    <div className={`af-node af-${n.type}${selected ? ' sel' : ''}`} style={{ ['--af-c' as string]: meta.color }}>
      <NodeToolbar isVisible={selected} position={Position.Top} align="end">
        <div className="af-tools">
          <button type="button" title="Duplicar bloco" aria-label="Duplicar bloco" onClick={() => duplicateNode(id)}>⧉</button>
          <button type="button" title="Remover bloco" aria-label="Remover bloco" onClick={() => removeNode(id)}>🗑</button>
        </div>
      </NodeToolbar>
      {n.type !== 'trigger' && <Handle type="target" position={Position.Left} className="af-in" />}
      <div className="af-head"><span className="af-ic">{meta.icon}</span>{meta.title}</div>
      <p className="af-desc">{meta.desc}</p>
      <div className="af-body"><Body n={n} /></div>
      <div className="af-outs">
        {outputsOf(n).map((o) => (
          <div key={o.id} className={`af-out ${o.tone}`}>
            <span>{o.label}</span>
            <Handle type="source" id={o.id} position={Position.Right} className={`af-h ${o.tone}`} />
          </div>
        ))}
      </div>
      <Counters id={id} />
    </div>
  );
});

/** Quando o fluxo ainda não tem gatilho: o "Início" vazio (não é salvo). */
export const StartNode = memo(function StartNode() {
  const { openPicker } = useFlow();
  return (
    <div className="af-node af-trigger af-start" style={{ ['--af-c' as string]: BLOCK_META.trigger.color }}>
      <div className="af-head"><span className="af-ic">▷</span>Início</div>
      <p className="af-desc">O gatilho é responsável por iniciar a automação. Clique para adicionar um gatilho.</p>
      <div className="af-body">
        <button type="button" className="nodrag af-add" onClick={() => openPicker('__start')}>+ Adicionar gatilho</button>
      </div>
    </div>
  );
});

/** Lista de marcar (etiquetas, etapas, usuários) com busca. */
export function CheckList({ items, value, onChange, empty }: {
  items: { id: string; label: string; hint?: string }[]; value: string[]; onChange: (v: string[]) => void; empty?: string;
}) {
  const [q, setQ] = useState('');
  const shown = items.filter((i) => i.label.toLowerCase().includes(q.toLowerCase()));
  if (!items.length) return <p className="muted sm">{empty ?? 'Nada cadastrado ainda.'}</p>;
  return (
    <div className="af-checks">
      {items.length > 6 && <input placeholder="Buscar…" value={q} onChange={(e) => setQ(e.target.value)} />}
      <div className="af-checks-list">
        {shown.map((i) => (
          <label key={i.id} className="af-chk">
            <input type="checkbox" checked={value.includes(i.id)}
              onChange={(e) => onChange(e.target.checked ? [...value, i.id] : value.filter((x) => x !== i.id))} />
            <span>{i.label}{i.hint && <small className="muted"> · {i.hint}</small>}</span>
          </label>
        ))}
      </div>
    </div>
  );
}

export const stageOptions = (r: RefData) =>
  r.pipelines.flatMap((p) => p.stages.map((s) => ({
    id: s.id, label: r.pipelines.length > 1 ? `${p.name} › ${s.name}` : s.name,
    hint: s.kind === 'won' ? 'ganho' : s.kind === 'lost' ? 'perda' : undefined,
  })));
export const tagOptions = (r: RefData) => r.tags.map((t) => ({ id: t.id, label: t.name }));
export const userOptions = (r: RefData, sellersFirst = false) =>
  r.users.filter((u) => u.active)
    .sort((a, b) => (sellersFirst ? Number(b.role === 'seller') - Number(a.role === 'seller') : 0) || a.name.localeCompare(b.name))
    .map((u) => ({ id: u.id, label: u.name, hint: { owner: 'proprietário', admin: 'admin', manager: 'gerente', seller: 'vendedor' }[u.role] }));
