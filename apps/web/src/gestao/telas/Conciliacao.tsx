import { useEffect, useMemo, useState } from 'react';
import { api, brl, useApi, useSubmit } from '../../lib/api';
import { dayBR, useFinOptions } from '../financeiro';
import { Dialog } from './FluxoCaixa';

/**
 * Lever Gestão › Financeiro › Conciliação bancária: importa o extrato do banco (OFX) e casa cada
 * linha com o que já está no sistema (baixa, lançamento avulso, transferência). O que não existe
 * no sistema vira lançamento na hora (baixa do título, tarifa, transferência).
 */
type Tab = 'pending' | 'matched' | 'ignored';
type MKind = 'receivable_payment' | 'payable_payment' | 'cash_entry' | 'transfer';
interface Account {
  id: string; name: string; active: boolean; pending: number; matched: number; ignored: number; lastImport: string | null;
  ledger: { date: string; bankCents: number; systemCents: number; diffCents: number } | null;
}
type Suggestion =
  | { type: 'movement'; mkind: MKind; mid: string; date: string; description: string | null; party: string | null; src: string; days: number }
  | { type: 'title'; kind: 'receitas' | 'despesas'; id: string; date: string; description: string | null; party: string | null; document: string | null; installment: string | null; days: number };
interface Line {
  id: string; date: string; amountCents: number; description: string; doc: string | null; status: Tab; ignoreNote: string | null;
  matchedAt: string | null; matchedBy: string | null;
  match: { kind: MKind; id: string; date?: string; description?: string; party?: string | null } | null;
  suggestion: Suggestion | null;
}
interface Data {
  today: string; canWrite: boolean; accounts: Account[]; accountId?: string; tab?: Tab; lines?: Line[];
  imports?: { id: string; file_name: string; date_start: string | null; date_end: string | null; lines_total: number; lines_new: number; created_at: string; created_by_name: string | null }[];
}

const SRC: Record<string, string> = { receivable: 'Baixa de receita', payable: 'Baixa de despesa', cash: 'Lançamento avulso', transfer: 'Transferência' };
const KIND: Record<MKind, string> = { receivable_payment: 'Baixa de receita', payable_payment: 'Baixa de despesa', cash_entry: 'Lançamento avulso', transfer: 'Transferência' };
const TABS: { key: Tab; label: string }[] = [{ key: 'pending', label: 'Pendentes' }, { key: 'matched', label: 'Conciliadas' }, { key: 'ignored', label: 'Ignoradas' }];
const daysTxt = (n: number) => (n === 0 ? 'mesmo dia' : `${n} dia${n === 1 ? '' : 's'} de diferença`);

