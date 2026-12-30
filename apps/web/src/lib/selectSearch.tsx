import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';

/**
 * Busca nos campos de seleção. Montado uma vez na raiz: qualquer <select> com mais de
 * MIN_OPTIONS opções, ao ser clicado/tocado (ou com Enter, espaço, setas ou uma letra),
 * abre uma lista com campo de busca no lugar da lista nativa. A escolha muda o próprio
 * <select> e dispara o "change" normal, então as telas não precisam mudar nada.
 * Listas curtas e selects com data-native ou multiple seguem com a lista do navegador.
 */
const MIN_OPTIONS = 7;

type Opt = { value: string; label: string; group: string | null; disabled: boolean; key: string };

export const normalize = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

/** Todas as palavras digitadas precisam aparecer (no texto da opção ou no nome do grupo). */
export function matches(o: { label: string; group: string | null }, q: string) {
  const words = normalize(q).split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = normalize(`${o.label} ${o.group ?? ''}`);
  return words.every((w) => hay.includes(w));
}

function readOptions(el: HTMLSelectElement): Opt[] {
  return Array.from(el.options)
    .filter((o) => !o.hidden)
    .map((o, i) => {
      const g = o.parentElement instanceof HTMLOptGroupElement ? o.parentElement.label : null;
      return { value: o.value, label: o.textContent?.trim() || o.label || '—', group: g, disabled: o.disabled || !!(o.parentElement as HTMLOptGroupElement | null)?.disabled, key: `${i}` };
    });
}

function eligible(t: EventTarget | null): HTMLSelectElement | null {
  if (!(t instanceof HTMLSelectElement)) return null;
  if (t.multiple || t.disabled || t.dataset.native !== undefined) return null;
  return t.options.length >= MIN_OPTIONS ? t : null;
}

function choose(el: HTMLSelectElement, value: string) {
  if (el.value !== value) {
    el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }
}

export function SelectSearchHost() {
  const [el, setEl] = useState<HTMLSelectElement | null>(null);
  const [seed, setSeed] = useState('');
  const [n, setN] = useState(0);
  useEffect(() => {
    const open = (t: HTMLSelectElement, s = '') => { setSeed(s); setEl(t); setN((x) => x + 1); };
    const onDown = (e: MouseEvent) => {
      const t = eligible(e.target);
      if (!t || e.button !== 0) return;
      e.preventDefault();
      t.focus();
      open(t);
    };
    // Celular: abre no toque (sem arrastar). touchend não-passivo impede a lista nativa.
    let start: { t: HTMLSelectElement; x: number; y: number } | null = null;
    const onTouchStart = (e: TouchEvent) => {
      const t = eligible(e.target);
      start = t ? { t, x: e.touches[0].clientX, y: e.touches[0].clientY } : null;
    };
    const onTouchEnd = (e: TouchEvent) => {
      const s = start; start = null;
      if (!s || eligible(e.target) !== s.t) return;
      const p = e.changedTouches[0];
      e.preventDefault();
      if (Math.hypot(p.clientX - s.x, p.clientY - s.y) > 10) return;
      open(s.t);
    };
    const onKey = (e: KeyboardEvent) => {
      const t = eligible(e.target);
      if (!t || e.ctrlKey || e.metaKey) return;
      const printable = e.key.length === 1 && e.key !== ' ';
      if (printable || ['Enter', ' ', 'ArrowDown', 'ArrowUp', 'F4'].includes(e.key)) {
        e.preventDefault();
        open(t, printable ? e.key : '');
      }
    };
    document.addEventListener('mousedown', onDown, true);
    document.addEventListener('touchstart', onTouchStart, { capture: true, passive: true });
    document.addEventListener('touchend', onTouchEnd, { capture: true, passive: false });
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('mousedown', onDown, true);
      document.removeEventListener('touchstart', onTouchStart, true);
      document.removeEventListener('touchend', onTouchEnd, true);
      document.removeEventListener('keydown', onKey, true);
    };
  }, []);
  if (!el) return null;
  return <SearchList key={n} el={el} seed={seed} onClose={() => setEl(null)} />;
}

