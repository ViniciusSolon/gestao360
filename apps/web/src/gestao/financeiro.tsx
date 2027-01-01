import { Link } from 'react-router-dom';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import type { RiskView } from './risco';
import { api, brl, toCents, useApi, useSubmit } from '../lib/api';

/**
 * Financeiro › Receitas e Despesas (migration 057): peças compartilhadas pelas duas telas.
 * Toda lista de seleção (conta, forma de pagamento, centro, categoria) é da empresa: quem é
 * gerente para cima cadastra uma opção nova ali mesmo no campo, ou em "Opções" na lista.
 */
export type Kind = 'receitas' | 'despesas';
export type Situation = 'open' | 'overdue' | 'paid' | 'canceled';
export type OptionKind = 'account' | 'method' | 'center' | 'category_in' | 'category_out';
export interface FinOption { id: string; kind: OptionKind; name: string; active: boolean }
export interface OptionsResp { canManage: boolean; items: FinOption[] }
export interface Party { id: string; name: string; cnpj?: string | null }

export interface Titulo {
  id: string; party_id: string; party_name: string; party_cnpj: string | null; description: string;
  number: number; installments: number; issue_date: string; due_date: string;
  amount_cents: number; paid_cents: number; open_cents: number; paid_on: string | null;
  status: 'open' | 'paid' | 'canceled'; situation: Situation; days_late: number;
  account_id: string | null; account_name: string | null; method_id: string | null; method_name: string | null;
  center_id: string | null; center_name: string | null; category_id: string | null; category_name: string | null;
  seller_id: string | null; seller_name: string | null;
  subtotal_cents: number; deductions_cents: number; additions_cents: number;
  document: string | null; notes: string | null; group_id: string | null; plan: 'installments' | 'monthly' | null;
  order_id: string | null; order_number: number | null; proposal_id: string | null; scheduled: boolean;
  /** Receitas em aberto: risco de atraso do cliente (com o motivo) */
  risk?: RiskView | null;
}
export interface ListResp {
  canEdit: boolean; today: string; rows: Titulo[];
  totals: { open_cents: number; overdue_cents: number; overdue_count: number; paid_month_cents: number };
}
export interface Payment { id: string; amount_cents: number; paid_on: string; note: string | null; created_by_name: string | null }
export interface DetailResp {
  canEdit: boolean; today: string; title: Titulo; payments: Payment[];
  group: { id: string; number: number; installments: number; due_date: string; amount_cents: number; situation: Situation }[];
}

export const KIND_TEXT = {
  receitas: { one: 'receita', One: 'Receita', title: 'Receitas', party: 'Cliente', partyLower: 'cliente', paid: 'Recebida', paidMonth: 'Recebido no mês', open: 'A receber', category: 'category_in' as OptionKind },
  despesas: { one: 'despesa', One: 'Despesa', title: 'Despesas', party: 'Fornecedor', partyLower: 'fornecedor', paid: 'Paga', paidMonth: 'Pago no mês', open: 'A pagar', category: 'category_out' as OptionKind },
} as const;

export const OPTION_LABEL: Record<OptionKind, string> = {
  account: 'Conta financeira', method: 'Forma de pagamento', center: 'Centro de resultado',
  category_in: 'Categoria de receita', category_out: 'Categoria de despesa',
};

export const SITUATION_TEXT: Record<Kind, Record<Situation, string>> = {
  receitas: { open: 'Em aberto', overdue: 'Vencida', paid: 'Recebida', canceled: 'Cancelada' },
  despesas: { open: 'Em aberto', overdue: 'Vencida', paid: 'Paga', canceled: 'Cancelada' },
};

