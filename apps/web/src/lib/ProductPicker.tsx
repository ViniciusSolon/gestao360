import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { brl } from './api';

export interface PickerProduct { id: string; sku: string; name: string; price_cents: number | string; note?: string }

const norm = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
export const productLabel = (p: PickerProduct) => `${p.sku ? `${p.sku} — ` : ''}${p.name} (${brl(p.price_cents)})`;

/**
 * Escolha de produto com busca: digite parte do SKU ou do nome (sem se preocupar com acento) e
 * escolha na lista com clique, toque ou setas + Enter. Substitui a lista suspensa do navegador,
 * difícil de usar com catálogo grande.
 */
export function ProductPicker({ products, value, onChange, required, autoFocus, labelledBy }: {
  products: PickerProduct[]; value: string; onChange: (id: string) => void; required?: boolean; autoFocus?: boolean; labelledBy?: string;
}) {
  const listId = useId();
  const selected = products.find((p) => p.id === value) ?? null;
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const [hi, setHi] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);

  const shown = useMemo(() => {
    const terms = norm(q).split(/\s+/).filter(Boolean);
    const ok = (p: PickerProduct) => { const t = norm(`${p.sku} ${p.name}`); return terms.every((w) => t.includes(w)); };
    return products.filter(ok).slice(0, 200);
  }, [products, q]);

  // "Selecione um produto da lista" enquanto o texto não for uma escolha
  useEffect(() => {
    input.current?.setCustomValidity(required && !selected ? 'Selecione um produto da lista' : '');
  }, [required, selected]);
  useEffect(() => { setHi(0); }, [q]);
  useEffect(() => {
    list.current?.querySelector<HTMLElement>(`[data-i="${hi}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [hi, open]);

  const pick = (p: PickerProduct) => { onChange(p.id); setQ(''); setOpen(false); };
  const text = open ? q : selected ? productLabel(selected) : q;
  return (
    <div className="pp">
      <input
        ref={input} role="combobox" aria-labelledby={labelledBy} aria-expanded={open} aria-controls={listId} aria-autocomplete="list" autoComplete="off"
        autoFocus={autoFocus} value={text} placeholder="Digite o SKU ou o nome do produto"
        aria-activedescendant={open && shown[hi] ? `${listId}-${hi}` : undefined}
        onFocus={() => { setQ(''); setOpen(true); }}
        onBlur={() => setOpen(false)}
        onChange={(e) => { setQ(e.target.value); setOpen(true); if (value) onChange(''); }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); setHi((h) => Math.min(h + 1, shown.length - 1)); }
          else if (e.key === 'ArrowUp') { e.preventDefault(); setHi((h) => Math.max(h - 1, 0)); }
          else if (e.key === 'Enter' && open) { e.preventDefault(); if (shown[hi]) pick(shown[hi]); }
          else if (e.key === 'Escape') { setOpen(false); }
        }}
      />
      {open && (
        <ul className="pp-list" id={listId} role="listbox" ref={list}>
          {shown.length === 0 && <li className="pp-empty">Nenhum produto com “{q}”</li>}
          {shown.map((p, i) => (
            <li key={p.id} id={`${listId}-${i}`} data-i={i} role="option" aria-selected={p.id === value}
              className={`${i === hi ? 'hi' : ''} ${p.id === value ? 'sel' : ''}`}
              onMouseDown={(e) => e.preventDefault()} onMouseEnter={() => setHi(i)} onClick={() => pick(p)}>
              <span className="pp-sku">{p.sku}</span>
              <span className="pp-name">{p.name}{p.note && <small className="muted"> · {p.note}</small>}</span>
              <span className="pp-price">{brl(p.price_cents)}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
