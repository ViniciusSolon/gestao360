import { useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api, dateTimeBR, useApi } from '../../lib/api';
import { ST, buildXlsx, download, norm, readSpreadsheet, type Cell, type OutSheet, type Sheet } from '../../lib/planilha';

/**
 * Lever Gestão › Migrações: importa planilhas (.xlsx/.csv) no modelo Lever e faz backup no mesmo
 * modelo. As colunas são reconhecidas pelo nome (inclusive nomes comuns de outros sistemas), a
 * ordem não importa e colunas extras são ignoradas. A linha que falha volta numa planilha de
 * correção, com o motivo; corrigida, ela é importada de novo na mesma tela.
 */
type Kind = 'clientes' | 'produtos' | 'financas' | 'centros' | 'categorias' | 'inventario';
interface Column { key: string; label: string; required?: boolean; help: string; example: string; aliases?: string[]; width?: number }
interface Layout { kind: Kind; label: string; sheet: string; title: string; intro: string; columns: Column[] }
interface ImportRow {
  id: string; kind: Kind; file_name: string; total: number; processed: number; imported: number; skipped: number; failed: number;
  status: 'running' | 'done'; created_at: string; finished_at: string | null; user_name: string | null;
}
interface RowResult { line: number; status: 'imported' | 'skipped' | 'failed'; message?: string }
interface Parsed {
  fileName: string; sheetName: string; rows: { line: number; values: Record<string, Cell> }[];
  mapped: { header: string; col: Column }[]; ignored: string[]; missing: Column[];
}

const ICON: Record<Kind, string> = { clientes: '👥', produtos: '📦', financas: '💰', centros: '🏷', categorias: '🗂', inventario: '📋' };
const BATCH = 200;
const today = () => new Date().toLocaleDateString('sv-SE');

function matcher(cols: Column[]) {
  const map = new Map<string, Column>();
  for (const c of cols) {
    for (const name of [c.label, c.label.replace(/\(.*?\)/g, ''), ...(c.aliases ?? [])]) {
      const k = norm(name);
      if (k && !map.has(k)) map.set(k, c);
    }
  }
  return (header: string) => map.get(norm(header)) ?? null;
}

/** Aba da planilha a importar: a com o nome do modelo; senão a primeira que não é de instruções. */
function pickSheet(sheets: Sheet[], l: Layout): Sheet | undefined {
  const want = [norm(l.sheet), norm(l.label)];
  return sheets.find((s) => want.includes(norm(s.name))) ?? sheets.find((s) => !/^instru/.test(norm(s.name)) && s.rows.length) ?? sheets[0];
}

function parse(sheets: Sheet[], l: Layout, fileName: string): Parsed {
  const sh = pickSheet(sheets, l);
  if (!sh || !sh.rows.length) throw new Error('A planilha está vazia.');
  const [head, ...body] = sh.rows;
  const match = matcher(l.columns);
  const mapped: Parsed['mapped'] = [];
  const ignored: string[] = [];
  const idx: [number, Column][] = [];
  head.cells.forEach((h, i) => {
    const header = h === null ? '' : String(h).trim();
    if (!header) return;
    const col = match(header);
    if (col && !idx.some(([, c]) => c.key === col.key)) { idx.push([i, col]); mapped.push({ header, col }); } else ignored.push(header);
  });
  const missing = l.columns.filter((c) => c.required && !idx.some(([, x]) => x.key === c.key));
  const rows = body.map((r) => ({ line: r.line, values: Object.fromEntries(idx.map(([i, c]) => [c.key, r.cells[i] ?? null])) }))
    .filter((r) => Object.values(r.values).some((v) => v !== null && v !== ''));
  return { fileName, sheetName: sh.name, rows, mapped, ignored, missing };
}

