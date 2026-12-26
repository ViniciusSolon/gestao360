import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { brl } from '../lib/api';

/**
 * Painel lateral "Filtros e ordenação" (DRE, Fluxo de caixa): seções com título, rodapé com
 * Limpar / Aplicar. Os filtros só valem ao aplicar. No celular ocupa a tela toda.
 */
export function FilterPanel({ title = 'Filtros e ordenação', onClose, onClear, onApply, children }: {
  title?: string; onClose: () => void; onClear: () => void; onApply: () => void; children: ReactNode;
}) {
  const id = useId();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', esc);
    ref.current?.focus();
    return () => window.removeEventListener('keydown', esc);
  }, [onClose]);
  return (
    <div className="fpanel-bg" role="presentation" onClick={onClose}>
      <div ref={ref} tabIndex={-1} className="fpanel" role="dialog" aria-modal="true" aria-labelledby={id} onClick={(e) => e.stopPropagation()}>
        <header className="fpanel-head">
          <h2 id={id}><span aria-hidden>☰</span> {title}</h2>
          <button type="button" className="icon-btn" aria-label="Fechar" onClick={onClose}>✕</button>
        </header>
        <form className="fpanel-body" onSubmit={(e) => { e.preventDefault(); onApply(); }} id={`${id}-f`}>
          {children}
        </form>
        <footer className="fpanel-foot">
          <button type="button" className="link-btn" onClick={onClear}>Limpar</button>
          <button type="submit" form={`${id}-f`}>Aplicar</button>
        </footer>
      </div>
    </div>
  );
}

export function FilterSection({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
  return (
    <fieldset className="fsec">
      <legend className="fsec-head">{title}</legend>
      <div className="fsec-body">
        {action && <div className="fsec-action">{action}</div>}
        {children}
      </div>
    </fieldset>
  );
}

export interface PickOption { id: string; name: string; active?: boolean; hint?: string }

/** Seleção de vários itens numa lista com caixas de marcar (vazio = todos). */
export function MultiPick({ label, options, value, onChange, placeholder = 'Selecione...', noneLabel }: {
  label: string; options: PickOption[]; value: string[]; onChange: (v: string[]) => void; placeholder?: string;
  /** item "sem o campo" (ex.: "Sem vendedor"), enviado como "none" */
  noneLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const box = useRef<HTMLDivElement>(null);
  const id = useId();
  useEffect(() => {
    if (!open) return;
    const out = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); setOpen(false); } };
    document.addEventListener('mousedown', out);
    box.current?.addEventListener('keydown', esc);
    const el = box.current;
    return () => { document.removeEventListener('mousedown', out); el?.removeEventListener('keydown', esc); };
  }, [open]);
  const all: PickOption[] = [...(noneLabel ? [{ id: 'none', name: noneLabel }] : []), ...options];
  const names = all.filter((o) => value.includes(o.id)).map((o) => o.name);
  const shown = q ? all.filter((o) => o.name.toLowerCase().includes(q.toLowerCase())) : all;
  const flip = (oid: string) => onChange(value.includes(oid) ? value.filter((x) => x !== oid) : [...value, oid]);
  return (
    <div className="mpick" ref={box}>
      <span className="mpick-label" id={`${id}-l`}>{label}</span>
      <button type="button" className="mpick-btn" aria-haspopup="listbox" aria-expanded={open} aria-labelledby={`${id}-l ${id}-v`} onClick={() => setOpen(!open)}>
        <span id={`${id}-v`} className={names.length ? '' : 'muted'}>
          {names.length === 0 ? placeholder : names.length <= 2 ? names.join(', ') : `${names.length} selecionados`}
        </span>
        <span aria-hidden className="mpick-caret">▾</span>
      </button>
      {open && (
        <div className="mpick-pop" role="listbox" aria-multiselectable="true" aria-labelledby={`${id}-l`}>
          {all.length > 8 && <input className="mpick-q" placeholder="Buscar…" value={q} onChange={(e) => setQ(e.target.value)} autoFocus aria-label={`Buscar em ${label}`} />}
          {shown.map((o) => (
            <label key={o.id} className="mpick-opt" role="option" aria-selected={value.includes(o.id)}>
              <input type="checkbox" checked={value.includes(o.id)} onChange={() => flip(o.id)} />
              <span>{o.name}{o.active === false && <small className="muted"> (inativo)</small>}{o.hint && <small className="muted"> {o.hint}</small>}</span>
            </label>
          ))}
          {shown.length === 0 && <p className="muted mpick-empty">Nada encontrado.</p>}
          {value.length > 0 && <button type="button" className="link-btn mpick-clear" onClick={() => onChange([])}>Limpar seleção</button>}
        </div>
      )}
    </div>
  );
}

export interface AccountOption { id: string | null; name: string; active: boolean; balanceCents: number }

/** Contas financeiras com o saldo de hoje, para marcar (nenhuma marcada = todas). */
export function AccountChecks({ accounts, value, onChange }: { accounts: AccountOption[]; value: string[]; onChange: (v: string[]) => void }) {
  return (
    <div className="acc-checks">
      {accounts.map((a) => {
        const key = a.id ?? 'none';
        const on = value.includes(key);
        return (
          <label key={key} className={`acc-check${on ? ' on' : ''}`}>
            <input type="checkbox" checked={on} onChange={() => onChange(on ? value.filter((x) => x !== key) : [...value, key])} />
            <span className="acc-check-txt">
              <b>{a.name}{!a.active && <small className="muted"> (inativa)</small>}</b>
              <small className={a.balanceCents < 0 ? 'neg' : 'pos'}>{brl(a.balanceCents)}</small>
            </span>
          </label>
        );
      })}
    </div>
  );
}
