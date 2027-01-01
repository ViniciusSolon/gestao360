import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api, can, useApi, useSubmit } from '../lib/api';
import { useSession } from '../lib/session';
import { ColorPick, TAG_COLORS, TagChip, type Tag } from '../lib/tags';
import { setTenantParams, useTenantParams, type TenantParams } from '../lib/params';

/**
 * Organização › Parâmetros: as listas e os padrões que cada empresa personaliza.
 * Tudo o que é cadastrado aqui pode ser renomeado e excluído (o que estiver em uso pede
 * para qual opção passar, ou pode só ser desativado).
 */
type FinKind = 'account' | 'method' | 'center' | 'category_in' | 'category_out';
type Subject = FinKind | 'product_category' | 'funnel' | 'order_stage' | 'lost_reason' | 'tag' | 'geral';

const SUBJECTS: { group: string; items: { key: Subject; label: string; hint: string }[] }[] = [
  { group: 'Financeiro', items: [
    { key: 'account', label: 'Contas financeiras', hint: 'Caixa, bancos e carteiras onde o dinheiro entra e sai.' },
    { key: 'method', label: 'Meio de pagamento', hint: 'Pix, boleto, cartão… o que aparece na forma de pagamento dos títulos e pedidos.' },
    { key: 'center', label: 'Centro de custo', hint: 'Separa receitas e despesas por área, loja ou projeto.' },
    { key: 'category_in', label: 'Categorias de receita', hint: 'Classificam as receitas no DRE e nos relatórios.' },
    { key: 'category_out', label: 'Categorias de despesa', hint: 'Classificam as despesas no DRE e nos relatórios.' },
  ] },
  { group: 'Vendas', items: [
    { key: 'funnel', label: 'Fases do funil', hint: 'As etapas do funil de vendas (Kanban).' },
    { key: 'order_stage', label: 'Fases do pedido', hint: 'As colunas dos pedidos, do aceite à entrega.' },
    { key: 'lost_reason', label: 'Motivos de perda', hint: 'O que aparece para escolher ao marcar lead ou proposta como perdido. "Outro" sempre aparece.' },
    { key: 'tag', label: 'Etiquetas', hint: 'Etiquetas livres dos leads (VIP, urgente, indicação…).' },
  ] },
  { group: 'Produtos', items: [
    { key: 'product_category', label: 'Categorias de produto', hint: 'Agrupam os produtos no cadastro, nos filtros e nos relatórios.' },
  ] },
  { group: 'Geral', items: [
    { key: 'geral', label: 'Parâmetros gerais', hint: 'Prazos da conciliação bancária, período do extrato e projeção do fluxo de caixa.' },
  ] },
];
const ALL = SUBJECTS.flatMap((g) => g.items);
const isSubject = (s: string | null): s is Subject => !!s && ALL.some((x) => x.key === s);

export function Parametros() {
  const [sp, setSp] = useSearchParams();
  const subject: Subject = isSubject(sp.get('assunto')) ? (sp.get('assunto') as Subject) : 'account';
  const info = ALL.find((x) => x.key === subject)!;
  return (
    <section className="stack par" aria-labelledby="par-title">
      <div className="page-head">
        <div>
          <small className="muted">Organização</small>
          <h1 id="par-title" style={{ margin: 0 }}>Parâmetros</h1>
        </div>
      </div>
      <div className="card stack par-card">
        <label className="par-subject">
          <span>Selecione o assunto</span>
          <select value={subject} onChange={(e) => setSp((p) => { p.set('assunto', e.target.value); return p; }, { replace: true })}>
            {SUBJECTS.map((g) => (
              <optgroup key={g.group} label={g.group}>
                {g.items.map((x) => <option key={x.key} value={x.key}>{x.label}</option>)}
              </optgroup>
            ))}
          </select>
        </label>
        <div>
          <h2 className="par-h2">{info.label}</h2>
          <p className="muted par-hint">{info.hint}</p>
        </div>
        <Body key={subject} subject={subject} label={info.label} />
      </div>
    </section>
  );
}

function Body({ subject, label }: { subject: Subject; label: string }) {
  switch (subject) {
    case 'product_category': return <ProductCategories />;
    case 'funnel': return <FunnelStages />;
    case 'order_stage': return <OrderStages />;
    case 'lost_reason': return <LostReasons />;
    case 'tag': return <Tags />;
    case 'geral': return <Geral />;
    default: return <FinOptions kind={subject} label={label} />;
  }
}