/** Aba de dados (cabeçalho do modelo + linhas) e aba de instruções. */
function modelSheets(l: Layout, data: Record<string, string>[] = []): OutSheet[] {
  const header = { cells: l.columns.map((c) => (c.required ? `${c.label} *` : c.label)), styles: l.columns.map((c) => (c.required ? ST.required : ST.header)) };
  return [
    { name: l.sheet, freezeHeader: true, widths: l.columns.map((c) => c.width ?? 16), rows: [header, ...data.map((r) => ({ cells: l.columns.map((c) => r[c.key] ?? '') }))] },
    instructions(l),
  ];
}
function instructions(l: Layout): OutSheet {
  return {
    name: `Instruções ${l.label}`.slice(0, 31),
    widths: [28, 12, 70, 26],
    rows: [
      { cells: [`Modelo Lever 360 · ${l.label}`], style: ST.title },
      { cells: [l.intro], style: ST.wrap },
      { cells: [] },
      { cells: ['Coluna', 'Obrigatória', 'Como preencher', 'Exemplo'], style: ST.header },
      ...l.columns.map((c) => ({ cells: [c.label, c.required ? 'Sim' : '', c.help, c.example], styles: [ST.bold, undefined, ST.wrap, undefined] })),
      { cells: [] },
      { cells: ['Regras'], style: ST.bold },
      ...RULES.map((r) => ({ cells: [`• ${r}`] })),
    ],
  };
}
const RULES = [
  'A primeira linha é o cabeçalho. Use os nomes do modelo; nomes comuns de outros sistemas (ex.: "Razão social", "CPF/CNPJ") também são reconhecidos.',
  'A ordem das colunas pode mudar e colunas a mais são ignoradas. Colunas com * são obrigatórias.',
  'Deixe em branco o que não tiver. Linhas totalmente em branco são puladas.',
  'Valores em reais e números: 1.250,00 ou 1250.00. Datas: DD/MM/AAAA. Sim ou Não onde pedido.',
  'Máximo de 5.000 registros por importação. Aceita .xlsx e .csv (separado por ; ou ,).',
  'Registro que já existe (mesmo CNPJ, mesmo código...) não é importado de novo.',
];

export function Migracoes() {
  const lay = useApi<{ maxRows: number; layouts: Layout[] }>('/migrations/layouts');
  const [params, setParams] = useSearchParams();
  const kind = (params.get('aba') as Kind) || 'clientes';
  const layouts = lay.data?.layouts ?? [];
  const l = layouts.find((x) => x.kind === kind) ?? layouts[0];
  const hist = useApi<{ items: ImportRow[] }>(l ? `/migrations?kind=${l.kind}` : null);
  const [backup, setBackup] = useState<'idle' | 'busy' | 'error'>('idle');

  const doBackup = async () => {
    setBackup('busy');
    try {
      const sheets: OutSheet[] = [];
      for (const x of layouts) {
        const r = await api<{ rows: Record<string, string>[] }>(`/migrations/export/${x.kind}`).catch((e) => (e?.status === 403 ? null : Promise.reject(e)));
        if (r) sheets.push(modelSheets(x, r.rows)[0]);
      }
      download(buildXlsx(sheets), `backup-lever-${today()}.xlsx`);
      setBackup('idle');
    } catch { setBackup('error'); }
  };

  if (lay.error) return <div className="error" role="alert">{lay.error.message}</div>;
  if (!l) return <p className="muted">Carregando…</p>;
  return (
    <section className="stack mig" aria-labelledby="mig-title">
      <div className="page-head fin-head">
        <div>
          <small className="muted">Lever Gestão</small>
          <h1 id="mig-title" style={{ margin: 0 }}>Migrações</h1>
        </div>
        <div className="row fin-head-actions">
          <button type="button" className="secondary" onClick={doBackup} disabled={backup === 'busy'} title="Baixa todos os dados no modelo Lever (uma aba por cadastro)">
            {backup === 'busy' ? 'Gerando backup…' : '☁ Fazer backup'}
          </button>
        </div>
      </div>
      {backup === 'error' && <div className="error" role="alert">Não foi possível gerar o backup. Tente de novo.</div>}

      <div className="ped-tabs mig-tabs" role="tablist" aria-label="O que importar">
        {layouts.map((x) => (
          <button key={x.kind} type="button" role="tab" aria-selected={x.kind === l.kind} className={x.kind === l.kind ? 'on' : ''}
            onClick={() => setParams((p) => { p.set('aba', x.kind); return p; }, { replace: true })}>
            <span aria-hidden="true">{ICON[x.kind]}</span> {x.label}
          </button>
        ))}
      </div>

      <Importar key={l.kind} l={l} maxRows={lay.data!.maxRows} onDone={hist.reload} />

      <section className="card stack" aria-labelledby="mig-hist">
        <h2 id="mig-hist" style={{ margin: 0, fontSize: '1.1rem' }}>Listagem de migrados · {l.label}</h2>
        <Historico l={l} items={hist.data?.items ?? null} />
      </section>
    </section>
  );
}