/** "AAAA-MM-DD" → "DD/MM/AAAA" sem passar por fuso horário. */
export const dayBR = (d: string | null | undefined) => (d ? d.slice(0, 10).split('-').reverse().join('/') : '—');
export const centsToInput = (c: number) => (c ? (c / 100).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '');
/** Soma meses a uma data "AAAA-MM-DD" como o Postgres (31/01 + 1 mês = 28 ou 29/02). */
export function addMonths(iso: string, n: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const first = new Date(Date.UTC(y, m - 1 + n, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), Math.min(d, last))).toISOString().slice(0, 10);
}
export function splitCents(total: number, n: number): number[] {
  const base = Math.floor(total / n);
  const rest = total - base * n;
  return Array.from({ length: n }, (_, i) => base + (i < rest ? 1 : 0));
}

export function SituationBadge({ kind, t }: { kind: Kind; t: Pick<Titulo, 'situation' | 'days_late' | 'paid_cents' | 'status'> }) {
  const partial = t.status === 'open' && t.paid_cents > 0;
  return (
    <span className={`badge rec-${t.situation}`}>
      {t.situation === 'paid' ? '✓ ' : t.situation === 'overdue' ? '⚠ ' : ''}
      {SITUATION_TEXT[kind][t.situation]}
      {t.situation === 'overdue' && ` há ${t.days_late} dia${t.days_late === 1 ? '' : 's'}`}
      {partial && ' · parcial'}
    </span>
  );
}

/** Opções da empresa (todas as listas), com quem pode cadastrar. */
export function useFinOptions() {
  return useApi<OptionsResp>('/finance/options');
}

/**
 * Campo de seleção de uma lista da empresa. Para gerente para cima, a última opção é
 * "＋ Cadastrar nova…": abre um campo ali mesmo, salva e já seleciona.
 */
export function OptionSelect({ kind, label, value, onChange, options, onAdded, disabled }: {
  kind: OptionKind; label: string; value: string | null; onChange: (id: string | null) => void;
  options: OptionsResp | null; onAdded: () => void; disabled?: boolean;
}) {
  const id = useId();
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const list = (options?.items ?? []).filter((o) => o.kind === kind && (o.active || o.id === value));
  const add = useSubmit(async () => {
    const o = await api<FinOption>('/finance/options', { method: 'POST', body: { kind, name } });
    onAdded();
    onChange(o.id);
    setAdding(false);
    setName('');
  });
  const submit = (e: FormEvent) => { e.preventDefault(); e.stopPropagation(); if (name.trim()) add.run(); };
  return (
    <div className="fin-field">
      <label htmlFor={id}>{label}</label>
      {!adding ? (
        <select id={id} value={value ?? ''} disabled={disabled}
          onChange={(e) => (e.target.value === '__new' ? setAdding(true) : onChange(e.target.value || null))}>
          <option value="">Selecione…</option>
          {list.map((o) => <option key={o.id} value={o.id}>{o.name}{o.active ? '' : ' (desativada)'}</option>)}
          {options?.canManage && <option value="__new">＋ Cadastrar nova…</option>}
        </select>
      ) : (
        <div className="fin-add" role="group" aria-label={`Cadastrar ${label.toLowerCase()}`}>
          <input autoFocus maxLength={80} placeholder={`Nova ${label.toLowerCase()}`} value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') submit(e); if (e.key === 'Escape') setAdding(false); }} />
          <button type="button" className="sm" disabled={add.busy || !name.trim()} onClick={submit}>Salvar</button>
          <button type="button" className="secondary sm" onClick={() => { setAdding(false); setName(''); }}>Cancelar</button>
        </div>
      )}
      {add.error && <small className="error" role="alert">{add.error}</small>}
    </div>
  );
}

