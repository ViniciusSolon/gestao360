import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, brl, can, CHANNELS, dateBR, formatCnpj, useApi, usePagedApi, useSubmit } from '../lib/api';
import { LoadMore } from '../lib/LoadMore';
import { TagChip, type Tag } from '../lib/tags';
import { useSession } from '../lib/session';
import { usePipelines } from '../lib/pipelines';
import { NewLead, type Lead } from './Kanban';

type Row = Lead & { email: string | null; phone: string | null; owner_id: string | null; is_recurring: boolean; tags?: Tag[] };
const STATUS: Record<string, string> = { open: 'Em aberto', won: 'Ganho', lost: 'Perdido' };

/**
 * Cadastros → Cadastro de Leads. Lista de todos os leads com filtros.
 * Vendedor vê só os leads em que é o responsável (regra aplicada no servidor).
 */
export function LeadsRegistry() {
  const { me } = useSession();
  const isMgr = can(me.user.role, 'manager');
  const pipes = usePipelines(me.tenant.id);
  const users = useApi<any[]>(isMgr ? '/users' : null);
  const [q, setQ] = useState('');
  const [qd, setQd] = useState('');
  const [status, setStatus] = useState('');
  const [pipelineId, setPipelineId] = useState('');
  const [ownerId, setOwnerId] = useState('');
  const [recurring, setRecurring] = useState('');
  const [tag, setTag] = useState('');
  const tags = useApi<Tag[]>('/tags');
  const [creating, setCreating] = useState(false);
  useEffect(() => { const t = setTimeout(() => setQd(q.trim()), 250); return () => clearTimeout(t); }, [q]);
  const qs = new URLSearchParams(Object.entries({ onlyMine: 'true', q: qd, status, pipelineId, ownerId, recurring, tags: tag }).filter(([, v]) => v)).toString();
  const paged = usePagedApi<Row>(`/leads?${qs}`);
  const { data, loading, reload, setData } = paged;

  const stageInfo = useMemo(() => {
    const m = new Map<string, string>();
    for (const p of pipes.data ?? []) for (const s of p.stages) m.set(s.id, `${p.name} › ${s.name}`);
    return m;
  }, [pipes.data]);

  const toggleRecurring = useSubmit(async (l: Row) => {
    setData((rows) => rows?.map((r) => (r.id === l.id ? { ...r, is_recurring: !l.is_recurring } : r)) ?? null);
    try {
      await api(`/leads/${l.id}`, { method: 'PATCH', body: { isRecurring: !l.is_recurring } });
    } finally {
      reload();
    }
  });

  return (
    <div>
      <div className="row between">
        <div>
          <h1 style={{ marginBottom: '.2rem' }}>Cadastro de Leads</h1>
          <small className="muted">{isMgr ? 'Todos os leads da empresa.' : 'Os leads em que você é o responsável.'}</small>
        </div>
        <button onClick={() => setCreating(true)} disabled={!pipes.data?.length}>+ Novo lead</button>
      </div>
      <div className="filters-bar" style={{ marginTop: '1rem' }}>
        <input type="search" placeholder="Nome, empresa, e-mail ou CNPJ" aria-label="Buscar lead" value={q} onChange={(e) => setQ(e.target.value)} />
        <select aria-label="Situação" value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">Todas as situações</option>
          {Object.entries(STATUS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
        <select aria-label="Funil" value={pipelineId} onChange={(e) => setPipelineId(e.target.value)}>
          <option value="">Todos os funis</option>
          {pipes.data?.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        {isMgr && (
          <select aria-label="Responsável" value={ownerId} onChange={(e) => setOwnerId(e.target.value)}>
            <option value="">Todos os responsáveis</option>
            {users.data?.filter((u) => u.status !== 'inactive').map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
          </select>
        )}
        <select aria-label="Recorrência" value={recurring} onChange={(e) => setRecurring(e.target.value)}>
          <option value="">Recorrentes e novos</option>
          <option value="true">Só recorrentes</option>
          <option value="false">Só novos</option>
        </select>
        {!!tags.data?.length && (
          <select aria-label="Etiqueta" value={tag} onChange={(e) => setTag(e.target.value)}>
            <option value="">Todas as etiquetas</option>
            {tags.data.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
        )}
        <span className="muted filters-sum">{loading ? 'Carregando…' : `${data?.length ?? 0} lead(s)`}</span>
      </div>
      {toggleRecurring.error && <p className="error">{toggleRecurring.error}</p>}
      <div className="table-scroll">
        <table className="rtable">
          <thead>
            <tr><th>Lead</th><th>Contato</th><th>Fonte</th><th>Funil › etapa</th><th>Responsável</th><th>Recorrente</th><th className="num">Valor</th><th>Criado</th><th>Atualizado</th></tr>
          </thead>
          <tbody>
            {data?.map((l) => (
              <tr key={l.id}>
                <td className="cell-main">
                  <Link to={`/app/leads/${l.id}`} className="row-link"><b>{l.name}</b></Link> <span className={`badge ${l.status}`}>{STATUS[l.status] ?? l.status}</span>
                  {!!l.tags?.length && <span className="tag-list" style={{ marginTop: '.2rem' }}>{l.tags.map((t) => <TagChip key={t.id} tag={t} small />)}</span>}
                  {(l.company || l.cnpj) && <small className="muted cell-sub">{l.company}{l.company && l.cnpj ? ' · ' : ''}{l.cnpj ? `CNPJ ${formatCnpj(l.cnpj)}` : ''}</small>}
                </td>
                <td data-label="Contato" className="cell-wide">{l.email ?? '—'}{l.phone && <small className="muted cell-sub">{l.phone}</small>}</td>
                <td data-label="Fonte">{CHANNELS[l.channel] ?? l.channel}</td>
                <td data-label="Funil › etapa">{stageInfo.get(l.stage_id) ?? '—'}</td>
                <td data-label="Responsável">{l.owner_name ?? <span className="muted">sem responsável</span>}</td>
                <td data-label="Recorrente">
                  <label className="switch" title="Cliente que já comprou e volta a comprar">
                    <input type="checkbox" checked={l.is_recurring} onChange={() => toggleRecurring.run(l)} aria-label={`Recorrente: ${l.name}`} />
                    <span>{l.is_recurring ? 'Sim' : 'Não'}</span>
                  </label>
                </td>
                <td className="num" data-label="Valor">{brl(l.value_cents)}</td>
                <td data-label="Criado">{dateBR(l.created_at)}</td>
                <td data-label="Atualizado">{dateBR(l.updated_at)}</td>
              </tr>
            ))}
            {data && !data.length && <tr><td colSpan={9} className="muted">Nenhum lead com estes filtros.</td></tr>}
          </tbody>
        </table>
        <LoadMore p={paged} shown={data?.length ?? 0} noun="leads" />
      </div>
      {creating && pipes.data && (
        <NewLead pipelines={pipes.data} initial={pipes.data[0]} onClose={() => setCreating(false)} onCreated={() => { setCreating(false); reload(); }} />
      )}
    </div>
  );
}