function Importar({ l, maxRows, onDone }: { l: Layout; maxRows: number; onDone: () => void }) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [parsed, setParsed] = useState<Parsed | null>(null);
  const [readErr, setReadErr] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  const [run, setRun] = useState<null | { imp: ImportRow; results: RowResult[]; running: boolean; error?: string }>(null);
  const [exporting, setExporting] = useState(false);

  const pick = async (f: File) => {
    setReadErr(null); setParsed(null); setRun(null); setReading(true);
    try {
      const p = parse(await readSpreadsheet(f), l, f.name);
      if (!p.rows.length) throw new Error('Nenhum registro abaixo do cabeçalho.');
      if (p.rows.length > maxRows) throw new Error(`A planilha tem ${p.rows.length.toLocaleString('pt-BR')} registros; o máximo é ${maxRows.toLocaleString('pt-BR')} por importação. Divida em partes.`);
      setParsed(p);
    } catch (e) { setReadErr((e as Error).message); } finally { setReading(false); }
  };

  const migrate = async () => {
    if (!parsed) return;
    let imp = await api<ImportRow>('/migrations', { method: 'POST', body: { kind: l.kind, fileName: parsed.fileName.slice(0, 200), total: parsed.rows.length } });
    const results: RowResult[] = [];
    setRun({ imp, results, running: true });
    try {
      for (let i = 0; i < parsed.rows.length; i += BATCH) {
        const body = { start: i, rows: parsed.rows.slice(i, i + BATCH) };
        let r: ImportRow & { results: RowResult[] } | null = null;
        for (let attempt = 0; !r; attempt++) {
          try { r = await api(`/migrations/${imp.id}/rows`, { method: 'POST', body }); } catch (e) {
            // queda de conexão: reenviar o mesmo lote é seguro (não importa duas vezes)
            const st = (e as { status?: number }).status ?? 0;
            if (attempt >= 3 || (st >= 400 && st < 500)) throw e;
            await new Promise((res) => setTimeout(res, 1500 * (attempt + 1)));
          }
        }
        results.push(...r.results);
        imp = r;
        setRun({ imp, results: [...results], running: true });
      }
      imp = await api<ImportRow>(`/migrations/${imp.id}/finish`, { method: 'POST' });
      setRun({ imp, results, running: false });
    } catch (e) {
      setRun({ imp, results, running: false, error: (e as Error).message });
    }
    onDone();
  };

  const exportCurrent = async () => {
    setExporting(true);
    try {
      const r = await api<{ rows: Record<string, string>[] }>(`/migrations/export/${l.kind}`);
      download(buildXlsx(modelSheets(l, r.rows)), `${l.kind}-lever-${today()}.xlsx`);
    } finally { setExporting(false); }
  };

  const busy = !!run?.running;
  const done = run && !run.running;
  const pct = run ? Math.round((run.imp.processed / run.imp.total) * 100) : 0;

  return (
    <div className="card mig-box">
      <div className="mig-side">
        <h2><span aria-hidden="true">{ICON[l.kind]}</span> {l.title}</h2>
        <p className="muted">Siga os passos ao lado para trazer seus dados com segurança.</p>
        <p className="muted mig-intro">{l.intro}</p>
      </div>
      <ol className="mig-steps">
        <li className="mig-step">
          <h3><span className="mig-n">1</span> Baixe o modelo de importação</h3>
          <div className="row mig-actions">
            <button type="button" onClick={() => download(buildXlsx(modelSheets(l)), `modelo-lever-${l.kind}.xlsx`)}>⬇ Baixar modelo Lever</button>
            <button type="button" className="secondary" onClick={exportCurrent} disabled={exporting}>{exporting ? 'Gerando…' : 'Baixar dados atuais neste modelo'}</button>
          </div>
          <small className="muted">Use este arquivo como base para preencher seus dados. A aba "Instruções" explica cada coluna.</small>
        </li>
        <li className="mig-step">
          <h3><span className="mig-n">2</span> Regras para evitar erros</h3>
          <ul className="mig-rules">{RULES.map((r) => <li key={r}>{r}</li>)}</ul>
          <details className="mig-cols">
            <summary>Ver as {l.columns.length} colunas deste modelo</summary>
            <div className="table-wrap">
              <table className="rtable mig-cols-t">
                <thead><tr><th>Coluna</th><th>Como preencher</th><th>Exemplo</th></tr></thead>
                <tbody>{l.columns.map((c) => (
                  <tr key={c.key}>
                    <td className="cell-main"><b>{c.label}</b>{c.required && <span className="mig-req" title="obrigatória"> *</span>}</td>
                    <td data-label="Como preencher">{c.help}</td>
                    <td data-label="Exemplo">{c.example || '—'}</td>
                  </tr>
                ))}</tbody>
              </table>
            </div>
          </details>
        </li>
        <li className="mig-step">
          <h3><span className="mig-n">3</span> Selecione o arquivo para importação</h3>
          <div className="row mig-actions">
            <button type="button" onClick={() => fileRef.current?.click()} disabled={reading || busy}>📁 {reading ? 'Lendo…' : parsed ? 'Escolher outro arquivo' : 'Selecionar arquivo'}</button>
            <input ref={fileRef} type="file" accept=".xlsx,.csv,.txt,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv" hidden
              onChange={(e) => { const f = e.target.files?.[0]; if (f) pick(f); e.target.value = ''; }} />
          </div>
          <small className="muted">Excel (.xlsx) ou CSV. O arquivo é lido no seu navegador e só os registros são enviados.</small>
          {readErr && <div className="error" role="alert">{readErr}</div>}
          {parsed && <Previa p={parsed} l={l} />}
          {parsed && !run && (
            <div className="row mig-actions">
              <button type="button" className="mig-go" disabled={parsed.missing.length > 0} onClick={() => migrate().catch((e) => setReadErr((e as Error).message))}>
                ⇪ Migrar {parsed.rows.length.toLocaleString('pt-BR')} registro{parsed.rows.length === 1 ? '' : 's'}
              </button>
              {parsed.missing.length > 0 && <span className="mig-bad">Faltam colunas obrigatórias: inclua-as no cabeçalho.</span>}
            </div>
          )}
        </li>
        <li className={`mig-step ${run ? 'on' : ''}`} aria-live="polite">
          <h3><span className="mig-n">4</span> Após migrar</h3>
          {!run && <p className="muted" style={{ margin: 0 }}>Se algum registro não for importado, será gerada uma planilha para correção e nova importação.</p>}
          {run && (
            <>
              <div className="mig-progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} aria-label="Andamento da importação">
                <span style={{ width: `${pct}%` }} />
              </div>
              <div className="mig-sum">
                <span className="ok"><b>{run.imp.imported.toLocaleString('pt-BR')}</b> importado{run.imp.imported === 1 ? '' : 's'}</span>
                <span className="skip"><b>{run.imp.skipped.toLocaleString('pt-BR')}</b> já existia{run.imp.skipped === 1 ? '' : 'm'}</span>
                <span className="bad"><b>{run.imp.failed.toLocaleString('pt-BR')}</b> com erro</span>
                <span className="muted">{busy ? `Importando… ${run.imp.processed} de ${run.imp.total}` : done && !run.error ? '✓ Concluído' : ''}</span>
              </div>
              {run.error && <div className="error" role="alert">A importação parou na linha {run.imp.processed} de {run.imp.total}: {run.error}. O que já entrou está salvo.</div>}
              {done && run.imp.failed > 0 && (
                <div className="row mig-actions">
                  <button type="button" onClick={() => downloadErrors(l, run.imp)}>⬇ Baixar planilha de correção ({run.imp.failed})</button>
                  <small className="muted">Corrija as linhas indicadas na coluna "Erro" e importe essa planilha de novo.</small>
                </div>
              )}
              {run.results.some((r) => r.status !== 'imported') && <Ocorrencias results={run.results} />}
            </>
          )}
        </li>
      </ol>
    </div>
  );
}

