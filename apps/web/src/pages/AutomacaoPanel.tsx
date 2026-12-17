import { useState } from 'react';
import { LEGACY_SOURCES, SOURCES } from '../lib/api';
import {
  ACTIONS, ACTIVITY_LABEL, BLOCK_META, CONDITIONS, DAY_LABEL, FIELD_LABEL, TRIGGERS, WAITS, labelOf,
  type Category, type FlowNode,
} from '../lib/automation';
import { CheckList, stageOptions, tagOptions, userOptions, type RefData } from './AutomacaoBlocks';

/** Janela de escolha com categorias à esquerda (gatilhos, condições, ações, esperas). */
export function CatalogModal({ title, cats, onPick, onClose }: { title?: string; cats: Category[]; onPick: (key: string) => void; onClose: () => void }) {
  const [cat, setCat] = useState(cats[0].key);
  const c = cats.find((x) => x.key === cat) ?? cats[0];
  return (
    <div className="modal-bg" onClick={onClose}>
      <div className="card modal af-cat" role="dialog" aria-label={title ?? c.label} onClick={(e) => e.stopPropagation()}>
        <nav className="af-cat-nav">
          {cats.map((x) => (
            <button key={x.key} type="button" className={x.key === cat ? 'on' : ''} onClick={() => setCat(x.key)}>
              <span aria-hidden>{x.icon}</span> {x.label}
            </button>
          ))}
        </nav>
        <div className="af-cat-main">
          <div className="row between">
            <div><h3>{c.label}</h3><p className="muted sm">{c.hint}</p></div>
            <button type="button" className="icon-btn" aria-label="Fechar" onClick={onClose}>✕</button>
          </div>
          <div className="af-cat-list">
            {c.items.map((i) => (
              <button key={i.key} type="button" className="af-cat-item" disabled={i.soon} onClick={() => onPick(i.key)}>
                <span className="af-cat-ic" aria-hidden>{i.icon}</span>
                <span>
                  <b>{i.label}</b>
                  {i.soon && <span className="badge draft"> Em breve</span>}
                  {i.warn && !i.soon && <span className="badge past_due"> Atenção</span>}
                  <small>{i.desc}</small>
                </span>
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

// ---------- fábricas: item escolhido no catálogo -> dado inicial ----------
export function newRule(key: string): any {
  if (key.startsWith('status:')) return { type: 'status', status: key.slice(7) };
  if (key.startsWith('field:')) {
    const op = key.slice(6);
    return { type: 'field', field: op === 'between' ? 'value' : 'name', op, value: '' };
  }
  switch (key) {
    case 'has_tag': case 'not_has_tag': return { type: key, tagIds: [] };
    case 'in_stage': return { type: key, stageIds: [] };
    case 'has_owner': return { type: key, value: true };
    case 'owner_is': return { type: key, userIds: [] };
    case 'time_window': return { type: key, days: [1, 2, 3, 4, 5], from: '08:00', to: '18:00' };
    default: return { type: key };
  }
}
export function newAction(key: string): any {
  switch (key) {
    case 'add_tags': case 'remove_tags': return { type: key, tagIds: [] };
    case 'distribute': return { type: key, userIds: [] };
    case 'create_activity': return { type: key, activityType: 'task', title: '', dueInHours: 24, assignTo: 'owner' };
    case 'add_note': return { type: key, text: '' };
    case 'set_field': return { type: key, field: 'campaign', value: '' };
    default: return { type: key };
  }
}
export function newWait(key: string): any {
  if (key.startsWith('delay:')) return { mode: 'delay', amount: 1, unit: key.slice(6) };
  if (key === 'window') return { mode: 'window', days: [1, 2, 3, 4, 5], from: '08:00', to: '18:00' };
  const d = new Date(Date.now() + 86400000);
  d.setMinutes(0, 0, 0);
  return { mode: 'until', at: d.toISOString() };
}

function Days({ value, onChange }: { value: number[]; onChange: (v: number[]) => void }) {
  return (
    <div className="af-days" role="group" aria-label="Dias da semana">
      {DAY_LABEL.map((d, i) => (
        <button key={d} type="button" className={value.includes(i) ? 'on' : ''} aria-pressed={value.includes(i)}
          onClick={() => onChange(value.includes(i) ? value.filter((x) => x !== i) : [...value, i].sort())}>{d}</button>
      ))}
    </div>
  );
}
function Hours({ from, to, onChange }: { from: string; to: string; onChange: (from: string, to: string) => void }) {
  return (
    <div className="row af-hours">
      <label>Das <input type="time" value={from} onChange={(e) => onChange(e.target.value || '00:00', to)} /></label>
      <label>às <input type="time" value={to} onChange={(e) => onChange(from, e.target.value || '23:59')} /></label>
    </div>
  );
}
function StageSelect({ r, value, onChange }: { r: RefData; value?: string; onChange: (v: string) => void }) {
  return (
    <select value={value ?? ''} onChange={(e) => onChange(e.target.value)}>
      <option value="" disabled>Escolha a etapa…</option>
      {r.pipelines.map((p) => (
        <optgroup key={p.id} label={p.name}>
          {p.stages.map((s) => <option key={s.id} value={s.id}>{s.name}{s.kind === 'won' ? ' (ganho)' : s.kind === 'lost' ? ' (perda)' : ''}</option>)}
        </optgroup>
      ))}
    </select>
  );
}
function UserSelect({ r, value, onChange, extra }: { r: RefData; value?: string; onChange: (v: string) => void; extra?: [string, string] }) {
  return (
    <select value={value ?? ''} onChange={(e) => onChange(e.target.value)}>
      {!extra && <option value="" disabled>Escolha o usuário…</option>}
      {extra && <option value={extra[0]}>{extra[1]}</option>}
      {userOptions(r).map((u) => <option key={u.id} value={u.id}>{u.label}</option>)}
    </select>
  );
}

function RuleEditor({ r, x, set }: { r: RefData; x: any; set: (v: any) => void }) {
  switch (x.type) {
    case 'has_tag': case 'not_has_tag':
      return <CheckList items={tagOptions(r)} value={x.tagIds} onChange={(tagIds) => set({ ...x, tagIds })} empty="Crie etiquetas no Funil para usar aqui." />;
    case 'in_stage':
      return <CheckList items={stageOptions(r)} value={x.stageIds} onChange={(stageIds) => set({ ...x, stageIds })} />;
    case 'owner_is':
      return <CheckList items={userOptions(r)} value={x.userIds} onChange={(userIds) => set({ ...x, userIds })} />;
    case 'status':
      return (
        <select value={x.status} onChange={(e) => set({ ...x, status: e.target.value })}>
          <option value="open">Em andamento</option><option value="won">Ganho</option><option value="lost">Perdido</option>
        </select>
      );
    case 'has_owner':
      return (
        <select value={String(x.value)} onChange={(e) => set({ ...x, value: e.target.value === 'true' })}>
          <option value="true">Tem responsável</option><option value="false">Não tem responsável</option>
        </select>
      );
    case 'time_window':
      return <><Days value={x.days} onChange={(days) => set({ ...x, days })} /><Hours from={x.from} to={x.to} onChange={(from, to) => set({ ...x, from, to })} /><p className="muted sm">Horário de Brasília.</p></>;
    case 'field':
      return (
        <div className="stack af-tight">
          <div className="row af-2">
            <select value={x.field} aria-label="Campo" onChange={(e) => set({ ...x, field: e.target.value })}>
              {Object.entries(FIELD_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
            <select value={x.op} aria-label="Comparação" onChange={(e) => set({ ...x, op: e.target.value })}>
              <option value="any_of">contém algum de</option><option value="equals">igual a</option><option value="contains">contém</option>
              <option value="has_value">está preenchido</option><option value="empty">está vazio</option>
              <option value="gt">maior que</option><option value="lt">menor que</option><option value="between">entre</option>
            </select>
          </div>
          {!['has_value', 'empty'].includes(x.op) && (
            <div className="row af-2">
              <input aria-label="Valor" value={x.value ?? ''} maxLength={500} placeholder={x.op === 'any_of' ? 'texto1, texto2' : 'valor'} onChange={(e) => set({ ...x, value: e.target.value })} />
              {x.op === 'between' && <input aria-label="Até" value={x.value2 ?? ''} maxLength={100} placeholder="até" onChange={(e) => set({ ...x, value2: e.target.value })} />}
            </div>
          )}
        </div>
      );
    default:
      return null;
  }
}

function ActionEditor({ r, x, set, selfId }: { r: RefData; x: any; set: (v: any) => void; selfId: string }) {
  switch (x.type) {
    case 'add_tags': case 'remove_tags':
      return <CheckList items={tagOptions(r)} value={x.tagIds} onChange={(tagIds) => set({ ...x, tagIds })} empty="Crie etiquetas no Funil para usar aqui." />;
    case 'distribute':
      return <><CheckList items={userOptions(r, true)} value={x.userIds} onChange={(userIds) => set({ ...x, userIds })} /><p className="muted sm">Vai para quem tiver menos leads abertos.</p></>;
    case 'assign_owner':
      return <UserSelect r={r} value={x.userId} onChange={(userId) => set({ ...x, userId })} />;
    case 'move_stage': {
      const lost = r.pipelines.some((p) => p.stages.some((s) => s.id === x.stageId && s.kind === 'lost'));
      return (
        <div className="stack af-tight">
          <StageSelect r={r} value={x.stageId} onChange={(stageId) => set({ ...x, stageId })} />
          {lost && <input placeholder="Motivo da perda" maxLength={300} value={x.lostReason ?? ''} onChange={(e) => set({ ...x, lostReason: e.target.value })} />}
        </div>
      );
    }
    case 'create_activity':
      return (
        <div className="stack af-tight">
          <div className="row af-2">
            <select value={x.activityType} aria-label="Tipo" onChange={(e) => set({ ...x, activityType: e.target.value })}>
              {Object.entries(ACTIVITY_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
            <label className="af-inline">Prazo <input type="number" min={0} max={8760} value={x.dueInHours ?? 0} onChange={(e) => set({ ...x, dueInHours: Math.max(0, Math.min(8760, Number(e.target.value) || 0)) })} /> h</label>
          </div>
          <input placeholder="Título da atividade" maxLength={200} value={x.title} onChange={(e) => set({ ...x, title: e.target.value })} />
          <UserSelect r={r} value={x.assignTo} onChange={(assignTo) => set({ ...x, assignTo })} extra={['owner', 'Responsável pelo lead']} />
        </div>
      );
    case 'add_note':
      return <textarea rows={3} maxLength={2000} placeholder="Texto da nota" value={x.text} onChange={(e) => set({ ...x, text: e.target.value })} />;
    case 'set_field':
      return (
        <div className="row af-2">
          <select value={x.field} aria-label="Campo" onChange={(e) => set({ ...x, field: e.target.value, value: '' })}>
            <option value="campaign">Campanha</option><option value="channel">Origem</option><option value="value">Valor (R$)</option><option value="company">Empresa</option>
          </select>
          {x.field === 'channel'
            ? <select value={x.value} aria-label="Origem" onChange={(e) => set({ ...x, value: e.target.value })}>
                <option value="" disabled>Escolha…</option>
                {SOURCES.filter(([k]) => !LEGACY_SOURCES.has(k)).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select>
            : <input aria-label="Novo valor" value={x.value} maxLength={160} placeholder={x.field === 'value' ? '1500,00' : 'novo valor'} onChange={(e) => set({ ...x, value: e.target.value })} />}
        </div>
      );
    case 'start_automation':
      return (
        <select value={x.automationId ?? ''} onChange={(e) => set({ ...x, automationId: e.target.value })}>
          <option value="" disabled>Escolha a automação…</option>
          {r.automations.filter((a) => a.id !== selfId).map((a) => <option key={a.id} value={a.id}>{a.name}{a.enabled ? '' : ' (desligada)'}</option>)}
        </select>
      );
    default:
      return null;
  }
}

/** Painel à esquerda do fluxo: configura o bloco selecionado. */
export function Inspector({ node, r, selfId, onChange, onRemove, onClose, onPick }: {
  node: FlowNode; r: RefData; selfId: string;
  onChange: (data: any) => void; onRemove: () => void; onClose: () => void; onPick: () => void;
}) {
  const d = node.data;
  const meta = BLOCK_META[node.type];
  const listEditor = (key: 'rules' | 'actions', cats: Category[], Editor: (p: any) => JSX.Element | null, addLabel: string) => (
    <>
      {d[key].map((x: any, i: number) => (
        <div key={i} className="af-rule">
          <div className="row between"><b className="sm">{labelOf(cats, x.type === 'status' ? `status:${x.status}` : x.type === 'field' ? `field:${x.op}` : x.type)}</b>
            <button type="button" className="icon-btn" aria-label="Remover" onClick={() => onChange({ ...d, [key]: d[key].filter((_: any, j: number) => j !== i) })}>✕</button></div>
          <Editor r={r} x={x} selfId={selfId} set={(v: any) => onChange({ ...d, [key]: d[key].map((y: any, j: number) => (j === i ? v : y)) })} />
        </div>
      ))}
      <button type="button" className="secondary af-addbtn" onClick={onPick}>+ {addLabel}</button>
    </>
  );
  const vars = ['{{nome}}', '{{primeiro_nome}}', '{{empresa}}'];
  const tpl = r.templates.find((t) => t.name === d.template);
  return (
    <aside className="af-panel" aria-label="Configurar bloco">
      <div className="row between">
        <button type="button" className="link-btn" onClick={onClose}>← Blocos</button>
        <button type="button" className="link-btn danger-text" onClick={onRemove}>Remover bloco</button>
      </div>
      <h3><span aria-hidden>{meta.icon}</span> {meta.title}</h3>
      <p className="muted sm">{meta.desc}</p>

      {node.type === 'trigger' && (
        <div className="stack">
          <div className="af-rule"><b className="sm">{d.kind ? labelOf(TRIGGERS, d.kind) : 'Sem gatilho'}</b>
            <button type="button" className="secondary sm" onClick={onPick}>Trocar gatilho</button></div>
          {d.kind === 'stage_changed' && <><label className="sm">Etapas (vazio = qualquer etapa)</label>
            <CheckList items={stageOptions(r)} value={d.stageIds ?? []} onChange={(stageIds) => onChange({ ...d, stageIds })} /></>}
          {(d.kind === 'tag_added' || d.kind === 'tag_removed') && <><label className="sm">Etiquetas (vazio = qualquer etiqueta)</label>
            <CheckList items={tagOptions(r)} value={d.tagIds ?? []} onChange={(tagIds) => onChange({ ...d, tagIds })} /></>}
          {d.kind === 'message_received' && (
            <label className="af-chk"><input type="checkbox" checked={!!d.firstOnly} onChange={(e) => onChange({ ...d, firstOnly: e.target.checked })} />
              <span>Só no primeiro contato (primeira mensagem do contato)</span></label>
          )}
          {d.kind === 'manual' && <p className="muted sm">Execute pelo botão "⚡ Executar automação" na página do lead.</p>}
        </div>
      )}

      {node.type === 'condition' && (
        <div className="stack">
          <label className="sm">Seguir pelo "sim" quando
            <select value={d.mode} onChange={(e) => onChange({ ...d, mode: e.target.value })}>
              <option value="all">todas as condições forem verdadeiras</option>
              <option value="any">alguma condição for verdadeira</option>
            </select>
          </label>
          {listEditor('rules', CONDITIONS, RuleEditor, 'Adicionar condição')}
        </div>
      )}

      {node.type === 'action' && <div className="stack">{listEditor('actions', ACTIONS, ActionEditor, 'Adicionar ação')}<p className="muted sm">As ações rodam em ordem. Se alguma falhar, nada deste bloco é gravado e o fluxo segue pela saída de erro.</p></div>}

      {node.type === 'message' && (
        <div className="stack">
          <div className="af-seg" role="radiogroup" aria-label="Tipo de mensagem">
            <button type="button" role="radio" aria-checked={d.mode === 'text'} className={d.mode === 'text' ? 'on' : ''} onClick={() => onChange({ ...d, mode: 'text' })}>Texto</button>
            <button type="button" role="radio" aria-checked={d.mode === 'template'} className={d.mode === 'template' ? 'on' : ''} onClick={() => onChange({ ...d, mode: 'template' })}>Modelo aprovado</button>
          </div>
          {d.mode === 'text' ? (
            <>
              <textarea rows={6} maxLength={4096} placeholder="Olá {{primeiro_nome}}! …" value={d.text ?? ''} onChange={(e) => onChange({ ...d, text: e.target.value })} />
              <div className="row wrap af-vars">{vars.map((v) => <button key={v} type="button" className="secondary sm" onClick={() => onChange({ ...d, text: `${d.text ?? ''}${v}` })}>{v}</button>)}</div>
              <p className="muted sm">Texto livre só sai se o cliente falou com você nas últimas 24 h. Fora disso, use um modelo aprovado (ou ligue a saída de erro).</p>
            </>
          ) : (
            <>
              <select value={d.template ?? ''} onChange={(e) => { const t = r.templates.find((x) => x.name === e.target.value); onChange({ ...d, template: e.target.value, language: t?.language, params: Array.from({ length: t?.params ?? 0 }, (_, i) => d.params?.[i] ?? '') }); }}>
                <option value="" disabled>{r.templates.length ? 'Escolha o modelo…' : 'Cadastre modelos no Atendimento'}</option>
                {r.templates.map((t) => <option key={t.name} value={t.name}>{t.label}</option>)}
              </select>
              {tpl && Array.from({ length: tpl.params }, (_, i) => (
                <input key={i} placeholder={`Variável {{${i + 1}}} (ex.: {{primeiro_nome}})`} maxLength={1024} value={d.params?.[i] ?? ''}
                  onChange={(e) => { const p = Array.from({ length: tpl.params }, (_, j) => d.params?.[j] ?? ''); p[i] = e.target.value; onChange({ ...d, params: p }); }} />
              ))}
            </>
          )}
          <p className="muted sm">Sai pelo número da última conversa com o contato (ou o número padrão).</p>
        </div>
      )}

      {node.type === 'wait' && (
        <div className="stack">
          <select aria-label="Tipo de espera" value={d.mode === 'delay' ? `delay:${d.unit}` : d.mode} onChange={(e) => onChange(newWait(e.target.value))}>
            {WAITS[0].items.map((i) => <option key={i.key} value={i.key}>{i.label}</option>)}
          </select>
          {d.mode === 'delay' && (
            <label className="af-inline">Esperar <input type="number" min={1} max={100000} value={d.amount} onChange={(e) => onChange({ ...d, amount: Math.max(1, Math.min(100000, Number(e.target.value) || 1)) })} /> {({ seconds: 'segundos', minutes: 'minutos', hours: 'horas', days: 'dias' } as Record<string, string>)[d.unit]}</label>
          )}
          {d.mode === 'window' && <><Days value={d.days} onChange={(days) => onChange({ ...d, days })} /><Hours from={d.from} to={d.to} onChange={(from, to) => onChange({ ...d, from, to })} /><p className="muted sm">Se já estiver no horário, segue na hora.</p></>}
          {d.mode === 'until' && (
            <input type="datetime-local" value={toLocal(d.at)} onChange={(e) => e.target.value && onChange({ ...d, at: new Date(e.target.value).toISOString() })} />
          )}
        </div>
      )}

      {node.type === 'random' && (
        <div className="stack">
          {d.branches.map((b: any, i: number) => (
            <div key={b.id} className="row af-branch">
              <input aria-label="Nome do caminho" maxLength={30} value={b.label} onChange={(e) => onChange({ ...d, branches: d.branches.map((x: any, j: number) => (j === i ? { ...x, label: e.target.value } : x)) })} />
              <label className="af-inline"><input type="number" min={0} max={100} value={b.weight} onChange={(e) => onChange({ ...d, branches: d.branches.map((x: any, j: number) => (j === i ? { ...x, weight: Math.max(0, Math.min(100, Number(e.target.value) || 0)) } : x)) })} />%</label>
              <button type="button" className="icon-btn" aria-label="Remover caminho" disabled={d.branches.length <= 2} onClick={() => onChange({ ...d, branches: d.branches.filter((_: any, j: number) => j !== i) })}>✕</button>
            </div>
          ))}
          <button type="button" className="secondary af-addbtn" disabled={d.branches.length >= 6} onClick={() => {
            const used = new Set(d.branches.map((b: any) => b.id));
            const id = 'abcdef'.split('').find((x) => !used.has(x))!;
            onChange({ ...d, branches: [...d.branches, { id, label: id.toUpperCase(), weight: 0 }] });
          }}>+ Adicionar ramificação</button>
          <p className="muted sm">Soma: {d.branches.reduce((s: number, b: any) => s + b.weight, 0)}% (é proporcional; não precisa fechar 100).</p>
        </div>
      )}
    </aside>
  );
}

function toLocal(iso?: string) {
  if (!iso) return '';
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}
