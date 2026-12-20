import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  Background, Controls, MiniMap, ReactFlow, ReactFlowProvider, useEdgesState, useNodesState, useReactFlow,
  type Connection, type Edge, type Node,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { api, dateTimeBR, useApi, useSubmit } from '../lib/api';
import { useSession } from '../lib/session';
import { currentTheme, type Theme } from '../lib/theme';
import {
  ACTIONS, BLOCKS, CONDITIONS, TEMPLATES, TRIGGERS, WAITS, autoLayout, exportJson, labelOf, newNode, parseImport,
  type Automation, type AutomationSummary, type FlowNode, type Graph, type NodeType, type Stats, type Template,
} from '../lib/automation';
import { BlockNode, FlowContext, StartNode, type FlowCtx, type RefData } from './AutomacaoBlocks';
import { CatalogModal, Inspector, newAction, newRule, newWait } from './AutomacaoPanel';

/**
 * Automações: lista à esquerda (por grupo), fluxo visual no meio e o painel do bloco.
 * Ativar/desativar, salvar, histórico de alterações, editar, duplicar, exportar, nova automação,
 * organizar layout e remover ficam na barra de cima do fluxo.
 */
const NODE_TYPES = { block: BlockNode, start: StartNode };

/** Acompanha o tema da tela (Mirage/Classic) para o fluxo usar as mesmas cores. */
function useDocTheme(): Theme {
  const [t, setT] = useState<Theme>(currentTheme);
  useEffect(() => {
    const o = new MutationObserver(() => setT(currentTheme()));
    o.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => o.disconnect();
  }, []);
  return t;
}
const NO_GROUP = 'Sem grupo';

export function Automacoes() {
  const { id } = useParams();
  const nav = useNavigate();
  const list = useApi<{ automations: AutomationSummary[] }>('/automations');
  const [creating, setCreating] = useState<null | { group?: string }>(null);
  const autos = list.data?.automations ?? [];

  return (
    <div className="af-shell">
      <AutoList autos={autos} currentId={id} onNew={() => setCreating({})} reload={list.reload} />
      <section className="af-main">
        {list.error && <p className="error">{list.error.message}</p>}
        {id
          ? <ReactFlowProvider key={id}><Editor id={id} autos={autos} onListChanged={list.reload} onNew={() => setCreating({})} /></ReactFlowProvider>
          : <Home autos={autos} loading={list.loading} onNew={(group) => setCreating({ group })} />}
      </section>
      {creating && (
        <CreateWizard
          groups={groupsOf(autos)} initialGroup={creating.group}
          onClose={() => setCreating(null)}
          onCreated={(a) => { setCreating(null); list.reload(); nav(`/app/automacoes/${a.id}`); }}
        />
      )}
    </div>
  );
}

const groupsOf = (autos: AutomationSummary[]) => [...new Set(autos.map((a) => a.group).filter((g): g is string => !!g))].sort();

function AutoList({ autos, currentId, onNew, reload }: { autos: AutomationSummary[]; currentId?: string; onNew: () => void; reload: () => void }) {
  const [q, setQ] = useState('');
  const [closed, setClosed] = useState<Set<string>>(new Set());
  const nav = useNavigate();
  const shown = autos.filter((a) => a.name.toLowerCase().includes(q.toLowerCase()));
  const groups = [...new Set(shown.map((a) => a.group ?? NO_GROUP))].sort((a, b) => (a === NO_GROUP ? 1 : b === NO_GROUP ? -1 : a.localeCompare(b)));
  const dup = useSubmit(async (id: string) => {
    const r = await api<{ automation: Automation }>(`/automations/${id}/duplicate`, { method: 'POST' });
    reload();
    nav(`/app/automacoes/${r.automation.id}`);
  });
  return (
    <aside className="af-list" aria-label="Automações">
      <div className="row between"><h2><Link to="/app/automacoes">Automações</Link></h2></div>
      <input type="search" placeholder="Buscar…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Buscar automação" />
      <button type="button" onClick={onNew}>+ Adicionar automação</button>
      {dup.error && <p className="error sm">{dup.error}</p>}
      {groups.map((g) => (
        <div key={g} className="af-group">
          <button type="button" className="af-group-h" aria-expanded={!closed.has(g)}
            onClick={() => setClosed((s) => { const n = new Set(s); if (n.has(g)) n.delete(g); else n.add(g); return n; })}>
            {g} <span aria-hidden>{closed.has(g) ? '›' : '⌄'}</span>
          </button>
          {!closed.has(g) && shown.filter((a) => (a.group ?? NO_GROUP) === g).map((a) => (
            <div key={a.id} className={`af-li${a.id === currentId ? ' on' : ''}`}>
              <Link to={`/app/automacoes/${a.id}`} title={a.name}>
                <span className={`af-dot${a.enabled ? ' on' : ''}`} aria-label={a.enabled ? 'Ligada' : 'Desligada'} />
                <span className="af-li-name">{a.name}</span>
              </Link>
              <button type="button" className="icon-btn" title="Duplicar" aria-label={`Duplicar ${a.name}`} disabled={dup.busy} onClick={() => dup.run(a.id)}>⧉</button>
            </div>
          ))}
        </div>
      ))}
      {!autos.length && <p className="muted sm">Nenhuma automação ainda.</p>}
    </aside>
  );
}