function Previa({ p, l }: { p: Parsed; l: Layout }) {
  const cols = p.mapped.map((m) => m.col);
  const fmt = (v: Cell) => (v === null || v === undefined ? '' : typeof v === 'boolean' ? (v ? 'Sim' : 'Não') : typeof v === 'number' ? v.toLocaleString('pt-BR', { maximumFractionDigits: 6, useGrouping: false }) : /^\d{4}-\d{2}-\d{2}$/.test(v) ? v.split('-').reverse().join('/') : v);
  return (
    <div className="mig-prev stack">
      <div><b>{p.fileName}</b>{p.sheetName !== 'CSV' && <span className="muted"> · aba "{p.sheetName}"</span>} · <b>{p.rows.length.toLocaleString('pt-BR')}</b> registro{p.rows.length === 1 ? '' : 's'}</div>
      <div className="mig-chips" aria-label="Colunas reconhecidas">
        {p.mapped.map((m) => (
          <span key={m.col.key} className="mig-chip ok" title={norm(m.header) === norm(m.col.label) ? m.col.label : `"${m.header}" → ${m.col.label}`}>
            ✓ {m.col.label}{norm(m.header) !== norm(m.col.label.replace(/\(.*?\)/g, '')) && norm(m.header) !== norm(m.col.label) && <small> ← {m.header}</small>}
          </span>
        ))}
        {p.missing.map((c) => <span key={c.key} className="mig-chip bad">✗ falta {c.label}</span>)}
      </div>
      {p.ignored.length > 0 && <small className="muted">Colunas ignoradas (não fazem parte do modelo de {l.label.toLowerCase()}): {p.ignored.join(', ')}</small>}
      <div className="table-wrap mig-prev-t">
        <table>
          <thead><tr><th>Linha</th>{cols.map((c) => <th key={c.key}>{c.label}</th>)}</tr></thead>
          <tbody>
            {p.rows.slice(0, 5).map((r) => <tr key={r.line}><td className="muted">{r.line}</td>{cols.map((c) => <td key={c.key}>{fmt(r.values[c.key])}</td>)}</tr>)}
          </tbody>
        </table>
      </div>
      {p.rows.length > 5 && <small className="muted">Mostrando as 5 primeiras linhas.</small>}
    </div>
  );
}

