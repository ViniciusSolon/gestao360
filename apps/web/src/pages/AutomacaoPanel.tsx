import { useState } from 'react';
import { LEGACY_SOURCES, SOURCES, api, useSubmit } from '../lib/api';
import {
  ACTIONS, ACTIVITY_LABEL, BLOCK_META, CONDITIONS, DAY_LABEL, FIELD_LABEL, FIELD_OP_LABEL, FIELD_TARGET_LABEL, TRIGGERS, VAR_HELP, WAITS, labelOf,
  type Automation, type Category, type FlowNode,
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
    case 'notify': return { type: key, to: 'owner', title: '', body: '' };
    case 'delete_lead': return { type: key, confirm: '' };
    default: return { type: key };
  }
}
export function newWait(key: string): any {
  if (key.startsWith('delay:')) return { mode: 'delay', amount: 1, unit: key.slice(6) };
  if (key === 'no_reply') return { mode: 'no_reply', amount: 1, unit: 'days' };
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
    case 'notify':
      return (
        <div className="stack af-tight">
          <select value={x.to} aria-label="Quem recebe" onChange={(e) => set({ ...x, to: e.target.value })}>
            <option value="owner">Responsável pelo lead</option><option value="managers">Gerentes e administradores</option><option value="users">Usuários escolhidos</option>
          </select>
          {x.to === 'users' && <CheckList items={userOptions(r)} value={x.userIds ?? []} onChange={(userIds) => set({ ...x, userIds })} />}
          <input placeholder="Título (ex.: Lead {{nome}} parou de responder)" maxLength={200} value={x.title} onChange={(e) => set({ ...x, title: e.target.value })} />
          <textarea rows={2} maxLength={1000} placeholder="Detalhes (opcional)" value={x.body ?? ''} onChange={(e) => set({ ...x, body: e.target.value })} />
          <p className="muted sm">Aparece no sino 🔔 de quem recebe.</p>
        </div>
      );
    case 'delete_lead':
      return (
        <div className="stack af-tight af-danger">
          <p className="sm"><b>Atenção:</b> o lead, as conversas ligadas a ele e o histórico são apagados de vez. Não dá para desfazer. Fica registrado na auditoria.</p>
          <label className="sm">Digite <b>APAGAR</b> para confirmar
            <input value={x.confirm ?? ''} maxLength={10} aria-label="Confirmação" onChange={(e) => set({ ...x, confirm: e.target.value.toUpperCase() })} /></label>
          <p className="muted sm">Depois de apagar, as próximas ações do bloco não rodam e o fluxo termina.</p>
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
export function Inspector({ node, r, selfId, auto, onAuto, onChange, onRemove, onClose, onPick }: {
  node: FlowNode; r: RefData; selfId: string; auto: Automation; onAuto: (a: Partial<Automation>) => void;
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
          {d.kind === 'scheduled' && <ScheduleEditor d={d} onChange={onChange} />}
          {d.kind === 'birthday' && (
            <label className="af-inline sm">Disparar às <input type="time" value={d.time ?? '09:00'} onChange={(e) => onChange({ ...d, time: e.target.value || '09:00' })} /> (Brasília)</label>
          )}
          {(d.kind === 'scheduled' || d.kind === 'birthday') && (
            <>
              <label className="sm">Leads que entram
                <select value={d.leadStatus ?? 'open'} onChange={(e) => onChange({ ...d, leadStatus: e.target.value })}>
                  <option value="open">Em andamento</option><option value="won">Ganhos</option><option value="lost">Perdidos</option><option value="any">Todos</option>
                </select>
              </label>
              <label className="sm">Só nestas etapas (vazio = todas)</label>
              <CheckList items={stageOptions(r)} value={d.stageIds ?? []} onChange={(stageIds) => onChange({ ...d, stageIds })} />
              <label className="sm">Só com estas etiquetas (vazio = qualquer)</label>
              <CheckList items={tagOptions(r)} value={d.tagIds ?? []} onChange={(tagIds) => onChange({ ...d, tagIds })} empty="Sem etiquetas cadastradas." />
              <p className="muted sm">{d.kind === 'birthday' ? 'Usa a data de nascimento do lead. Quem faz 29/02 entra em 28/02 nos anos não bissextos.' : 'Até 1.000 leads por disparo. Cada lead entra uma vez por horário.'}</p>
            </>
          )}
          {d.kind === 'conversation_closed' && <p className="muted sm">Dispara quando alguém marca o atendimento (WhatsApp ou e-mail) como finalizado.</p>}
          {d.kind === 'connection_lost' && (
            <>
              <label className="sm">Só estes números (vazio = qualquer um)</label>
              <CheckList items={r.numbers.map((n) => ({ id: n.id, label: n.name }))} value={d.numberIds ?? []} onChange={(numberIds) => onChange({ ...d, numberIds })} empty="Nenhum número conectado." />
              <p className="muted sm">Não há lead neste gatilho: use "Enviar notificação" (gerentes ou usuários), esperas, condições de horário, randomizador ou API. Variáveis: {'{{conexao.nome}}'}, {'{{conexao.numero}}'}, {'{{conexao.motivo}}'}.</p>
            </>
          )}
          {d.kind === 'webhook_in' && <WebhookBox auto={auto} onAuto={onAuto} d={d} onChange={onChange} />}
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
            {WAITS.flatMap((c) => c.items).map((i) => <option key={i.key} value={i.key}>{i.label}</option>)}
          </select>
          {d.mode === 'no_reply' && (
            <>
              <div className="row af-2">
                <label className="af-inline">Prazo <input type="number" min={1} max={100000} value={d.amount} onChange={(e) => onChange({ ...d, amount: Math.max(1, Math.min(100000, Number(e.target.value) || 1)) })} /></label>
                <select aria-label="Unidade" value={d.unit} onChange={(e) => onChange({ ...d, unit: e.target.value })}>
                  <option value="minutes">minutos</option><option value="hours">horas</option><option value="days">dias</option>
                </select>
              </div>
              <p className="muted sm">Se o contato mandar mensagem no WhatsApp dentro do prazo, segue por "Respondeu" na hora. Se não, segue por "Parou de responder".</p>
            </>
          )}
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
      {node.type === 'http' && (
        <div className="stack">
          <div className="row af-2">
            <select aria-label="Método" value={d.method} onChange={(e) => onChange({ ...d, method: e.target.value })}>
              {['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((m) => <option key={m}>{m}</option>)}
            </select>
            <input aria-label="Endereço" placeholder="https://…" maxLength={2000} value={d.url} onChange={(e) => onChange({ ...d, url: e.target.value })} />
          </div>
          <label className="sm">Cabeçalhos</label>
          {(d.headers ?? []).map((h: any, i: number) => (
            <div key={i} className="row af-branch">
              <input aria-label="Nome do cabeçalho" placeholder="Authorization" maxLength={60} value={h.name} onChange={(e) => onChange({ ...d, headers: d.headers.map((x: any, j: number) => (j === i ? { ...x, name: e.target.value.replace(/[^A-Za-z0-9-]/g, '') } : x)) })} />
              <input aria-label="Valor do cabeçalho" maxLength={2000} value={h.value} onChange={(e) => onChange({ ...d, headers: d.headers.map((x: any, j: number) => (j === i ? { ...x, value: e.target.value.replace(/[\r\n]/g, '') } : x)) })} />
              <button type="button" className="icon-btn" aria-label="Remover cabeçalho" onClick={() => onChange({ ...d, headers: d.headers.filter((_: any, j: number) => j !== i) })}>✕</button>
            </div>
          ))}
          <button type="button" className="secondary af-addbtn" disabled={(d.headers ?? []).length >= 10} onClick={() => onChange({ ...d, headers: [...(d.headers ?? []), { name: '', value: '' }] })}>+ Cabeçalho</button>
          <p className="muted sm">⚠ Cabeçalhos (como chaves de API) ficam visíveis para gerentes que abrem esta automação.</p>
          {d.method !== 'GET' && <textarea rows={5} maxLength={8000} className="af-mono" placeholder={'{"nome": "{{nome}}", "telefone": "{{lead.telefone}}"}'} value={d.body ?? ''} onChange={(e) => onChange({ ...d, body: e.target.value })} />}
          <VarInput label="Guardar a resposta em" value={d.saveAs} onChange={(saveAs) => onChange({ ...d, saveAs })} />
          <p className="muted sm">Só https. Endereços internos ou privados são bloqueados. Espera até 10 s e lê até 64 KB. Resposta fora de 2xx segue pela saída de erro. Use {'{{var.' + (d.saveAs || 'resposta') + '.body.campo}}'} nos próximos blocos.</p>
        </div>
      )}

      {node.type === 'fields' && <FieldOps d={d} onChange={onChange} />}

      {node.type === 'ai' && (
        <div className="stack">
          <div className="af-seg" role="radiogroup" aria-label="O que a IA faz">
            <button type="button" role="radio" aria-checked={d.mode === 'classify'} className={d.mode === 'classify' ? 'on' : ''} onClick={() => onChange({ ...d, mode: 'classify', options: d.options?.length ? d.options : [{ id: 'a', label: '' }, { id: 'b', label: '' }] })}>Escolher caminho</button>
            <button type="button" role="radio" aria-checked={d.mode === 'text'} className={d.mode === 'text' ? 'on' : ''} onClick={() => onChange({ ...d, mode: 'text', saveAs: d.saveAs || 'texto_ia' })}>Escrever texto</button>
          </div>
          <textarea rows={5} maxLength={4000} placeholder={d.mode === 'classify' ? 'Ex.: Pela conversa, o cliente quer comprar agora?' : 'Ex.: Escreva uma mensagem curta de follow-up para {{primeiro_nome}}'} value={d.prompt ?? ''} onChange={(e) => onChange({ ...d, prompt: e.target.value })} />
          {d.mode === 'classify' ? (
            <>
              <label className="sm">Caminhos (a IA escolhe um)</label>
              {(d.options ?? []).map((o: any, i: number) => (
                <div key={o.id} className="row af-branch">
                  <input aria-label="Nome do caminho" maxLength={60} value={o.label} onChange={(e) => onChange({ ...d, options: d.options.map((x: any, j: number) => (j === i ? { ...x, label: e.target.value } : x)) })} />
                  <button type="button" className="icon-btn" aria-label="Remover caminho" disabled={d.options.length <= 2} onClick={() => onChange({ ...d, options: d.options.filter((_: any, j: number) => j !== i) })}>✕</button>
                </div>
              ))}
              <button type="button" className="secondary af-addbtn" disabled={(d.options ?? []).length >= 6} onClick={() => {
                const used = new Set((d.options ?? []).map((o: any) => o.id));
                const id = 'abcdefgh'.split('').find((x) => !used.has(x))!;
                onChange({ ...d, options: [...(d.options ?? []), { id, label: '' }] });
              }}>+ Caminho</button>
            </>
          ) : <VarInput label="Guardar o texto em" value={d.saveAs} onChange={(saveAs) => onChange({ ...d, saveAs })} />}
          <p className="muted sm">Usa o LeverAI com os dados do lead e as últimas mensagens. Cada chamada conta no consumo de IA da empresa (limite de 500 por dia).</p>
        </div>
      )}

      {(node.type === 'message' || node.type === 'http' || node.type === 'fields' || node.type === 'ai' || node.type === 'action') && (
        <details className="af-vars-help"><summary className="sm">Variáveis disponíveis</summary><p className="muted sm af-mono">{VAR_HELP}</p></details>
      )}
    </aside>
  );
}

function VarInput({ label, value, onChange }: { label: string; value?: string; onChange: (v: string | undefined) => void }) {
  return (
    <label className="af-inline sm">{label} var.
      <input aria-label={label} maxLength={31} value={value ?? ''} placeholder="nome"
        onChange={(e) => onChange(e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '') || undefined)} />
    </label>
  );
}

const NO_B = new Set(['upper', 'lower', 'trim', 'set']);
function FieldOps({ d, onChange }: { d: any; onChange: (d: any) => void }) {
  const ops: any[] = d.ops ?? [];
  const set = (i: number, v: any) => onChange({ ...d, ops: ops.map((x, j) => (j === i ? v : x)) });
  return (
    <div className="stack">
      {ops.map((o, i) => {
        const isVar = o.target.startsWith('var:');
        return (
          <div key={i} className="af-rule stack af-tight">
            <div className="row between"><b className="sm">Operação {i + 1}</b>
              <button type="button" className="icon-btn" aria-label="Remover operação" onClick={() => onChange({ ...d, ops: ops.filter((_, j) => j !== i) })}>✕</button></div>
            <div className="row af-2">
              <select aria-label="Onde guardar" value={isVar ? 'var' : o.target} onChange={(e) => set(i, { ...o, target: e.target.value === 'var' ? 'var:resultado' : e.target.value })}>
                <option value="var">Variável</option>
                {Object.entries(FIELD_TARGET_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select>
              {isVar && <input aria-label="Nome da variável" maxLength={31} value={o.target.slice(4)} onChange={(e) => set(i, { ...o, target: `var:${e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '') || 'resultado'}` })} />}
            </div>
            <select aria-label="Operação" value={o.op} onChange={(e) => set(i, { ...o, op: e.target.value })}>
              {Object.entries(FIELD_OP_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
            <input aria-label="Valor A" maxLength={1000} placeholder={o.op.startsWith('date') ? 'Data (ex.: {{hoje}} ou 25/12/2026)' : 'A (texto, número ou {{variável}})'} value={o.a ?? ''} onChange={(e) => set(i, { ...o, a: e.target.value })} />
            {!NO_B.has(o.op) && <input aria-label="Valor B" maxLength={1000}
              placeholder={o.op === 'replace' ? 'Trocar este texto…' : o.op === 'date_add_days' ? 'Dias (ex.: 7 ou -3)' : o.op === 'date_format' ? 'Formato (ex.: DD/MM/AAAA)' : 'B'}
              value={o.b ?? ''} onChange={(e) => set(i, { ...o, b: e.target.value })} />}
            {o.op === 'replace' && <input aria-label="Valor C" maxLength={1000} placeholder="…por este" value={o.c ?? ''} onChange={(e) => set(i, { ...o, c: e.target.value })} />}
          </div>
        );
      })}
      <button type="button" className="secondary af-addbtn" disabled={ops.length >= 20} onClick={() => onChange({ ...d, ops: [...ops, { target: 'var:resultado', op: 'set', a: '' }] })}>+ Operação</button>
      <p className="muted sm">Rodam em ordem; uma pode usar o resultado da anterior com {'{{var.nome}}'}. Números aceitam vírgula (1.500,50). Divisão por zero segue pela saída de erro.</p>
    </div>
  );
}

function ScheduleEditor({ d, onChange }: { d: any; onChange: (d: any) => void }) {
  const sc = d.schedule ?? { mode: 'daily', time: '09:00' };
  const set = (v: any) => onChange({ ...d, schedule: { ...sc, ...v } });
  return (
    <div className="stack af-tight">
      <div className="row af-2">
        <select aria-label="Frequência" value={sc.mode} onChange={(e) => {
          const mode = e.target.value;
          const t = new Date(Date.now() + 86400000); t.setHours(9, 0, 0, 0);
          set({ mode, days: mode === 'weekly' ? (sc.days ?? [1]) : undefined, dayOfMonth: mode === 'monthly' ? (sc.dayOfMonth ?? 1) : undefined, at: mode === 'once' ? (sc.at ?? t.toISOString()) : undefined });
        }}>
          <option value="daily">Todo dia</option><option value="weekly">Toda semana</option><option value="monthly">Todo mês</option><option value="once">Uma vez</option>
        </select>
        {sc.mode !== 'once' && <input type="time" aria-label="Horário" value={sc.time ?? '09:00'} onChange={(e) => set({ time: e.target.value || '09:00' })} />}
      </div>
      {sc.mode === 'weekly' && <Days value={sc.days ?? []} onChange={(days) => set({ days })} />}
      {sc.mode === 'monthly' && (
        <label className="af-inline sm">No dia <input type="number" min={1} max={31} value={sc.dayOfMonth ?? 1} onChange={(e) => set({ dayOfMonth: Math.max(1, Math.min(31, Number(e.target.value) || 1)) })} /> (se o mês for menor, roda no último dia)</label>
      )}
      {sc.mode === 'once' && <input type="datetime-local" aria-label="Data e hora" value={toLocal(sc.at)} onChange={(e) => e.target.value && set({ at: new Date(e.target.value).toISOString() })} />}
      <p className="muted sm">Horário de Brasília. Só conta a partir de quando a automação for ligada.</p>
    </div>
  );
}

function WebhookBox({ auto, onAuto, d, onChange }: { auto: Automation; onAuto: (a: Partial<Automation>) => void; d: any; onChange: (d: any) => void }) {
  const [key, setKey] = useState<string | null>(null);
  const [rate, setRate] = useState(String(auto.webhook?.ratePerMin ?? 60));
  const wh = auto.webhook;
  const url = `${window.location.origin}${wh?.path ?? `/api/webhooks/automacoes/${auto.id}`}`;
  const saved = auto.triggerType === 'webhook_in';
  const gen = useSubmit(async () => {
    if (wh?.hasKey && !window.confirm('Trocar a chave? A chave atual para de funcionar na hora.')) return;
    const r = await api<{ key: string; automation: Automation }>(`/automations/${auto.id}/webhook-key`, { method: 'POST', body: {} });
    setKey(r.key);
    onAuto(r.automation);
  });
  const del = useSubmit(async () => {
    if (!window.confirm('Apagar a chave? A URL para de aceitar chamadas.')) return;
    const r = await api<{ automation: Automation }>(`/automations/${auto.id}/webhook-key`, { method: 'DELETE' });
    setKey(null);
    onAuto(r.automation);
  });
  const saveRate = useSubmit(async () => {
    const r = await api<{ automation: Automation }>(`/automations/${auto.id}/webhook`, { method: 'PATCH', body: { ratePerMin: Math.max(1, Math.min(600, Number(rate) || 60)) } });
    onAuto(r.automation);
  });
  const copy = (t: string) => navigator.clipboard?.writeText(t).catch(() => undefined);
  return (
    <div className="stack af-tight">
      <label className="af-chk"><input type="checkbox" checked={d.createLead !== false} onChange={(e) => onChange({ ...d, createLead: e.target.checked })} />
        <span>Criar o lead quando não achar pelo telefone ou e-mail</span></label>
      {!saved ? <p className="muted sm">Salve a automação com este gatilho para gerar a URL e a chave.</p> : (
        <>
          <label className="sm">URL (POST, corpo JSON)</label>
          <div className="row af-2"><input readOnly className="af-mono" value={url} aria-label="URL do webhook" /><button type="button" className="secondary sm" onClick={() => copy(url)}>Copiar</button></div>
          {key ? (
            <div className="af-key" role="status">
              <b className="sm">Chave (aparece só agora — guarde):</b>
              <div className="row af-2"><input readOnly className="af-mono" value={key} aria-label="Chave do webhook" /><button type="button" className="secondary sm" onClick={() => copy(key)}>Copiar</button></div>
            </div>
          ) : <p className="sm">{wh?.hasKey ? <>Chave ativa terminando em <b className="af-mono">…{wh.keyHint}</b></> : 'Ainda sem chave: a URL recusa chamadas.'}</p>}
          <div className="row wrap">
            <button type="button" className="secondary sm" disabled={gen.busy} onClick={() => gen.run()}>{wh?.hasKey ? 'Trocar chave' : 'Gerar chave'}</button>
            {wh?.hasKey && <button type="button" className="link-btn danger-text sm" disabled={del.busy} onClick={() => del.run()}>Apagar chave</button>}
          </div>
          <div className="row wrap af-rate">
            <label className="af-inline sm">Limite <input type="number" min={1} max={600} value={rate} onChange={(e) => setRate(e.target.value)} /> por minuto</label>
            <button type="button" className="secondary sm" disabled={saveRate.busy || Number(rate) === wh?.ratePerMin} onClick={() => saveRate.run()}>Salvar limite</button>
          </div>
          {(gen.error || del.error || saveRate.error) && <p className="error sm">{gen.error || del.error || saveRate.error}</p>}
          <p className="muted sm">Envie a chave no cabeçalho <span className="af-mono">X-Api-Key</span>. Opcional: <span className="af-mono">Idempotency-Key</span> para não duplicar. Campos usados para achar o lead: <span className="af-mono">telefone/phone</span>, <span className="af-mono">email</span>, <span className="af-mono">nome/name</span>. Tudo do corpo fica em {'{{webhook.campo}}'}.</p>
        </>
      )}
    </div>
  );
}

function toLocal(iso?: string) {
  if (!iso) return '';
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}