export function Conciliacao() {
  const [accountId, setAccountId] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>('pending');
  const [importing, setImporting] = useState(false);
  const [dialog, setDialog] = useState<null | { type: 'find' | 'entry' | 'transfer' | 'ignore'; line: Line }>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const q = accountId ? `?accountId=${accountId}&tab=${tab}` : '';
  const { data, error, reload } = useApi<Data>(`/gestao/conciliacao${q}`);
  // abre na conta com mais pendências (ou na primeira)
  useEffect(() => {
    if (!accountId && data?.accounts.length) {
      const best = [...data.accounts].sort((a, b) => b.pending - a.pending)[0];
      setAccountId(best.id);
    }
  }, [data, accountId]);
  const acc = data?.accounts.find((a) => a.id === accountId);
  const act = useSubmit(async (fn: () => Promise<unknown>, ok?: string) => { await fn(); setMsg(ok ?? null); reload(); });
  const post = (lineId: string, path: string, body: object = {}) => api(`/gestao/conciliacao/linhas/${lineId}/${path}`, { method: 'POST', body });
  const done = (text: string) => { setDialog(null); setMsg(text); reload(); };
  const lines = data?.accountId === accountId ? data?.lines ?? [] : [];
  const sugCount = lines.filter((l) => l.suggestion?.type === 'movement').length;

  return (
    <section className="stack fin conc" aria-labelledby="conc-title">
      <div className="page-head fin-head">
        <div>
          <small className="muted">Lever Gestão · Financeiro</small>
          <h1 id="conc-title" style={{ margin: 0 }}>Conciliação bancária</h1>
        </div>
        {data?.canWrite && <button type="button" onClick={() => { setImporting(true); setMsg(null); }}>Importar extrato (OFX)</button>}
      </div>

      {error && <div className="error" role="alert">{error.status === 403 ? 'Seu perfil não vê o financeiro. O administrador libera em Organização › Gestão de acesso.' : error.message}</div>}
      {act.error && <div className="error" role="alert">{act.error}</div>}
      {msg && <div className="conc-ok" role="status">{msg}</div>}
      {!data && !error && <p className="muted">Carregando…</p>}

      {data && <>
        <div className="conc-accounts" role="tablist" aria-label="Conta">
          {data.accounts.map((a) => (
            <button key={a.id} type="button" role="tab" aria-selected={a.id === accountId} className={`card conc-acc${a.id === accountId ? ' on' : ''}`}
              onClick={() => { setAccountId(a.id); setTab('pending'); setMsg(null); }}>
              <b>{a.name}{!a.active && ' (inativa)'}</b>
              <span className={a.pending ? 'conc-pend' : 'muted'}>{a.pending ? `${a.pending} pendente${a.pending === 1 ? '' : 's'}` : a.lastImport ? 'tudo conciliado' : 'nenhum extrato importado'}</span>
              {a.ledger && <small className={a.ledger.diffCents === 0 ? 'pos' : 'neg'}>{a.ledger.diffCents === 0 ? '✓ saldo bate com o banco' : `diferença de ${brl(a.ledger.diffCents)}`}</small>}
            </button>
          ))}
        </div>

        {acc && <>
          {acc.ledger && (
            <div className={`conc-ledger ${acc.ledger.diffCents === 0 ? 'ok' : 'bad'}`} role="status">
              <div><small>Saldo no banco em {dayBR(acc.ledger.date)}</small><b>{brl(acc.ledger.bankCents)}</b></div>
              <div><small>Saldo no sistema na mesma data</small><b>{brl(acc.ledger.systemCents)}</b></div>
              <div><small>Diferença</small><b>{acc.ledger.diffCents === 0 ? '✓ bate' : brl(acc.ledger.diffCents)}</b></div>
              {acc.ledger.diffCents !== 0 && <p className="muted">A diferença costuma ser o que ainda está pendente aqui, um lançamento com valor ou data errados, ou o saldo inicial da conta (em Fluxo de caixa).</p>}
            </div>
          )}

          <div className="conc-bar">
            <div className="seg" role="tablist" aria-label="Situação">
              {TABS.map((t) => (
                <button key={t.key} type="button" role="tab" aria-selected={tab === t.key} className={tab === t.key ? 'on' : ''} onClick={() => { setTab(t.key); setMsg(null); }}>
                  {t.label} <small>{acc[t.key]}</small>
                </button>
              ))}
            </div>
            {tab === 'pending' && data.canWrite && sugCount > 0 && (
              <button type="button" className="secondary" disabled={act.busy} onClick={() => act.run(async () => {
                const r = await api<{ matched: number }>('/gestao/conciliacao/auto', { method: 'POST', body: { accountId } });
                setMsg(r.matched ? `${r.matched} linha${r.matched === 1 ? '' : 's'} conciliada${r.matched === 1 ? '' : 's'} automaticamente (mesmo valor, sem dúvida).` : 'Nenhuma sugestão sem dúvida: confira as que sobraram uma a uma.');
              })}>Conciliar sugestões sem dúvida</button>
            )}
          </div>

          {data.accountId !== accountId ? <p className="muted">Carregando…</p> : lines.length === 0 ? (
            <div className="card conc-empty">
              {tab === 'pending'
                ? (acc.lastImport ? <><b>Tudo conciliado nesta conta.</b><span className="muted">Importe o próximo extrato quando quiser.</span></>
                  : <><b>Nenhum extrato importado para {acc.name}.</b><span className="muted">No internet banking, exporte o extrato em OFX (às vezes aparece como "Money" ou "Quicken") e importe aqui.</span></>)
                : <span className="muted">Nada por aqui.</span>}
            </div>
          ) : (
            <ul className="conc-list">
              {lines.map((l) => (
                <li key={l.id} className="card conc-line">
                  <div className="conc-bank">
                    <small className="muted">{dayBR(l.date)}{l.doc ? ` · doc ${l.doc}` : ''}</small>
                    <span className="conc-desc">{l.description}</span>
                    <b className={l.amountCents > 0 ? 'pos' : 'neg'}>{brl(l.amountCents)}</b>
                  </div>
                  <div className="conc-side">
                    {tab === 'pending' && <Pending l={l} canWrite={data.canWrite} busy={act.busy}
                      onAccept={(s) => act.run(() => s.type === 'movement'
                        ? post(l.id, 'conciliar', { kind: s.mkind, id: s.mid })
                        : post(l.id, 'baixar', { kind: s.kind, id: s.id }), s.type === 'movement' ? 'Conciliado.' : 'Título baixado e conciliado.')}
                      onOpen={(type) => { setMsg(null); setDialog({ type, line: l }); }} />}
                    {tab === 'matched' && l.match && (
                      <div className="conc-match">
                        <small className="muted">{KIND[l.match.kind]}{l.match.date ? ` · ${dayBR(l.match.date)}` : ''}</small>
                        <span>✓ {l.match.description ?? '—'}{l.match.party ? ` · ${l.match.party}` : ''}</span>
                        <small className="muted">por {l.matchedBy ?? '—'}</small>
                      </div>
                    )}
                    {tab === 'ignored' && <div className="conc-match"><span className="muted">Ignorada{l.ignoreNote ? `: ${l.ignoreNote}` : ''}</span><small className="muted">por {l.matchedBy ?? '—'}</small></div>}
                    {tab !== 'pending' && data.canWrite && (
                      <button type="button" className="link-btn" disabled={act.busy} onClick={() => act.run(() => post(l.id, 'desfazer'), 'A linha voltou para Pendentes. O lançamento do sistema continua lá.')}>Desfazer</button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}

          {!!data.imports?.length && (
            <details className="conc-imports">
              <summary>Extratos importados nesta conta</summary>
              <ul>{data.imports.map((i) => (
                <li key={i.id}>{i.file_name} · {dayBR(i.date_start)} a {dayBR(i.date_end)} · {i.lines_new} nova{i.lines_new === 1 ? '' : 's'} de {i.lines_total} · {new Date(i.created_at).toLocaleString('pt-BR')} por {i.created_by_name ?? '—'}</li>
              ))}</ul>
            </details>
          )}
        </>}
      </>}

      {importing && data && <ImportDialog accounts={data.accounts.filter((a) => a.active)} current={accountId}
        onClose={() => setImporting(false)}
        onDone={(id, text) => { setImporting(false); setAccountId(id); setTab('pending'); setMsg(text); reload(); }} />}
      {dialog?.type === 'find' && <FindDialog line={dialog.line} onClose={() => setDialog(null)} onDone={done} />}
      {dialog?.type === 'entry' && <EntryDialog line={dialog.line} onClose={() => setDialog(null)} onDone={done} />}
      {dialog?.type === 'transfer' && data && <TransferDialog line={dialog.line} accounts={data.accounts.filter((a) => a.active && a.id !== accountId)} onClose={() => setDialog(null)} onDone={done} />}
      {dialog?.type === 'ignore' && <IgnoreDialog line={dialog.line} onClose={() => setDialog(null)} onDone={done} />}
    </section>
  );
}

function Pending({ l, canWrite, busy, onAccept, onOpen }: {
  l: Line; canWrite: boolean; busy: boolean; onAccept: (s: Suggestion) => void; onOpen: (t: 'find' | 'entry' | 'transfer' | 'ignore') => void;
}) {
  const s = l.suggestion;
  return (
    <>
      {s ? (
        <div className="conc-sug">
          <small className="muted">{s.type === 'movement' ? `Sugestão: ${SRC[s.src] ?? 'movimento'}` : `Sugestão: ${s.kind === 'receitas' ? 'receita' : 'despesa'} em aberto (dar baixa)`} · {dayBR(s.date)} · {daysTxt(s.days)}</small>
          <span>{s.description ?? '—'}{s.party ? ` · ${s.party}` : ''}{s.type === 'title' && s.installment ? ` · parc. ${s.installment}` : ''}</span>
        </div>
      ) : <span className="muted conc-nosug">Sem sugestão: nada de mesmo valor perto dessa data.</span>}
      {canWrite && (
        <div className="conc-actions">
          {s && <button type="button" disabled={busy} onClick={() => onAccept(s)}>{s.type === 'movement' ? 'Conciliar' : 'Baixar e conciliar'}</button>}
          <button type="button" className="secondary" onClick={() => onOpen('find')}>Buscar</button>
          <button type="button" className="secondary" onClick={() => onOpen('entry')}>Lançar</button>
          <button type="button" className="secondary" onClick={() => onOpen('transfer')}>Transferência</button>
          <button type="button" className="link-btn" onClick={() => onOpen('ignore')}>Ignorar</button>
        </div>
      )}
    </>
  );
}

const toBase64 = (f: File) => new Promise<string>((ok, fail) => {
  const r = new FileReader();
  r.onload = () => ok(String(r.result).split(',')[1] ?? '');
  r.onerror = () => fail(new Error('Não consegui ler o arquivo'));
  r.readAsDataURL(f);
});

function ImportDialog({ accounts, current, onClose, onDone }: { accounts: Account[]; current: string | null; onClose: () => void; onDone: (accountId: string, msg: string) => void }) {
  const [file, setFile] = useState<{ name: string; content: string } | null>(null);
  const [info, setInfo] = useState<null | { bankId: string | null; acctRef: string | null; dateStart: string; dateEnd: string; count: number; creditsCents: number; debitsCents: number; ledgerCents: number | null; ledgerDate: string | null; suggestedAccountId: string | null }>(null);
  const [accountId, setAccountId] = useState(current ?? accounts[0]?.id ?? '');
  const read = useSubmit(async (f: File) => {
    setInfo(null);
    if (f.size > 4 * 1024 * 1024) throw new Error('Arquivo maior que 4 MB. Exporte um período menor.');
    const content = await toBase64(f);
    const r = await api<NonNullable<typeof info>>('/gestao/conciliacao/ler', { method: 'POST', body: { fileName: f.name, content } });
    setFile({ name: f.name, content });
    setInfo(r);
    if (r.suggestedAccountId) setAccountId(r.suggestedAccountId);
  });
  const save = useSubmit(async () => {
    const r = await api<{ added: number; duplicates: number }>('/gestao/conciliacao/importar', { method: 'POST', body: { accountId, fileName: file!.name, content: file!.content } });
    onDone(accountId, `Extrato importado: ${r.added} linha${r.added === 1 ? '' : 's'} nova${r.added === 1 ? '' : 's'}${r.duplicates ? `, ${r.duplicates} já estava${r.duplicates === 1 ? '' : 'm'} importada${r.duplicates === 1 ? '' : 's'}` : ''}.`);
  });
  return (
    <Dialog title="Importar extrato do banco" onClose={onClose} onSubmit={() => save.run()} busy={save.busy || read.busy} error={read.error ?? save.error} ok={!!info && !!accountId} submitLabel="Importar">
      <p className="muted dre-note">No internet banking, exporte o extrato no formato <b>OFX</b> (às vezes aparece como "Money" ou "Quicken"). Importar o mesmo período de novo não duplica.</p>
      <label>Arquivo OFX
        <input type="file" accept=".ofx,.OFX,application/x-ofx" onChange={(e) => { const f = e.target.files?.[0]; if (f) read.run(f); }} />
      </label>
      {read.busy && <p className="muted">Lendo o arquivo…</p>}
      {info && (
        <div className="conc-info">
          <div><small>Banco · conta no arquivo</small><b>{[info.bankId, info.acctRef].filter(Boolean).join(' · ') || '—'}</b></div>
          <div><small>Período</small><b>{dayBR(info.dateStart)} a {dayBR(info.dateEnd)}</b></div>
          <div><small>Transações</small><b>{info.count}</b></div>
          <div><small>Entradas · saídas</small><b><span className="pos">{brl(info.creditsCents)}</span> · <span className="neg">{brl(info.debitsCents)}</span></b></div>
          {info.ledgerCents !== null && info.ledgerDate && <div><small>Saldo em {dayBR(info.ledgerDate)}</small><b>{brl(info.ledgerCents)}</b></div>}
        </div>
      )}
      {info && (
        <label>Conta no sistema
          <select value={accountId} onChange={(e) => setAccountId(e.target.value)}>
            {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
          {info.suggestedAccountId === accountId && <small className="muted">A mesma conta da última importação deste arquivo.</small>}
        </label>
      )}
    </Dialog>
  );
}

function FindDialog({ line, onClose, onDone }: { line: Line; onClose: () => void; onDone: (msg: string) => void }) {
  const [q, setQ] = useState('');
  const [term, setTerm] = useState('');
  useEffect(() => { const h = setTimeout(() => setTerm(q.trim()), 300); return () => clearTimeout(h); }, [q]);
  const { data, error } = useApi<{ movements: { kind: MKind; id: string; date: string; amountCents: number; description: string | null; party: string | null; src: string }[]; titles: { kind: 'receitas' | 'despesas'; id: string; due: string; openCents: number; description: string | null; party: string | null; document: string | null; installment: string | null }[] }>(
    `/gestao/conciliacao/linhas/${line.id}/candidatos${term ? `?q=${encodeURIComponent(term)}` : ''}`);
  const pick = useSubmit(async (path: string, body: object, msg: string) => {
    await api(`/gestao/conciliacao/linhas/${line.id}/${path}`, { method: 'POST', body });
    onDone(msg);
  });
  const same = (v: number) => v === line.amountCents;
  return (
    <div className="modal-bg" role="presentation" onClick={onClose}>
      <div className="card modal stack conc-find" role="dialog" aria-modal="true" aria-label="Buscar lançamento" onClick={(e) => e.stopPropagation()}>
        <h2 className="dre-h2">Com o que essa linha casa?</h2>
        <p className="muted" style={{ margin: 0 }}>{dayBR(line.date)} · {line.description} · <b className={line.amountCents > 0 ? 'pos' : 'neg'}>{brl(line.amountCents)}</b></p>
        <input type="search" placeholder="Buscar por descrição, cliente, fornecedor ou documento" value={q} onChange={(e) => setQ(e.target.value)} autoFocus />
        {error && <div className="error">{error.message}</div>}
        {pick.error && <div className="error" role="alert">{pick.error}</div>}
        {!data ? <p className="muted">Carregando…</p> : <>
          <h3 className="conc-h3">Já lançado no sistema (mesma conta, ainda não conciliado)</h3>
          {data.movements.length === 0 ? <p className="muted dre-note">Nenhum movimento de {line.amountCents > 0 ? 'entrada' : 'saída'} perto dessa data.</p> : (
            <ul className="conc-cands">{data.movements.map((m) => (
              <li key={`${m.kind}:${m.id}`}>
                <div><small className="muted">{SRC[m.src]} · {dayBR(m.date)}</small><span>{m.description ?? '—'}{m.party ? ` · ${m.party}` : ''}</span></div>
                <b className={same(m.amountCents) ? '' : 'muted'}>{brl(m.amountCents)}</b>
                <button type="button" disabled={pick.busy || !same(m.amountCents)} title={same(m.amountCents) ? undefined : 'Valor diferente da linha do banco'}
                  onClick={() => pick.run('conciliar', { kind: m.kind, id: m.id }, 'Conciliado.')}>Conciliar</button>
              </li>
            ))}</ul>
          )}
          <h3 className="conc-h3">{line.amountCents > 0 ? 'Receitas' : 'Despesas'} em aberto (dar baixa com o valor do banco)</h3>
          {data.titles.length === 0 ? <p className="muted dre-note">Nenhum título em aberto com saldo suficiente.</p> : (
            <ul className="conc-cands">{data.titles.map((t) => (
              <li key={t.id}>
                <div><small className="muted">vence {dayBR(t.due)}{t.document ? ` · ${t.document}` : ''}{t.installment ? ` · parc. ${t.installment}` : ''}</small><span>{t.description ?? '—'}{t.party ? ` · ${t.party}` : ''}</span></div>
                <b>{brl(t.openCents)}</b>
                <button type="button" disabled={pick.busy} onClick={() => pick.run('baixar', { kind: t.kind, id: t.id }, Math.abs(t.openCents) === Math.abs(line.amountCents) ? 'Título baixado e conciliado.' : 'Baixa parcial registrada e conciliada.')}>
                  {Math.abs(t.openCents) === Math.abs(line.amountCents) ? 'Baixar' : 'Baixar parcial'}
                </button>
              </li>
            ))}</ul>
          )}
        </>}
        <div className="row" style={{ justifyContent: 'flex-end' }}><button type="button" className="secondary" onClick={onClose}>Fechar</button></div>
      </div>
    </div>
  );
}

function EntryDialog({ line, onClose, onDone }: { line: Line; onClose: () => void; onDone: (msg: string) => void }) {
  const opts = useFinOptions().data?.items ?? [];
  const dir = line.amountCents > 0 ? 'in' : 'out';
  const cats = useMemo(() => opts.filter((o) => o.active && o.kind === (dir === 'in' ? 'category_in' : 'category_out')), [opts, dir]);
  const centers = useMemo(() => opts.filter((o) => o.active && o.kind === 'center'), [opts]);
  const [f, setF] = useState({ description: line.description.slice(0, 200), categoryId: '', centerId: '' });
  const save = useSubmit(async () => {
    await api(`/gestao/conciliacao/linhas/${line.id}/lancar`, { method: 'POST', body: { description: f.description, categoryId: f.categoryId || null, centerId: f.centerId || null } });
    onDone('Lançamento avulso criado e conciliado.');
  });
  return (
    <Dialog title={dir === 'in' ? 'Lançar entrada avulsa' : 'Lançar saída avulsa'} onClose={onClose} onSubmit={() => save.run()} busy={save.busy} error={save.error} ok={!!f.description.trim()} submitLabel="Lançar e conciliar">
      <p className="muted dre-note">Para o que não tem título: tarifa, juros, IOF, rendimento. Usa o valor ({brl(line.amountCents)}) e a data ({dayBR(line.date)}) do banco.</p>
      <label>Descrição<input required maxLength={200} value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></label>
      <label>Categoria
        <select value={f.categoryId} onChange={(e) => setF({ ...f, categoryId: e.target.value })}>
          <option value="">Sem categoria</option>
          {cats.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
      </label>
      <label>Centro de resultado
        <select value={f.centerId} onChange={(e) => setF({ ...f, centerId: e.target.value })}>
          <option value="">Sem centro</option>
          {centers.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
      </label>
    </Dialog>
  );
}

function TransferDialog({ line, accounts, onClose, onDone }: { line: Line; accounts: Account[]; onClose: () => void; onDone: (msg: string) => void }) {
  const [other, setOther] = useState(accounts[0]?.id ?? '');
  const out = line.amountCents < 0;
  const save = useSubmit(async () => {
    await api(`/gestao/conciliacao/linhas/${line.id}/transferir`, { method: 'POST', body: { otherAccountId: other } });
    onDone('Transferência registrada e conciliada.');
  });
  return (
    <Dialog title="Transferência entre contas" onClose={onClose} onSubmit={() => save.run()} busy={save.busy} error={save.error} ok={!!other} submitLabel="Registrar e conciliar">
      <p className="muted dre-note">Aplicação, resgate ou TED entre contas da própria empresa. Não é receita nem despesa: só muda o dinheiro de conta.</p>
      <label>{out ? 'Foi para a conta' : 'Veio da conta'}
        <select value={other} onChange={(e) => setOther(e.target.value)}>
          {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
        </select>
      </label>
      {accounts.length === 0 && <p className="error">Cadastre outra conta financeira em Financeiro › Cadastros.</p>}
    </Dialog>
  );
}

function IgnoreDialog({ line, onClose, onDone }: { line: Line; onClose: () => void; onDone: (msg: string) => void }) {
  const [note, setNote] = useState('');
  const save = useSubmit(async () => {
    await api(`/gestao/conciliacao/linhas/${line.id}/ignorar`, { method: 'POST', body: { note: note.trim() || null } });
    onDone('Linha ignorada.');
  });
  return (
    <Dialog title="Ignorar linha do banco" onClose={onClose} onSubmit={() => save.run()} busy={save.busy} error={save.error} ok submitLabel="Ignorar">
      <p className="muted dre-note">Use para o que não vira lançamento (ex.: aplicação automática que volta no mesmo dia). Dá para desfazer em Ignoradas.</p>
      <label>Motivo (opcional)<input maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} /></label>
    </Dialog>
  );
}