function Ocorrencias({ results }: { results: RowResult[] }) {
  const list = results.filter((r) => r.status !== 'imported');
  return (
    <details className="mig-occ" open={list.length <= 8}>
      <summary>{list.length} linha{list.length === 1 ? '' : 's'} não importada{list.length === 1 ? '' : 's'}</summary>
      <ul>
        {list.slice(0, 200).map((r) => (
          <li key={r.line} className={r.status}><b>Linha {r.line}</b> · {r.status === 'skipped' ? 'já existia: ' : ''}{r.message}</li>
        ))}
        {list.length > 200 && <li className="muted">… e mais {list.length - 200}. A planilha de correção traz todas as linhas com erro.</li>}
      </ul>
    </details>
  );
}

async function downloadErrors(l: Layout, imp: ImportRow) {
  const r = await api<{ rows: { line: number; message: string; data: Record<string, Cell> }[] }>(`/migrations/${imp.id}/errors`);
  const head = { cells: [...l.columns.map((c) => (c.required ? `${c.label} *` : c.label)), 'Linha original', 'Erro'],
    styles: [...l.columns.map((c) => (c.required ? ST.required : ST.header)), ST.header, ST.error] };
  const sheet: OutSheet = {
    name: l.sheet, freezeHeader: true, widths: [...l.columns.map((c) => c.width ?? 16), 10, 60],
    rows: [head, ...r.rows.map((x) => ({
      cells: [...l.columns.map((c) => { const v = x.data[c.key]; return v === null || v === undefined ? '' : typeof v === 'boolean' ? (v ? 'Sim' : 'Não') : v; }), x.line, x.message],
      styles: [...l.columns.map(() => undefined), undefined, ST.errorText],
    }))],
  };
  download(buildXlsx([sheet, instructions(l)]), `correcao-${l.kind}-${imp.created_at.slice(0, 10)}.xlsx`);
}

function Historico({ l, items }: { l: Layout; items: ImportRow[] | null }) {
  const [err, setErr] = useState<string | null>(null);
  const rows = useMemo(() => items ?? [], [items]);
  if (!items) return <p className="muted">Carregando…</p>;
  if (!rows.length) return <p className="muted" style={{ margin: 0 }}>Nenhuma importação de {l.label.toLowerCase()} ainda.</p>;
  return (
    <>
      {err && <div className="error" role="alert">{err}</div>}
      <div className="table-wrap">
        <table className="rtable mig-hist">
          <thead><tr><th>Data</th><th>Arquivo</th><th>Por</th><th className="num">Registros</th><th className="num">Importados</th><th className="num">Já existiam</th><th className="num">Com erro</th><th /></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <td data-label="Data">{dateTimeBR(r.created_at)}</td>
                <td className="cell-main">{r.file_name}{r.status === 'running' && <small className="muted cell-sub">interrompida em {r.processed} de {r.total}</small>}</td>
                <td data-label="Por">{r.user_name ?? '—'}</td>
                <td data-label="Registros" className="num">{r.total.toLocaleString('pt-BR')}</td>
                <td data-label="Importados" className="num mig-ok">{r.imported.toLocaleString('pt-BR')}</td>
                <td data-label="Já existiam" className="num">{r.skipped.toLocaleString('pt-BR')}</td>
                <td data-label="Com erro" className={`num ${r.failed ? 'mig-bad' : ''}`}>{r.failed.toLocaleString('pt-BR')}</td>
                <td className="cell-wide">{r.failed > 0 && <button type="button" className="sm secondary" onClick={() => downloadErrors(l, r).catch((e) => setErr((e as Error).message))}>Planilha de correção</button>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