// ---------------------------------------------------------------- lista genérica
interface Item { id: string; name: string; active?: boolean; color?: string; note?: ReactNode }

/** Lista editável: adicionar, editar (nome e cor) e excluir; opcionalmente ativar/desativar e reordenar. */
function ListEditor({ items, canEdit, maxLen, placeholder, withColor, onAdd, onSave, onDelete, onToggle, onMove, busy, error, empty, readOnlyNote }: {
  items: Item[] | null; canEdit: boolean; maxLen: number; placeholder: string; withColor?: boolean;
  onAdd: (name: string, color?: string) => Promise<unknown>;
  onSave: (it: Item, name: string, color?: string) => Promise<unknown>;
  onDelete: (it: Item) => void;
  onToggle?: (it: Item) => void;
  onMove?: (i: number, d: -1 | 1) => void;
  busy?: boolean; error?: string | null; empty?: string; readOnlyNote?: string;
}) {
  const [name, setName] = useState('');
  const [color, setColor] = useState(TAG_COLORS[0]);
  const [edit, setEdit] = useState<{ id: string; name: string; color?: string } | null>(null);
  const add = useSubmit(async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    await onAdd(name.trim(), withColor ? color : undefined);
    setName('');
  });
  const save = useSubmit(async (e: FormEvent) => {
    e.preventDefault();
    if (!edit || !edit.name.trim()) return;
    const it = items?.find((x) => x.id === edit.id);
    if (it && (edit.name.trim() !== it.name || edit.color !== it.color)) await onSave(it, edit.name.trim(), edit.color);
    setEdit(null);
  });
  const err = error || add.error || save.error;
  return (
    <div className="stack" style={{ gap: '.6rem' }}>
      {!canEdit && readOnlyNote && <p className="muted par-note">{readOnlyNote}</p>}
      {items === null ? <p className="muted" role="status">Carregando…</p> : (
        <ul className="par-list">
          {items.map((it, i) => (
            <li key={it.id} className={it.active === false ? 'off' : ''}>
              {edit?.id === it.id ? (
                <form className="par-edit" onSubmit={save.run}>
                  <input autoFocus required maxLength={maxLen} aria-label="Nome" value={edit.name}
                    onChange={(e) => setEdit({ ...edit, name: e.target.value })}
                    onKeyDown={(e) => e.key === 'Escape' && setEdit(null)} />
                  {withColor && <ColorPick value={edit.color ?? TAG_COLORS[0]} onChange={(c) => setEdit({ ...edit, color: c })} label={`Cor de ${it.name}`} />}
                  <div className="row" style={{ gap: '.4rem' }}>
                    <button className="sm" disabled={save.busy || !edit.name.trim()}>Salvar</button>
                    <button type="button" className="secondary sm" onClick={() => setEdit(null)}>Cancelar</button>
                  </div>
                </form>
              ) : (
                <>
                  <span className="par-name">
                    {withColor && it.color ? <TagChip tag={{ name: it.name, color: it.color }} /> : <span>{it.name}</span>}
                    {it.active === false && <span className="par-badge">Desativada</span>}
                    {it.note}
                  </span>
                  {canEdit && (
                    <span className="par-acts">
                      {onMove && <>
                        <button type="button" className="icon-btn" aria-label={`Subir ${it.name}`} disabled={busy || i === 0} onClick={() => onMove(i, -1)}>↑</button>
                        <button type="button" className="icon-btn" aria-label={`Descer ${it.name}`} disabled={busy || i === items.length - 1} onClick={() => onMove(i, 1)}>↓</button>
                      </>}
                      {onToggle && (
                        <button type="button" className="secondary sm" disabled={busy} onClick={() => onToggle(it)}>{it.active === false ? 'Ativar' : 'Desativar'}</button>
                      )}
                      <button type="button" className="secondary sm" disabled={busy} onClick={() => setEdit({ id: it.id, name: it.name, color: it.color })}>Editar</button>
                      <button type="button" className="secondary sm par-del" disabled={busy} onClick={() => onDelete(it)}>Excluir</button>
                    </span>
                  )}
                </>
              )}
            </li>
          ))}
          {!items.length && <li className="muted">{empty ?? 'Nada cadastrado ainda.'}</li>}
        </ul>
      )}
      {canEdit && (
        <form className="par-add" onSubmit={add.run}>
          <div className="row" style={{ gap: '.4rem', flexWrap: 'nowrap' }}>
            <input maxLength={maxLen} placeholder={placeholder} aria-label={placeholder} value={name} onChange={(e) => setName(e.target.value)} />
            <button disabled={add.busy || !name.trim()}>Adicionar</button>
          </div>
          {withColor && <ColorPick value={color} onChange={setColor} label="Cor da nova etiqueta" />}
        </form>
      )}
      {err && <div className="error" role="alert">{err}</div>}
    </div>
  );
}