/** "Opções": as listas da empresa, para cadastrar, renomear e desativar (gerente para cima). */
export function OptionsManager({ kind, onClose }: { kind: Kind; onClose: () => void }) {
  const opts = useFinOptions();
  const tabs: OptionKind[] = ['account', 'method', 'center', KIND_TEXT[kind].category];
  const [tab, setTab] = useState<OptionKind>(tabs[0]);
  const [name, setName] = useState('');
  const items = (opts.data?.items ?? []).filter((o) => o.kind === tab);
  const add = useSubmit(async () => {
    await api('/finance/options', { method: 'POST', body: { kind: tab, name } });
    setName('');
    opts.reload();
  });
  const patch = useSubmit(async (o: FinOption, body: Partial<Pick<FinOption, 'name' | 'active'>>) => {
    await api(`/finance/options/${o.id}`, { method: 'PATCH', body });
    opts.reload();
  });
  useEffect(() => {
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [onClose]);
  return (
    <div className="modal-bg" role="dialog" aria-modal="true" aria-labelledby="fo-title" onClick={onClose}>
      <div className="card modal stack fin-options" onClick={(e) => e.stopPropagation()}>
        <div className="row between">
          <h2 id="fo-title" style={{ margin: 0 }}>Opções das listas</h2>
          <button type="button" className="tap-icon" aria-label="Fechar" onClick={onClose}>×</button>
        </div>
        <p className="muted" style={{ margin: 0, fontSize: '.88rem' }}>
          O que aparece para escolher nos títulos. Opção desativada some das listas, mas continua nos títulos que já a usam.
          {' '}Para excluir uma opção criada errado, use <Link to="/app/organizacao/parametros">Organização › Parâmetros</Link>.
        </p>
        <div className="seg" role="tablist" aria-label="Lista">
          {tabs.map((k) => (
            <button key={k} type="button" role="tab" aria-selected={tab === k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>
              {OPTION_LABEL[k].replace(' de receita', '').replace(' de despesa', '')}
            </button>
          ))}
        </div>
        {!opts.data?.canManage && <p className="muted" style={{ margin: 0 }}>Só gerente, administrador ou proprietário altera estas listas.</p>}
        <ul className="fin-opt-list">
          {items.map((o) => <OptionRow key={o.id} o={o} canManage={!!opts.data?.canManage} onSave={(b) => patch.run(o, b)} />)}
          {opts.data && !items.length && <li className="muted">Nenhuma opção ainda.</li>}
        </ul>
        {opts.data?.canManage && (
          <form className="fin-add" onSubmit={(e) => { e.preventDefault(); if (name.trim()) add.run(); }}>
            <input maxLength={80} placeholder={`Nova: ${OPTION_LABEL[tab].toLowerCase()}`} value={name} onChange={(e) => setName(e.target.value)} aria-label={`Nova ${OPTION_LABEL[tab].toLowerCase()}`} />
            <button disabled={add.busy || !name.trim()}>Adicionar</button>
          </form>
        )}
        {(add.error || patch.error) && <div className="error" role="alert">{add.error || patch.error}</div>}
      </div>
    </div>
  );
}

function OptionRow({ o, canManage, onSave }: { o: FinOption; canManage: boolean; onSave: (b: Partial<Pick<FinOption, 'name' | 'active'>>) => void }) {
  const [name, setName] = useState(o.name);
  useEffect(() => setName(o.name), [o.name]);
  const commit = () => { if (name.trim() && name.trim() !== o.name) onSave({ name: name.trim() }); else setName(o.name); };
  return (
    <li className={o.active ? '' : 'off'}>
      <input value={name} disabled={!canManage} maxLength={80} aria-label="Nome da opção"
        onChange={(e) => setName(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === 'Enter' && (e.currentTarget as HTMLInputElement).blur()} />
      <label className="switch">
        <input type="checkbox" checked={o.active} disabled={!canManage} onChange={(e) => onSave({ active: e.target.checked })} />
        {o.active ? 'Ativa' : 'Desativada'}
      </label>
    </li>
  );
}

/** Busca do cliente (receitas) ou fornecedor (despesas), com cadastro rápido ali mesmo. */
export function PartyPicker({ kind, value, onChange, disabled }: {
  kind: Kind; value: Party | null; onChange: (p: Party) => void; disabled?: boolean;
}) {
  const t = KIND_TEXT[kind];
  const listId = useId();
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const [results, setResults] = useState<Party[]>([]);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [newDoc, setNewDoc] = useState('');
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const h = setTimeout(() => {
      api<Party[]>(`/finance/${kind}/parties${q.trim() ? `?q=${encodeURIComponent(q.trim())}` : ''}`).then(setResults).catch(() => setResults([]));
    }, 200);
    return () => clearTimeout(h);
  }, [q, open, kind]);
  useEffect(() => {
    const out = (e: PointerEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('pointerdown', out);
    return () => document.removeEventListener('pointerdown', out);
  }, []);
  const create = useSubmit(async () => {
    const p = kind === 'despesas'
      ? await api<Party>('/suppliers', { method: 'POST', body: { name: newName, cnpj: newDoc || null } })
      : await api<Party>('/carteira/customers', { method: 'POST', body: { name: newName, cnpj: newDoc || null } });
    onChange({ id: p.id, name: p.name, cnpj: p.cnpj ?? null });
    setCreating(false); setNewName(''); setNewDoc(''); setOpen(false); setQ('');
  });

  if (value && !open && !creating) {
    return (
      <div className="fin-party-chosen">
        <span><b>{value.name}</b>{value.cnpj && <small className="muted"> · {value.cnpj}</small>}</span>
        {!disabled && <button type="button" className="secondary sm" onClick={() => { setOpen(true); setQ(''); }}>Trocar</button>}
      </div>
    );
  }
  if (creating) {
    return (
      <div className="fin-party-new" role="group" aria-label={`Cadastrar ${t.partyLower}`}>
        <input autoFocus maxLength={160} placeholder={kind === 'despesas' ? 'Razão social ou nome' : 'Nome do cliente'} value={newName} onChange={(e) => setNewName(e.target.value)} />
        <input maxLength={30} placeholder={kind === 'despesas' ? 'CNPJ ou CPF (opcional)' : 'CNPJ (opcional)'} value={newDoc} onChange={(e) => setNewDoc(e.target.value)}
          autoCapitalize="characters" autoCorrect="off" spellCheck={false} />
        <div className="row" style={{ gap: '.4rem' }}>
          <button type="button" className="sm" disabled={create.busy || !newName.trim()} onClick={() => create.run()}>Cadastrar {t.partyLower}</button>
          <button type="button" className="secondary sm" onClick={() => setCreating(false)}>Cancelar</button>
        </div>
        {create.error && <small className="error" role="alert">{create.error}</small>}
      </div>
    );
  }
  return (
    <div className="fin-party" ref={box}>
      <input role="combobox" aria-label={t.party} aria-expanded={open} aria-controls={listId} aria-autocomplete="list" disabled={disabled}
        placeholder={`Pesquise por nome ou CNPJ do ${t.partyLower}…`} value={q}
        onFocus={() => setOpen(true)} onChange={(e) => { setQ(e.target.value); setOpen(true); }} />
      {open && (
        <ul id={listId} role="listbox" className="fin-party-list">
          {results.map((p) => (
            <li key={p.id} role="option" aria-selected={value?.id === p.id}>
              <button type="button" onClick={() => { onChange(p); setOpen(false); setQ(''); }}>
                {p.name}{p.cnpj && <small className="muted"> · {p.cnpj}</small>}
              </button>
            </li>
          ))}
          {!results.length && <li className="muted fin-party-empty">Nenhum {t.partyLower} encontrado.</li>}
          <li><button type="button" className="fin-party-add" onClick={() => { setCreating(true); setNewName(q); setOpen(false); }}>＋ Cadastrar {t.partyLower}{q.trim() ? ` “${q.trim()}”` : ''}</button></li>
        </ul>
      )}
    </div>
  );
}

/** Valor em reais: digita "1.234,56"; formata ao sair do campo. */
export function MoneyInput({ id, value, onChange, disabled, invalid }: { id?: string; value: string; onChange: (v: string) => void; disabled?: boolean; invalid?: boolean }) {
  return (
    <div className={`fin-money ${invalid ? 'invalid' : ''}`}>
      <span aria-hidden="true">R$</span>
      <input id={id} inputMode="decimal" placeholder="0,00" value={value} disabled={disabled} aria-invalid={invalid || undefined}
        onChange={(e) => onChange(e.target.value.replace(/[^\d.,]/g, ''))}
        onBlur={() => { const c = toCents(value); if (value && Number.isFinite(c)) onChange(centsToInput(c)); }} />
    </div>
  );
}

/** Baixa: valor (total ou parcial), data e observação. */
export function FinPayDialog({ kind, t, today, onClose, onSaved }: { kind: Kind; t: Titulo; today: string; onClose: () => void; onSaved: () => void }) {
  const [value, setValue] = useState(centsToInput(t.open_cents));
  const [paidOn, setPaidOn] = useState(today);
  const [note, setNote] = useState('');
  // conta onde o dinheiro entrou/saiu (fluxo de caixa); começa na conta do título
  const [accountId, setAccountId] = useState(t.account_id ?? '');
  const accounts = (useFinOptions().data?.items ?? []).filter((o) => o.kind === 'account' && (o.active || o.id === t.account_id));
  const cents = toCents(value);
  const valid = Number.isFinite(cents) && cents > 0 && cents <= t.open_cents;
  const verb = kind === 'receitas' ? 'recebido' : 'pago';
  const save = useSubmit(async () => {
    await api(`/finance/${kind}/${t.id}/payments`, { method: 'POST', body: { amountCents: cents, paidOn, note: note || null, accountId: accountId || null } });
    onSaved();
  });
  return (
    <div className="modal-bg" role="dialog" aria-modal="true" aria-labelledby="fpay-title" onClick={onClose}>
      <form className="card modal stack" onClick={(e) => e.stopPropagation()} onSubmit={(e) => { e.preventDefault(); if (valid) save.run(); }}>
        <h2 id="fpay-title" style={{ margin: 0 }}>Dar baixa</h2>
        <small className="muted">{t.description} · {t.party_name}{t.installments > 1 ? ` · parcela ${t.number}/${t.installments}` : ''} · vence {dayBR(t.due_date)}</small>
        <div className="row wrap" style={{ gap: '.5rem 1.5rem' }}>
          <div><small className="muted">Total</small><div><b>{brl(t.amount_cents)}</b></div></div>
          <div><small className="muted">Já {verb}</small><div>{brl(t.paid_cents)}</div></div>
          <div><small className="muted">Saldo</small><div><b>{brl(t.open_cents)}</b></div></div>
        </div>
        <label className="stack" style={{ gap: '.25rem' }}>
          <span>Valor {verb}</span>
          <MoneyInput value={value} onChange={setValue} invalid={Number.isFinite(cents) && cents > t.open_cents} />
        </label>
        {Number.isFinite(cents) && cents > t.open_cents && <small className="error">O valor passa do saldo ({brl(t.open_cents)}).</small>}
        {valid && cents < t.open_cents && <small className="muted">Pagamento parcial: o título continua em aberto com {brl(t.open_cents - cents)}.</small>}
        <label className="stack" style={{ gap: '.25rem' }}>
          <span>Data do pagamento</span>
          <input type="date" required max={today} value={paidOn} onChange={(e) => setPaidOn(e.target.value)} />
        </label>
        <label className="stack" style={{ gap: '.25rem' }}>
          <span>{kind === 'receitas' ? 'Conta onde entrou' : 'Conta de onde saiu'}</span>
          <select value={accountId} onChange={(e) => setAccountId(e.target.value)}>
            <option value="">Sem conta</option>
            {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
        </label>
        <label className="stack" style={{ gap: '.25rem' }}>
          <span>Observação (opcional)</span>
          <input maxLength={300} placeholder="Ex.: comprovante, banco" value={note} onChange={(e) => setNote(e.target.value)} />
        </label>
        {save.error && <div className="error" role="alert">{save.error}</div>}
        <div className="row" style={{ gap: '.5rem', justifyContent: 'flex-end' }}>
          <button type="button" className="secondary" onClick={onClose}>Cancelar</button>
          <button disabled={save.busy || !valid}>{save.busy ? 'Salvando…' : 'Confirmar baixa'}</button>
        </div>
      </form>
    </div>
  );
}