function SearchList({ el, seed, onClose }: { el: HTMLSelectElement; seed: string; onClose: () => void }) {
  const [opts] = useState(() => readOptions(el));
  const [q, setQ] = useState(seed);
  const shown = opts.filter((o) => matches(o, q));
  const firstEnabled = (list: Opt[]) => list.findIndex((o) => !o.disabled);
  const [active, setActive] = useState(() => {
    const i = shown.findIndex((o) => o.value === el.value && !o.disabled);
    return i >= 0 && !seed ? i : firstEnabled(shown);
  });
  const [pos, setPos] = useState<CSSProperties>({ opacity: 0 });
  const boxRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const mobile = typeof window !== 'undefined' && window.matchMedia('(max-width: 860px)').matches;
  const label = el.getAttribute('aria-label') || (el.id && document.querySelector(`label[for="${CSS.escape(el.id)}"]`)?.textContent) || el.closest('label')?.firstChild?.textContent || 'Selecionar';

  const close = (refocus = true) => { onClose(); if (refocus) el.focus({ preventScroll: true }); };
  const pick = (o: Opt | undefined) => { if (!o || o.disabled) return; close(); choose(el, o.value); };

  // Posição: abaixo do campo (ou acima, se não couber); no celular vira painel de baixo
  useLayoutEffect(() => {
    const place = () => {
      if (mobile) { setPos({}); return; }
      const r = el.getBoundingClientRect();
      const width = Math.max(r.width, 260);
      const left = Math.min(Math.max(8, r.left), window.innerWidth - width - 8);
      const below = window.innerHeight - r.bottom - 8;
      const above = r.top - 8;
      const up = below < 260 && above > below;
      const maxHeight = Math.min(380, Math.max(160, up ? above : below));
      setPos(up ? { left, width, bottom: window.innerHeight - r.top + 4, maxHeight } : { left, width, top: r.bottom + 4, maxHeight });
    };
    place();
    const onScroll = (e: Event) => { if (!boxRef.current?.contains(e.target as Node)) place(); };
    window.addEventListener('resize', place);
    window.addEventListener('scroll', onScroll, true);
    return () => { window.removeEventListener('resize', place); window.removeEventListener('scroll', onScroll, true); };
  }, [el, mobile]);

  useEffect(() => { inputRef.current?.focus({ preventScroll: true }); }, []);
  useEffect(() => {
    const out = (e: Event) => { if (!boxRef.current?.contains(e.target as Node) && e.target !== el) close(false); };
    document.addEventListener('mousedown', out, true);
    document.addEventListener('touchstart', out, true);
    return () => { document.removeEventListener('mousedown', out, true); document.removeEventListener('touchstart', out, true); };
  });
  useEffect(() => { listRef.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: 'nearest' }); }, [active, q]);

  const move = (d: number) => {
    if (!shown.length) return;
    let i = active;
    for (let n = 0; n < shown.length; n++) {
      i = (i + d + shown.length) % shown.length;
      if (!shown[i].disabled) break;
    }
    setActive(i);
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); move(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); move(-1); }
    else if (e.key === 'Enter') { e.preventDefault(); pick(shown[active]); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
    else if (e.key === 'Tab') close();
  };

  let lastGroup: string | null = null;
  const listId = 'ss-list';
  const box = (
    <div ref={boxRef} className={`ss-pop${mobile ? ' ss-sheet' : ''}`} style={pos} role="dialog" aria-label={label} onKeyDown={onKey}>
      <input
        ref={inputRef}
        className="ss-search"
        type="search"
        placeholder="Digite para buscar…"
        aria-label={`Buscar em ${label}`}
        role="combobox"
        aria-expanded="true"
        aria-controls={listId}
        aria-activedescendant={shown[active] ? `ss-opt-${shown[active].key}` : undefined}
        autoComplete="off"
        value={q}
        onChange={(e) => { setQ(e.target.value); const next = opts.filter((o) => matches(o, e.target.value)); setActive(firstEnabled(next)); }}
      />
      <ul ref={listRef} id={listId} role="listbox" className="ss-list">
        {shown.map((o, i) => {
          const head = o.group !== lastGroup && o.group ? <li key={`g${o.key}`} role="presentation" className="ss-group">{o.group}</li> : null;
          lastGroup = o.group;
          return [
            head,
            <li
              key={o.key}
              id={`ss-opt-${o.key}`}
              role="option"
              aria-selected={o.value === el.value}
              aria-disabled={o.disabled || undefined}
              data-active={i === active}
              className={`ss-opt${o.value === el.value ? ' sel' : ''}${o.disabled ? ' dis' : ''}`}
              onMouseEnter={() => !o.disabled && setActive(i)}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pick(o)}
            >
              {o.label}
            </li>,
          ];
        })}
        {!shown.length && <li className="ss-empty" role="presentation">Nada encontrado para “{q}”</li>}
      </ul>
    </div>
  );
  return mobile ? <div className="ss-scrim">{box}</div> : box;
}