/** Janela de confirmação simples. */
function Confirm({ title, children, confirmLabel = 'Excluir', danger = true, onClose, onConfirm }: {
  title: string; children: ReactNode; confirmLabel?: string; danger?: boolean; onClose: () => void; onConfirm: () => Promise<unknown>;
}) {
  const act = useSubmit(async () => { await onConfirm(); onClose(); });
  useEffect(() => {
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [onClose]);
  return (
    <div className="modal-bg" role="presentation" onClick={onClose}>
      <div className="card modal stack par-modal" role="dialog" aria-modal="true" aria-label={title} onClick={(e) => e.stopPropagation()}>
        <h2 className="par-h2">{title}</h2>
        {children}
        {act.error && <div className="error" role="alert">{act.error}</div>}
        <div className="row" style={{ gap: '.5rem', justifyContent: 'flex-end' }}>
          <button type="button" className="secondary" onClick={onClose}>Cancelar</button>
          <button type="button" className={danger ? 'danger' : ''} disabled={act.busy} onClick={() => act.run()}>{act.busy ? 'Aguarde…' : confirmLabel}</button>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- financeiro (fin_options)
interface FinOpt { id: string; kind: FinKind; name: string; active: boolean }
interface Usage { name: string; items: { what: string; label: string; n: number }[]; inUse: boolean; blocked: boolean; canReplace: boolean }

const NEW_PLACEHOLDER: Record<FinKind, string> = {
  account: 'Nova conta (ex.: Banco Itaú)', method: 'Novo meio de pagamento', center: 'Novo centro de custo',
  category_in: 'Nova categoria de receita', category_out: 'Nova categoria de despesa',
};

function FinOptions({ kind }: { kind: FinKind; label: string }) {
  const opts = useApi<{ canManage: boolean; items: FinOpt[] }>('/finance/options');
  const [del, setDel] = useState<FinOpt | null>(null);
  const items = opts.data ? opts.data.items.filter((o) => o.kind === kind) : null;
  const toggle = useSubmit(async (it: Item) => { await api(`/finance/options/${it.id}`, { method: 'PATCH', body: { active: it.active === false } }); opts.reload(); });
  return (
    <>
      <ListEditor items={items} canEdit={!!opts.data?.canManage} maxLen={80} placeholder={NEW_PLACEHOLDER[kind]}
        onAdd={async (name) => { await api('/finance/options', { method: 'POST', body: { kind, name } }); opts.reload(); }}
        onSave={async (it, name) => { await api(`/finance/options/${it.id}`, { method: 'PATCH', body: { name } }); opts.reload(); }}
        onToggle={(it) => toggle.run(it)} busy={toggle.busy} error={toggle.error ?? opts.error?.message}
        onDelete={(it) => setDel(items!.find((o) => o.id === it.id)!)}
        readOnlyNote="Só gerente, administrador ou proprietário altera estas listas." />
      {del && <DeleteInUse
        usageUrl={`/finance/options/${del.id}/uso`} name={del.name}
        others={(items ?? []).filter((o) => o.id !== del.id && o.active)}
        active={del.active}
        onDeactivate={async () => { await api(`/finance/options/${del.id}`, { method: 'PATCH', body: { active: false } }); opts.reload(); }}
        onDelete={async (replaceWith) => {
          await api(`/finance/options/${del.id}${replaceWith ? `?replaceWith=${replaceWith}` : ''}`, { method: 'DELETE' });
          opts.reload();
        }}
        blockedText="Conta com saldo inicial, transferência ou extrato do banco não pode ser excluída: desative para ela sumir das listas (o histórico continua)."
        onClose={() => setDel(null)} />}
    </>
  );
}

/**
 * Excluir o que pode estar em uso: mostra onde é usado e pede para qual opção passar tudo
 * (ou, na categoria de produto, deixar sem categoria). Também oferece só desativar.
 */
function DeleteInUse({ usageUrl, name, others, active, onDeactivate, onDelete, blockedText, allowClear, onClose }: {
  usageUrl: string; name: string; others: { id: string; name: string }[]; active: boolean;
  onDeactivate: () => Promise<unknown>; onDelete: (replaceWith: string | null, clear?: boolean) => Promise<unknown>;
  blockedText: string; allowClear?: boolean; onClose: () => void;
}) {
  const usage = useApi<Usage>(usageUrl);
  const [to, setTo] = useState<string>('');
  const act = useSubmit(async (fn: () => Promise<unknown>) => { await fn(); onClose(); });
  useEffect(() => {
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [onClose]);
  const u = usage.data;
  const needs = !!u?.inUse && !u.blocked;
  const ok = !!u && !u.blocked && (!u.inUse || (!!to && (to !== '__clear' || !!allowClear)) ) && (!needs || u.canReplace);
  return (
    <div className="modal-bg" role="presentation" onClick={onClose}>
      <div className="card modal stack par-modal" role="dialog" aria-modal="true" aria-label={`Excluir ${name}`} onClick={(e) => e.stopPropagation()}>
        <h2 className="par-h2">Excluir “{name}”</h2>
        {!u && !usage.error && <p className="muted" role="status">Verificando onde é usada…</p>}
        {usage.error && <div className="error" role="alert">{usage.error.message}</div>}
        {u && !u.inUse && !u.blocked && <p style={{ margin: 0 }}>Não é usada em nenhum lugar. Ela será excluída de vez.</p>}
        {u && u.inUse && (
          <p style={{ margin: 0 }}>Está em uso: {u.items.map((x) => `${x.n} ${x.label}`).join(', ')}.</p>
        )}
        {u?.blocked && <p className="par-warn" style={{ margin: 0 }}>{blockedText}</p>}
        {needs && u.canReplace && (
          <label className="stack" style={{ gap: '.25rem' }}>
            <span>Passar tudo o que usa “{name}” para:</span>
            <select value={to} onChange={(e) => setTo(e.target.value)} required>
              <option value="">Selecione…</option>
              {allowClear && <option value="__clear">Deixar sem categoria</option>}
              {others.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
            </select>
            <small className="muted">A troca vale para tudo o que já foi lançado, e “{name}” deixa de existir.</small>
          </label>
        )}
        {needs && !u.canReplace && (
          <p className="par-warn" style={{ margin: 0 }}>Trocar em lançamentos já feitos pede a permissão do financeiro (Organização › Gestão de acesso). Você pode desativar: ela some das listas e o histórico continua.</p>
        )}
        {act.error && <div className="error" role="alert">{act.error}</div>}
        <div className="row par-modal-acts">
          <button type="button" className="secondary" onClick={onClose}>Cancelar</button>
          {u && (u.inUse || u.blocked) && active && (
            <button type="button" className="secondary" disabled={act.busy} onClick={() => act.run(onDeactivate)}>Só desativar</button>
          )}
          {u && !u.blocked && (
            <button type="button" className="danger" disabled={act.busy || !ok}
              onClick={() => act.run(() => onDelete(to && to !== '__clear' ? to : null, to === '__clear'))}>
              {act.busy ? 'Excluindo…' : u.inUse ? 'Passar e excluir' : 'Excluir'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- categorias de produto
function ProductCategories() {
  const cats = useApi<{ canManage: boolean; items: { id: string; name: string; active: boolean }[] }>('/gestao/product-categories');
  const [del, setDel] = useState<{ id: string; name: string; active: boolean } | null>(null);
  const toggle = useSubmit(async (it: Item) => { await api(`/gestao/product-categories/${it.id}`, { method: 'PATCH', body: { active: it.active === false } }); cats.reload(); });
  const items = cats.data?.items ?? null;
  return (
    <>
      <ListEditor items={items} canEdit={!!cats.data?.canManage} maxLen={80} placeholder="Nova categoria de produto"
        onAdd={async (name) => { await api('/gestao/product-categories', { method: 'POST', body: { name } }); cats.reload(); }}
        onSave={async (it, name) => { await api(`/gestao/product-categories/${it.id}`, { method: 'PATCH', body: { name } }); cats.reload(); }}
        onToggle={(it) => toggle.run(it)} busy={toggle.busy} error={toggle.error ?? cats.error?.message}
        onDelete={(it) => setDel(items!.find((c) => c.id === it.id)!)}
        readOnlyNote="Só gerente, administrador ou proprietário altera as categorias." />
      {del && <DeleteInUse usageUrl={`/gestao/product-categories/${del.id}/uso`} name={del.name} allowClear active={del.active}
        others={(items ?? []).filter((c) => c.id !== del.id && c.active)}
        onDeactivate={async () => { await api(`/gestao/product-categories/${del.id}`, { method: 'PATCH', body: { active: false } }); cats.reload(); }}
        onDelete={async (replaceWith, clear) => {
          const q = replaceWith ? `?replaceWith=${replaceWith}` : clear ? '?clear=1' : '';
          await api(`/gestao/product-categories/${del.id}${q}`, { method: 'DELETE' });
          cats.reload();
        }}
        blockedText="" onClose={() => setDel(null)} />}
    </>
  );
}

// ---------------------------------------------------------------- fases do funil
interface Stage { id: string; name: string; kind: 'open' | 'won' | 'lost'; position: number }
interface Pipeline { id: string; name: string; stages: Stage[] }
const KIND: Record<Stage['kind'], string> = { open: '', won: 'Ganho', lost: 'Perdido' };

function FunnelStages() {
  const { me } = useSession();
  const admin = can(me.user.role, 'admin');
  const pipes = useApi<Pipeline[]>('/pipelines');
  const [pid, setPid] = useState<string | null>(null);
  const [del, setDel] = useState<Stage | null>(null);
  const p = pipes.data?.find((x) => x.id === pid) ?? pipes.data?.[0] ?? null;
  return (
    <>
      {pipes.data && pipes.data.length > 1 && (
        <label className="par-inline">
          <span>Funil</span>
          <select value={p?.id ?? ''} onChange={(e) => setPid(e.target.value)}>
            {pipes.data.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
          </select>
        </label>
      )}
      <ListEditor items={p ? p.stages.map((s) => ({ id: s.id, name: s.name, note: KIND[s.kind] ? <span className={`par-badge ${s.kind}`}>{KIND[s.kind]}</span> : null })) : pipes.data ? [] : null}
        canEdit={admin && !!p} maxLen={60} placeholder="Nova fase do funil" error={pipes.error?.message}
        onAdd={async (name) => { await api('/stages', { method: 'POST', body: { name, pipelineId: p!.id } }); pipes.reload(); }}
        onSave={async (it, name) => { await api(`/stages/${it.id}`, { method: 'PATCH', body: { name } }); pipes.reload(); }}
        onDelete={(it) => setDel(p!.stages.find((s) => s.id === it.id)!)}
        readOnlyNote="Só administrador ou proprietário altera as fases do funil." />
      <p className="muted par-note">Ordem, probabilidade e etapa da proposta: no <Link to="/app/funil">Funil</Link>, em “Configurar funil”.</p>
      {del && (
        <Confirm title={`Excluir a fase “${del.name}”?`} onClose={() => setDel(null)}
          onConfirm={async () => { await api(`/stages/${del.id}`, { method: 'DELETE' }); pipes.reload(); }}>
          <p style={{ margin: 0 }}>Só dá para excluir fase sem leads. Se houver, mova os leads no Funil antes.</p>
        </Confirm>
      )}
    </>
  );
}

// ---------------------------------------------------------------- fases do pedido
function OrderStages() {
  const { me } = useSession();
  const admin = can(me.user.role, 'admin');
  const fases = useApi<{ id: string; name: string; position: number }[]>('/order-stages');
  const [del, setDel] = useState<{ id: string; name: string } | null>(null);
  const move = useSubmit(async (i: number, d: -1 | 1) => {
    const ids = fases.data!.map((f) => f.id);
    [ids[i], ids[i + d]] = [ids[i + d], ids[i]];
    await api('/order-stages/order', { method: 'PUT', body: { ids } });
    fases.reload();
  });
  return (
    <>
      <ListEditor items={fases.data} canEdit={admin} maxLen={60} placeholder="Nova fase do pedido"
        onAdd={async (name) => { await api('/order-stages', { method: 'POST', body: { name } }); fases.reload(); }}
        onSave={async (it, name) => { await api(`/order-stages/${it.id}`, { method: 'PATCH', body: { name } }); fases.reload(); }}
        onMove={(i, d) => move.run(i, d)} busy={move.busy} error={move.error ?? fases.error?.message}
        onDelete={(it) => setDel(it)} empty="Sem fases: os pedidos ficam numa lista só."
        readOnlyNote="Só administrador ou proprietário altera as fases do pedido." />
      {del && (
        <Confirm title={`Excluir a fase “${del.name}”?`} onClose={() => setDel(null)}
          onConfirm={async () => { await api(`/order-stages/${del.id}`, { method: 'DELETE' }); fases.reload(); }}>
          <p style={{ margin: 0 }}>Só dá para excluir fase sem pedidos. Se houver, mude a fase desses pedidos antes.</p>
        </Confirm>
      )}
    </>
  );
}

// ---------------------------------------------------------------- etiquetas
function Tags() {
  const { me } = useSession();
  const manager = can(me.user.role, 'manager');
  const tags = useApi<Tag[]>('/tags');
  const [del, setDel] = useState<Tag | null>(null);
  return (
    <>
      <ListEditor withColor items={tags.data?.map((t) => ({ ...t, note: <small className="muted">{t.leads ?? 0} lead(s)</small> })) ?? null}
        canEdit={manager} maxLen={40} placeholder="Nova etiqueta" error={tags.error?.message}
        onAdd={async (name, color) => { await api('/tags', { method: 'POST', body: { name, color } }); tags.reload(); }}
        onSave={async (it, name, color) => { await api(`/tags/${it.id}`, { method: 'PATCH', body: { name, color } }); tags.reload(); }}
        onDelete={(it) => setDel(tags.data!.find((t) => t.id === it.id)!)} />
      {del && (
        <Confirm title={`Excluir a etiqueta “${del.name}”?`} onClose={() => setDel(null)}
          onConfirm={async () => { await api(`/tags/${del.id}`, { method: 'DELETE' }); tags.reload(); }}>
          <p style={{ margin: 0 }}>{del.leads ? `Ela sai de ${del.leads} lead(s).` : 'Nenhum lead usa essa etiqueta.'}</p>
        </Confirm>
      )}
    </>
  );
}

// ---------------------------------------------------------------- parâmetros da empresa (motivos e gerais)
function LostReasons() {
  const tp = useTenantParams();
  const [del, setDel] = useState<number | null>(null);
  const [reset, setReset] = useState(false);
  const list = tp?.params.vendas.lostReasons ?? null;
  const putOrThrow = async (next: string[]) => {
    const r = await api<{ params: TenantParams }>('/params', { method: 'PUT', body: { vendas: { lostReasons: next } } });
    setTenantParams({ ...tp!, params: r.params });
  };
  const save = useSubmit(putOrThrow);
  const put = (next: string[]) => { save.run(next); };
  return (
    <>
      <ListEditor items={list?.map((n, i) => ({ id: String(i), name: n })) ?? null} canEdit={!!tp?.canEdit} maxLen={60} placeholder="Novo motivo de perda"
        onAdd={(name) => putOrThrow([...list!, name])}
        onSave={(it, name) => putOrThrow(list!.map((n, i) => (String(i) === it.id ? name : n)))}
        onMove={(i, d) => { const n = [...list!]; [n[i], n[i + d]] = [n[i + d], n[i]]; put(n); }}
        onDelete={(it) => setDel(Number(it.id))} busy={save.busy} error={save.error}
        readOnlyNote="Só administrador ou proprietário altera os motivos de perda." />
      {tp?.canEdit && (
        <div className="row"><button type="button" className="secondary sm" onClick={() => setReset(true)}>Voltar à lista padrão</button></div>
      )}
      {reset && tp && (
        <Confirm title="Voltar à lista padrão?" confirmLabel="Voltar ao padrão" onClose={() => setReset(false)}
          onConfirm={() => putOrThrow(tp.defaults.vendas.lostReasons)}>
          <p style={{ margin: 0 }}>A lista volta a ser: {tp.defaults.vendas.lostReasons.join(', ')}. Os motivos já gravados em leads e propostas não mudam.</p>
        </Confirm>
      )}
      {del !== null && list && (
        <Confirm title={`Excluir o motivo “${list[del]}”?`} onClose={() => setDel(null)}
          onConfirm={() => putOrThrow(list.filter((_, i) => i !== del))}>
          <p style={{ margin: 0 }}>Ele deixa de aparecer para escolher. Leads e propostas que já foram perdidos com esse motivo continuam com o texto gravado.</p>
        </Confirm>
      )}
    </>
  );
}

function Geral() {
  const tp = useTenantParams();
  const [f, setF] = useState<TenantParams | null>(null);
  const [ok, setOk] = useState(false);
  useEffect(() => { if (tp && !f) setF(tp.params); }, [tp, f]);
  const save = useSubmit(async () => {
    const r = await api<{ params: TenantParams }>('/params', { method: 'PUT', body: { conciliacao: f!.conciliacao, extrato: f!.extrato, fluxo: f!.fluxo } });
    setTenantParams({ ...tp!, params: r.params });
    setF(r.params);
    setOk(true);
  });
  if (!tp || !f) return <p className="muted" role="status">Carregando…</p>;
  const ro = !tp.canEdit;
  const d = tp.defaults;
  const num = (sec: 'conciliacao', k: keyof TenantParams['conciliacao'], label: string, help: string, max: number) => (
    <label className="par-field">
      <span>{label}</span>
      <span className="row" style={{ gap: '.4rem', flexWrap: 'nowrap' }}>
        <input type="number" min={0} max={max} step={1} disabled={ro} value={f[sec][k]} inputMode="numeric"
          onChange={(e) => { setOk(false); setF({ ...f, [sec]: { ...f[sec], [k]: Math.max(0, Math.min(max, Math.round(Number(e.target.value) || 0))) } }); }} />
        <span className="muted">dias</span>
      </span>
      <small className="muted">{help} Padrão: {d[sec][k]}.</small>
    </label>
  );
  return (
    <form className="stack par-geral" onSubmit={(e) => { e.preventDefault(); if (!ro) save.run(); }}>
      {ro && <p className="muted par-note">Só administrador ou proprietário altera os parâmetros gerais.</p>}
      <fieldset>
        <legend>Conciliação bancária</legend>
        <div className="par-grid">
          {num('conciliacao', 'movementDays', 'Sugerir movimento até', 'Diferença entre a data do banco e a do lançamento no sistema.', 30)}
          {num('conciliacao', 'titleDays', 'Sugerir título em aberto até', 'Diferença entre a data do banco e o vencimento.', 90)}
          {num('conciliacao', 'autoDays', '“Conciliar sugestões” até', 'Só concilia sozinho quando há um único candidato do mesmo valor.', 10)}
        </div>
      </fieldset>
      <fieldset>
        <legend>Extrato</legend>
        <label className="par-field">
          <span>Período ao abrir</span>
          <select disabled={ro} value={f.extrato.period} onChange={(e) => { setOk(false); setF({ ...f, extrato: { period: e.target.value as TenantParams['extrato']['period'] } }); }}>
            <option value="month">Mês atual</option>
            <option value="last30">Últimos 30 dias</option>
            <option value="next30">Próximos 30 dias</option>
          </select>
        </label>
      </fieldset>
      <fieldset>
        <legend>Fluxo de caixa</legend>
        <div className="par-grid">
          <label className="par-field">
            <span>Projeção ao abrir</span>
            <select disabled={ro} value={f.fluxo.horizon} onChange={(e) => { setOk(false); setF({ ...f, fluxo: { ...f.fluxo, horizon: Number(e.target.value) as 30 | 60 | 90 } }); }}>
              <option value={30}>30 dias</option><option value={60}>60 dias</option><option value={90}>90 dias</option>
            </select>
          </label>
          <label className="par-field">
            <span>Cenário ao abrir</span>
            <select disabled={ro} value={f.fluxo.scenario} onChange={(e) => { setOk(false); setF({ ...f, fluxo: { ...f.fluxo, scenario: e.target.value as 'confirmed' | 'all' } }); }}>
              <option value="confirmed">Só confirmados</option>
              <option value="all">Com previstos (recorrentes)</option>
            </select>
          </label>
        </div>
      </fieldset>
      {save.error && <div className="error" role="alert">{save.error}</div>}
      {ok && <p className="par-ok" role="status">✓ Parâmetros salvos.</p>}
      {!ro && (
        <div className="row" style={{ gap: '.5rem' }}>
          <button disabled={save.busy}>{save.busy ? 'Salvando…' : 'Salvar'}</button>
          <button type="button" className="secondary" onClick={() => { setOk(false); setF({ ...f, conciliacao: d.conciliacao, extrato: d.extrato, fluxo: d.fluxo }); }}>Voltar ao padrão</button>
        </div>
      )}
    </form>
  );
}