function Home({ autos, loading, onNew }: { autos: AutomationSummary[]; loading: boolean; onNew: (group?: string) => void }) {
  const [q, setQ] = useState('');
  const groups = groupsOf(autos);
  const shown = autos.filter((a) => a.name.toLowerCase().includes(q.toLowerCase()) || (a.description ?? '').toLowerCase().includes(q.toLowerCase()));
  return (
    <div className="card af-home">
      <div className="row between wrap">
        <div><h2>Fluxo de automações</h2><p className="muted sm">Gatilho → condições → ações, mensagens e esperas. Tudo roda sozinho, 24 h.</p></div>
        <input type="search" placeholder="Pesquisar…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Pesquisar automações" />
      </div>
      <div className="af-cards">
        <div className="af-card af-new">
          <b>Criar nova automação</b>
          <p className="muted sm">Crie sua nova automação e aumente seus resultados.</p>
          <div className="stack af-tight">
            {groups.map((g) => <button key={g} type="button" className="secondary sm" onClick={() => onNew(g)}>⏷ {g}</button>)}
          </div>
          <button type="button" className="secondary" onClick={() => onNew()}>⊕ Criar nova automação</button>
        </div>
        {loading && !autos.length && <p className="muted">Carregando…</p>}
        {shown.map((a) => (
          <div key={a.id} className="af-card">
            <div className="af-mini" aria-hidden><span /><span /><span /></div>
            <div className="row between"><b>{a.name}</b><span className={`badge ${a.enabled ? 'active' : 'draft'}`}>{a.enabled ? 'Ligada' : 'Desligada'}</span></div>
            <p className="muted sm">{a.description || labelOf(TRIGGERS, a.triggerType ?? '') || 'Sem gatilho'}</p>
            {!!a.activeRuns && <p className="sm">{a.activeRuns} lead(s) em andamento</p>}
            <Link className="af-open" to={`/app/automacoes/${a.id}`}>Abrir automação</Link>
          </div>
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Criar: em branco, importar ou modelo
// ---------------------------------------------------------------------------
function CreateWizard({ groups, initialGroup, onClose, onCreated }: {
  groups: string[]; initialGroup?: string; onClose: () => void; onCreated: (a: Automation) => void;
}) {
  const [step, setStep] = useState<'choose' | 'blank' | 'import' | 'template'>('choose');
  const [tpl, setTpl] = useState<Template | null>(null);
  const [imported, setImported] = useState<{ graph: Graph; name: string } | null>(null);
  const [importErr, setImportErr] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [desc, setDesc] = useState('');
  const [group, setGroup] = useState(initialGroup ?? '');
  const [tq, setTq] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);
  const save = useSubmit(async () => {
    const graph = step === 'template' ? tpl?.graph : step === 'import' ? imported?.graph : undefined;
    if (step === 'import' && !graph) throw new Error('Escolha o arquivo exportado');
    const r = await api<{ automation: Automation }>('/automations', {
      method: 'POST',
      body: { name, description: desc, group, graph, source: step === 'import' ? 'import' : step === 'template' ? 'template' : 'blank' },
    });
    onCreated(r.automation);
  });
  const readFile = async (f: File | undefined) => {
    setImportErr(null);
    if (!f) return;
    if (f.size > 4 * 1024 * 1024) return setImportErr('Arquivo maior que 4 MB');
    try {
      const j = parseImport(await f.text());
      setImported({ graph: j.graph, name: j.name });
      if (!name) setName(j.name);
      if (!desc && j.description) setDesc(j.description);
      if (!group && j.group) setGroup(j.group);
    } catch (e) {
      setImportErr((e as Error).message === 'Unexpected end of JSON input' ? 'Arquivo inválido' : (e as Error).message);
    }
  };
  const onDrop = (e: DragEvent) => { e.preventDefault(); readFile(e.dataTransfer.files[0]); };

  const form = (
    <form className="stack" onSubmit={(e) => { e.preventDefault(); save.run(); }}>
      <label>Nome<textarea rows={1} required maxLength={100} placeholder="Nome da automação" value={name} onChange={(e) => setName(e.target.value)} /></label>
      <small className="muted af-count-r">{name.length}/100</small>
      <label>Descrição<textarea rows={3} maxLength={500} placeholder="Descrição da automação" value={desc} onChange={(e) => setDesc(e.target.value)} /></label>
      <label>Grupo
        <input list="af-groups" maxLength={60} placeholder="Selecione ou crie um grupo" value={group} onChange={(e) => setGroup(e.target.value)} />
        <datalist id="af-groups">{[...new Set([...groups, 'Vendas', 'Marketing', 'Atendimento', 'Pós-venda'])].map((g) => <option key={g} value={g} />)}</datalist>
      </label>
      {save.error && <p className="error">{save.error}</p>}
      <div className="row" style={{ justifyContent: 'flex-end' }}><button type="submit" disabled={save.busy || !name.trim()}>Confirmar</button></div>
    </form>
  );

  return (
    <div className="modal-bg" onClick={onClose}>
      <div className={`card modal stack af-wizard${step === 'import' || step === 'template' ? ' wide' : ''}`} role="dialog" aria-label="Nova automação" onClick={(e) => e.stopPropagation()}>
        <div className="row between">
          {step === 'choose' ? <span /> : <button type="button" className="link-btn" onClick={() => { setStep('choose'); setTpl(null); }}>← Voltar</button>}
          <button type="button" className="icon-btn" aria-label="Fechar" onClick={onClose}>✕</button>
        </div>
        {step === 'choose' && (
          <>
            <div className="af-center"><h2>Como você deseja começar?</h2><p className="muted">Crie sua nova automação e aumente seus resultados.</p></div>
            <div className="af-start-opts">
              <button type="button" className="af-opt" onClick={() => setStep('blank')}><span>▭</span><b>Em branco</b><small>Comece do zero e crie sua automação personalizada</small></button>
              <button type="button" className="af-opt" onClick={() => setStep('import')}><span>⇪</span><b>Importar</b><small>Importe uma automação exportada</small></button>
              <button type="button" className="af-opt" onClick={() => setStep('template')}><span>⎘</span><b>Modelo</b><small>Use um modelo pré-configurado</small></button>
            </div>
          </>
        )}
        {step === 'blank' && <><h2>Criar nova automação</h2>{form}</>}
        {step === 'import' && (
          <div className="af-split">
            <div><h2>Criar nova automação</h2>{form}</div>
            <div className="stack">
              <h3>Importar automação</h3>
              <div className={`af-drop${imported ? ' ok' : ''}`} role="button" tabIndex={0} onClick={() => fileRef.current?.click()}
                onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && fileRef.current?.click()}
                onDragOver={(e) => e.preventDefault()} onDrop={onDrop}>
                <span aria-hidden>⇪</span>
                {imported ? <b>✓ {imported.name} ({imported.graph.nodes.length} blocos)</b> : <b>Arraste e solte o arquivo aqui ou clique para selecionar</b>}
                <small className="muted">Arquivo .json exportado da Lever 360 (até 4 MB)</small>
              </div>
              <input ref={fileRef} type="file" accept="application/json,.json" hidden onChange={(e) => readFile(e.target.files?.[0])} />
              {importErr && <p className="error">{importErr}</p>}
            </div>
          </div>
        )}
        {step === 'template' && !tpl && (
          <>
            <h2>Modelo de automação</h2>
            <input type="search" placeholder="Buscar modelos…" value={tq} onChange={(e) => setTq(e.target.value)} aria-label="Buscar modelos" />
            <div className="af-tpls">
              {TEMPLATES.filter((t) => (t.name + t.desc).toLowerCase().includes(tq.toLowerCase())).map((t) => (
                <button key={t.key} type="button" className="af-tpl" onClick={() => { setTpl(t); setName(t.name); setDesc(t.desc); if (!group) setGroup(t.group); }}>
                  <span className="af-tpl-ic" aria-hidden>{t.icon}</span><b>{t.name}</b><small>{t.desc}</small>
                </button>
              ))}
            </div>
          </>
        )}
        {step === 'template' && tpl && <><h2>{tpl.icon} {tpl.name}</h2><p className="muted sm">Depois de criar, complete o que for da sua empresa (etiquetas, vendedores, modelo de mensagem) e ative.</p>{form}</>}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Editor
// ---------------------------------------------------------------------------
type RfNode = Node<{ n: FlowNode }>;
const toRf = (g: Graph): { nodes: RfNode[]; edges: Edge[] } => {
  const hasTrigger = g.nodes.some((n) => n.type === 'trigger');
  const nodes: RfNode[] = g.nodes.map((n) => ({ id: n.id, type: 'block', position: n.position, data: { n } }));
  if (!hasTrigger) nodes.unshift({ id: '__start', type: 'start', position: { x: -380, y: 0 }, data: { n: newNode('trigger', { x: 0, y: 0 }) }, deletable: false } as RfNode);
  return { nodes, edges: g.edges.map((e) => ({ ...e, sourceHandle: e.sourceHandle ?? 'next', type: 'default', animated: true })) };
};
const fromRf = (nodes: RfNode[], edges: Edge[]): Graph => ({
  nodes: nodes.filter((n) => n.id !== '__start').map((n) => ({ ...n.data.n, id: n.id, position: { x: Math.round(n.position.x), y: Math.round(n.position.y) } })),
  edges: edges.map((e) => ({ id: e.id, source: e.source, target: e.target, sourceHandle: e.sourceHandle ?? 'next' })),
});
/** Assinatura do fluxo para saber se há alteração não salva (chaves em ordem: não depende de quem montou o objeto). */
const sig = (g: Graph) => JSON.stringify(g, (_k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v));

const triggerDefaults = (kind: string) => (kind === 'scheduled' ? { kind, schedule: { mode: 'daily', time: '09:00' } } : { kind });

function useRefData(autos: AutomationSummary[]): RefData | null {
  const tags = useApi<RefData['tags']>('/tags');
  const pipelines = useApi<RefData['pipelines']>('/pipelines');
  const users = useApi<RefData['users']>('/users');
  const templates = useApi<RefData['templates']>('/whatsapp/templates');
  const numbers = useApi<RefData['numbers']>('/whatsapp/numbers');
  if (!tags.data || !pipelines.data || !users.data) return null;
  return { tags: tags.data, pipelines: pipelines.data, users: users.data, templates: templates.data ?? [], automations: autos, numbers: numbers.data ?? [] };
}

function Editor({ id, autos, onListChanged, onNew }: { id: string; autos: AutomationSummary[]; onListChanged: () => void; onNew: () => void }) {
  const nav = useNavigate();
  const { me } = useSession();
  const ref = useRefData(autos);
  const [auto, setAuto] = useState<Automation | null>(null);
  const [stats, setStats] = useState<Stats>({});
  const [err, setErr] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [nodes, setNodes, onNodesChange] = useNodesState<RfNode>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);
  const [saved, setSaved] = useState('');
  const [sel, setSel] = useState<string | null>(null);
  const [picker, setPicker] = useState<string | null>(null);
  const [modal, setModal] = useState<null | 'history' | 'edit' | 'delete'>(null);
  const [logs, setLogs] = useState<null | { node?: string; outcome?: string }>(null);
  const rf = useReactFlow();
  const wrap = useRef<HTMLDivElement>(null);
  const theme = useDocTheme();

  const load = useCallback(async (fit = false) => {
    try {
      const r = await api<{ automation: Automation; stats: Stats }>(`/automations/${id}`);
      setAuto(r.automation);
      setStats(r.stats);
      const g = toRf(r.automation.graph);
      setNodes(g.nodes);
      setEdges(g.edges);
      setSaved(sig(fromRf(g.nodes, g.edges)));
      setErr(null);
      if (fit) setTimeout(() => rf.fitView({ padding: 0.2, maxZoom: 1 }), 50);
    } catch (e) {
      setErr((e as Error).message);
    }
  }, [id, rf, setEdges, setNodes]);
  useEffect(() => { load(true); }, [load]);

  const graph = useMemo(() => fromRf(nodes, edges), [nodes, edges]);
  const dirty = !!auto && sig(graph) !== saved;
  useEffect(() => {
    if (!dirty) return;
    const h = (e: BeforeUnloadEvent) => { e.preventDefault(); };
    window.addEventListener('beforeunload', h);
    return () => window.removeEventListener('beforeunload', h);
  }, [dirty]);

  const flash = (m: string) => { setNotice(m); setTimeout(() => setNotice(null), 3500); };
  const doSave = useSubmit(async () => {
    const sent = graph;
    const r = await api<{ automation: Automation & { problems: string[] } }>(`/automations/${id}`, { method: 'PUT', body: { graph: sent, version: auto!.version } });
    setAuto((a) => ({ ...a!, ...r.automation }));
    setSaved(sig(sent));
    onListChanged();
    flash(r.automation.problems?.length ? `Salvo. Falta para ativar: ${r.automation.problems[0]}` : 'Salvo');
  });
  const toggle = useSubmit(async () => {
    if (dirty) throw new Error('Salve as alterações antes de ativar ou desativar');
    const r = await api<{ automation: Automation }>(`/automations/${id}/enable`, { method: 'POST', body: { enabled: !auto!.enabled } });
    setAuto((a) => ({ ...a!, ...r.automation }));
    onListChanged();
    flash(r.automation.enabled ? 'Automação ativada' : 'Automação desativada');
  });
  const duplicate = useSubmit(async () => {
    const r = await api<{ automation: Automation }>(`/automations/${id}/duplicate`, { method: 'POST' });
    onListChanged();
    nav(`/app/automacoes/${r.automation.id}`);
  });
  const remove = useSubmit(async () => {
    await api(`/automations/${id}`, { method: 'DELETE' });
    onListChanged();
    nav('/app/automacoes');
  });
  const doExport = () => {
    const blob = new Blob([exportJson({ name: auto!.name, description: auto!.description, group: auto!.group, graph })], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${auto!.name.replace(/[^\p{L}\p{N} _-]/gu, '').trim() || 'automacao'}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  const organize = () => {
    const g = toRf(autoLayout(graph));
    setNodes((cur) => g.nodes.map((n) => ({ ...n, selected: cur.find((c) => c.id === n.id)?.selected })));
    setTimeout(() => rf.fitView({ padding: 0.2, maxZoom: 1, duration: 300 }), 50);
  };

  const updateData = useCallback((nodeId: string, data: any) => {
    setNodes((ns) => ns.map((n) => (n.id === nodeId ? { ...n, data: { n: { ...n.data.n, data } } } : n)));
  }, [setNodes]);

  const addBlock = (type: NodeType, at?: { x: number; y: number }) => {
    const center = at ?? (() => {
      const b = wrap.current?.getBoundingClientRect();
      return rf.screenToFlowPosition({ x: (b?.left ?? 0) + (b?.width ?? 600) / 2, y: (b?.top ?? 0) + (b?.height ?? 400) / 2 });
    })();
    const n = newNode(type, center);
    setNodes((ns) => [...ns.map((x) => ({ ...x, selected: false })), { id: n.id, type: 'block', position: n.position, data: { n }, selected: true }]);
    setSel(n.id);
    if (type === 'condition' || type === 'action') setPicker(n.id);
  };

  const ctx: FlowCtx | null = ref && {
    ref, stats,
    openLogs: (node, outcome) => setLogs({ node, outcome }),
    removeNode: (nid) => { setNodes((ns) => ns.filter((n) => n.id !== nid)); setEdges((es) => es.filter((e) => e.source !== nid && e.target !== nid)); setSel(null); },
    duplicateNode: (nid) => {
      const src = nodes.find((n) => n.id === nid);
      if (!src || src.data.n.type === 'trigger') return;
      const n = newNode(src.data.n.type, { x: src.position.x + 40, y: src.position.y + 260 }, structuredClone(src.data.n.data));
      setNodes((ns) => [...ns.map((x) => ({ ...x, selected: false })), { id: n.id, type: 'block', position: n.position, data: { n }, selected: true }]);
      setSel(n.id);
    },
    openPicker: (nid) => { setSel(nid === '__start' ? null : nid); setPicker(nid); },
  };

  const onConnect = useCallback((c: Connection) => {
    if (c.source === c.target) return;
    setEdges((es) => [
      ...es.filter((e) => !(e.source === c.source && (e.sourceHandle ?? 'next') === (c.sourceHandle ?? 'next'))),
      { id: `e_${c.source}_${c.sourceHandle ?? 'next'}_${c.target}`, source: c.source, target: c.target, sourceHandle: c.sourceHandle ?? 'next', animated: true },
    ]);
  }, [setEdges]);

  const pick = (key: string) => {
    const target = picker!;
    setPicker(null);
    if (target === '__start') {
      const start = nodes.find((n) => n.id === '__start');
      const t = newNode('trigger', start?.position ?? { x: 0, y: 0 }, triggerDefaults(key));
      setNodes((ns) => [...ns.filter((n) => n.id !== '__start'), { id: t.id, type: 'block', position: t.position, data: { n: t }, selected: true }]);
      setSel(t.id);
      return;
    }
    const n = nodes.find((x) => x.id === target)?.data.n;
    if (!n) return;
    if (n.type === 'trigger') updateData(n.id, triggerDefaults(key));
    if (n.type === 'condition') updateData(n.id, { ...n.data, rules: [...n.data.rules, newRule(key)] });
    if (n.type === 'action') updateData(n.id, { ...n.data, actions: [...n.data.actions, newAction(key)] });
    if (n.type === 'wait') updateData(n.id, newWait(key));
  };
  const pickerNode = picker && picker !== '__start' ? nodes.find((x) => x.id === picker)?.data.n : null;
  const pickerCats = picker === '__start' || pickerNode?.type === 'trigger' ? TRIGGERS
    : pickerNode?.type === 'condition' ? CONDITIONS : pickerNode?.type === 'action' ? ACTIONS : WAITS;

  const selNode = sel ? nodes.find((n) => n.id === sel)?.data.n : null;

  if (err) return <div className="card"><p className="error">{err}</p><Link to="/app/automacoes">Voltar</Link></div>;
  if (!auto || !ctx) return <p className="muted">Carregando…</p>;
  const busy = doSave.busy || toggle.busy || duplicate.busy || remove.busy;
  const tool = (icon: string, label: string, onClick: () => void, cls = '', disabled = false) => (
    <button type="button" className={`af-tool ${cls}`} title={label} aria-label={label} onClick={onClick} disabled={busy || disabled}><span aria-hidden>{icon}</span></button>
  );

  return (
    <FlowContext.Provider value={ctx}>
      <div className="af-editor">
        <header className="af-top">
          <div className="af-title">
            <h2>{auto.name} <span className={`badge ${auto.enabled ? 'active' : 'draft'}`}>{auto.enabled ? 'Ligada' : 'Desligada'}</span>{dirty && <span className="badge past_due">Alterações não salvas</span>}</h2>
            <p className="muted sm">{auto.description || 'Sem descrição'} · {auto.group ?? NO_GROUP}{auto.updatedByName ? ` · alterada por ${auto.updatedByName}` : ''} {dateTimeBR(auto.updatedAt)}</p>
          </div>
          <div className="af-toolbar" role="toolbar" aria-label="Ações da automação">
            {tool(auto.enabled ? '⏻' : '⏻', auto.enabled ? 'Desativar' : 'Ativar', () => toggle.run(), auto.enabled ? 'on' : '')}
            {tool('💾', 'Salvar', () => doSave.run(), dirty ? 'primary' : '', !dirty)}
            {tool('🕘', 'Histórico de alterações', () => setModal('history'))}
            {tool('✎', 'Editar nome, descrição e grupo', () => setModal('edit'))}
            {tool('⧉', 'Duplicar automação', () => duplicate.run())}
            {tool('⬇', 'Exportar automação', doExport)}
            {tool('＋', 'Adicionar automação', onNew)}
            {tool('⊞', 'Organizar layout', organize)}
            {tool('🗑', 'Remover automação', () => setModal('delete'), 'danger')}
          </div>
        </header>
        {(doSave.error || toggle.error || duplicate.error) && <p className="error" role="alert">{doSave.error || toggle.error || duplicate.error}</p>}
        {notice && <p className="af-notice" role="status">{notice}</p>}
        {!!auto.problems?.length && !auto.enabled && !dirty && <p className="muted sm">Para ativar: {auto.problems.join(' · ')}</p>}
        {me.user.id && auto.enabled && <p className="muted sm af-actor">No histórico do lead as ações aparecem como "Automação: {auto.name}".</p>}

        <div className="af-work">
          {selNode
            ? <Inspector node={selNode} r={ref!} selfId={id} auto={auto} onAuto={(x) => setAuto((a) => ({ ...a!, ...x }))} onChange={(d) => updateData(sel!, d)} onRemove={() => ctx.removeNode(sel!)} onClose={() => setSel(null)} onPick={() => setPicker(sel!)} />
            : (
              <aside className="af-panel" aria-label="Blocos">
                <h3>Blocos básicos</h3>
                <p className="muted sm">Clique ou arraste para o fluxo. Ligue a bolinha da direita de um bloco na entrada do próximo.</p>
                {BLOCKS.map((b) => (
                  <button key={b.type} type="button" className="af-block" disabled={b.soon} draggable={!b.soon}
                    onDragStart={(e) => e.dataTransfer.setData('application/x-af', b.type)}
                    onClick={() => addBlock(b.type as NodeType)}>
                    <span style={{ color: b.color }} aria-hidden>{b.icon}</span> {b.label}{b.soon && <small className="badge draft">Em breve</small>}
                  </button>
                ))}
              </aside>
            )}
          <div className="af-canvas" ref={wrap}
            onDragOver={(e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; }}
            onDrop={(e) => {
              const t = e.dataTransfer.getData('application/x-af') as NodeType;
              if (!t) return;
              e.preventDefault();
              addBlock(t, rf.screenToFlowPosition({ x: e.clientX, y: e.clientY }));
            }}>
            <ReactFlow
              nodes={nodes} edges={edges} nodeTypes={NODE_TYPES}
              onNodesChange={onNodesChange} onEdgesChange={onEdgesChange} onConnect={onConnect}
              onNodeClick={(_, n) => setSel(n.id === '__start' ? null : n.id)}
              onPaneClick={() => setSel(null)}
              deleteKeyCode={['Delete']}
              colorMode={theme}
              minZoom={0.2} maxZoom={1.5}
              proOptions={{ hideAttribution: true }}
            >
              <Background gap={18} size={1} />
              <Controls showInteractive={false} />
              <MiniMap pannable zoomable className="af-minimap" />
            </ReactFlow>
          </div>
        </div>
      </div>

      {picker && <CatalogModal cats={pickerCats} onPick={pick} onClose={() => setPicker(null)} />}
      {modal === 'history' && <HistoryModal id={id} dirty={dirty} onClose={() => setModal(null)} onRestored={() => { setModal(null); load(true); onListChanged(); flash('Versão restaurada'); }} />}
      {modal === 'edit' && <EditModal auto={auto} groups={groupsOf(autos)} onClose={() => setModal(null)} onSaved={(a) => { setAuto((x) => ({ ...x!, ...a })); setModal(null); onListChanged(); }} />}
      {modal === 'delete' && (
        <div className="modal-bg" onClick={() => setModal(null)}>
          <div className="card modal stack" role="dialog" aria-label="Remover automação" onClick={(e) => e.stopPropagation()}>
            <h3>Remover "{auto.name}"?</h3>
            <p className="muted">O fluxo, o histórico e os logs são apagados. Leads que estão esperando no fluxo param. Não dá para desfazer — se quiser guardar, exporte antes.</p>
            {remove.error && <p className="error">{remove.error}</p>}
            <div className="row" style={{ justifyContent: 'flex-end' }}>
              <button type="button" className="secondary" onClick={() => setModal(null)}>Cancelar</button>
              <button type="button" className="danger" disabled={remove.busy} onClick={() => remove.run()}>Remover</button>
            </div>
          </div>
        </div>
      )}
      {logs && <LogsModal id={id} graph={graph} initial={logs} onClose={() => setLogs(null)} />}
    </FlowContext.Provider>
  );
}

const ACTION_PT: Record<string, string> = {
  created: 'Criou', saved: 'Salvou o fluxo', edited: 'Editou nome/grupo', enabled: 'Ativou', disabled: 'Desativou',
  restored: 'Restaurou uma versão', imported: 'Importou', duplicated: 'Duplicou',
};
function HistoryModal({ id, dirty, onClose, onRestored }: { id: string; dirty: boolean; onClose: () => void; onRestored: () => void }) {
  const h = useApi<{ history: { id: number; version: number; action: string; name: string; enabled: boolean; nodes: number; userName: string | null; createdAt: string }[] }>(`/automations/${id}/history`);
  const restore = useSubmit(async (vid: number) => {
    await api(`/automations/${id}/history/${vid}/restore`, { method: 'POST' });
    onRestored();
  });
  return (
    <div className="modal-bg" onClick={onClose}>
      <div className="card modal stack" role="dialog" aria-label="Histórico de alterações" onClick={(e) => e.stopPropagation()}>
        <div className="row between"><h3>Histórico de alterações</h3><button type="button" className="icon-btn" aria-label="Fechar" onClick={onClose}>✕</button></div>
        {dirty && <p className="muted sm">Você tem alterações não salvas: restaurar descarta essas alterações.</p>}
        {restore.error && <p className="error">{restore.error}</p>}
        {h.loading && <p className="muted">Carregando…</p>}
        <ul className="af-hist">
          {h.data?.history.map((v, i) => (
            <li key={v.id}>
              <div><b>{ACTION_PT[v.action] ?? v.action}</b> <span className="muted sm">· {v.userName ?? 'usuário removido'} · {dateTimeBR(v.createdAt)}</span>
                <div className="muted sm">{v.name} · {v.nodes} bloco(s)</div></div>
              {i > 0 && <button type="button" className="secondary sm" disabled={restore.busy} onClick={() => restore.run(v.id)}>Restaurar</button>}
              {i === 0 && <span className="badge active">Atual</span>}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

function EditModal({ auto, groups, onClose, onSaved }: { auto: Automation; groups: string[]; onClose: () => void; onSaved: (a: Automation) => void }) {
  const [name, setName] = useState(auto.name);
  const [desc, setDesc] = useState(auto.description ?? '');
  const [group, setGroup] = useState(auto.group ?? '');
  const save = useSubmit(async () => {
    const r = await api<{ automation: Automation }>(`/automations/${auto.id}`, { method: 'PATCH', body: { name, description: desc, group } });
    onSaved(r.automation);
  });
  return (
    <div className="modal-bg" onClick={onClose}>
      <form className="card modal stack" role="dialog" aria-label="Editar automação" onClick={(e) => e.stopPropagation()} onSubmit={(e) => { e.preventDefault(); save.run(); }}>
        <div className="row between"><h3>Editar automação</h3><button type="button" className="icon-btn" aria-label="Fechar" onClick={onClose}>✕</button></div>
        <label>Nome<input required maxLength={100} value={name} onChange={(e) => setName(e.target.value)} /></label>
        <label>Descrição<textarea rows={3} maxLength={500} value={desc} onChange={(e) => setDesc(e.target.value)} /></label>
        <label>Grupo<input list="af-groups-e" maxLength={60} value={group} onChange={(e) => setGroup(e.target.value)} placeholder="Selecione ou crie um grupo" />
          <datalist id="af-groups-e">{groups.map((g) => <option key={g} value={g} />)}</datalist></label>
        {save.error && <p className="error">{save.error}</p>}
        <div className="row" style={{ justifyContent: 'flex-end' }}><button type="submit" disabled={save.busy}>Salvar</button></div>
      </form>
    </div>
  );
}

const TABS: [string, string][] = [['entered', 'Entraram'], ['success', 'Sucessos'], ['alert', 'Alertas'], ['canceled', 'Cancelamentos'], ['error', 'Erros']];
function LogsModal({ id, graph, initial, onClose }: { id: string; graph: Graph; initial: { node?: string; outcome?: string }; onClose: () => void }) {
  const [outcome, setOutcome] = useState(initial.outcome ?? 'success');
  const [days, setDays] = useState(7);
  const node = graph.nodes.find((n) => n.id === initial.node);
  const qs = new URLSearchParams({ outcome, days: String(days), ...(initial.node ? { node: initial.node } : {}) });
  const r = useApi<{ logs: { id: number; outcome: string; message: string | null; createdAt: string; leadId: string; leadName: string | null }[] }>(`/automations/${id}/logs?${qs}`);
  return (
    <div className="modal-bg" onClick={onClose}>
      <div className="card modal stack af-logs" role="dialog" aria-label="Logs do bloco" onClick={(e) => e.stopPropagation()}>
        <div className="row between"><h3>Logs do bloco {node && <span className="muted">· {node.type === 'trigger' ? 'Início' : ({ condition: 'Condição', action: 'Ação', message: 'Mensagem', wait: 'Espera', random: 'Randomizador' } as Record<string, string>)[node.type]}</span>}</h3>
          <button type="button" className="icon-btn" aria-label="Fechar" onClick={onClose}>✕</button></div>
        <div className="af-tabs" role="tablist">
          {TABS.map(([k, v]) => <button key={k} type="button" role="tab" aria-selected={outcome === k} className={outcome === k ? 'on' : ''} onClick={() => setOutcome(k)}>{v}</button>)}
        </div>
        <div className="row between">
          <span className="muted sm">Leads neste bloco</span>
          <select value={days} aria-label="Período" onChange={(e) => setDays(Number(e.target.value))}>
            <option value={1}>Últimas 24 h</option><option value={7}>Última semana</option><option value={30}>Último mês</option><option value={90}>Últimos 90 dias</option>
          </select>
        </div>
        {r.error && <p className="error">{r.error.message}</p>}
        {r.data && !r.data.logs.length && <div className="af-empty"><b>Nenhum registro encontrado</b><span className="muted sm">Tente alterar o filtro ou o intervalo de datas.</span></div>}
        <ul className="af-loglist">
          {r.data?.logs.map((l) => (
            <li key={l.id}>
              <Link to={`/app/leads/${l.leadId}`}>{l.leadName ?? 'Lead removido'}</Link>
              <span className="sm">{l.message ?? ''}</span>
              <span className="muted sm">{dateTimeBR(l.createdAt)}</span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
