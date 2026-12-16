import { useEffect, useState, type FormEvent } from 'react';
import { api, dateBR, dateTimeBR, useApi, useSubmit } from '../lib/api';

/** Caçadas (prospecção): chave do Google Places da empresa, limite diário e consumo para repasse. */
interface ProspectView {
  settings: { enabled: boolean; secret_hint: string | null; has_key: boolean; daily_limit: number; cost_per_1000_cents: number; updated_at: string | null };
  days: { day: string; requests: number; places: number; costCents: number }[];
  months: { month: string; requests: number; places: number; costCents: number }[];
}

const usd = (cents: number) => `US$ ${(cents / 100).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function AdminProspect({ tenantId, canEdit }: { tenantId: string; canEdit: boolean }) {
  const { data, error, reload } = useApi<ProspectView>(`/platform/tenants/${tenantId}/prospect`);
  const [enabled, setEnabled] = useState(false);
  const [apiKey, setApiKey] = useState('');
  const [limit, setLimit] = useState('300');
  const [cost, setCost] = useState('35.00');
  const [ok, setOk] = useState(false);
  useEffect(() => {
    if (!data) return;
    setEnabled(data.settings.enabled);
    setLimit(String(data.settings.daily_limit));
    setCost((data.settings.cost_per_1000_cents / 100).toFixed(2));
  }, [data]);

  const save = useSubmit(async (e?: FormEvent, clearKey = false) => {
    e?.preventDefault();
    setOk(false);
    const costCents = Math.round(Number(cost.replace(',', '.')) * 100);
    if (!Number.isFinite(costCents) || costCents < 0) throw new Error('Custo inválido');
    await api(`/platform/tenants/${tenantId}/prospect`, {
      method: 'PUT',
      body: { enabled: clearKey ? false : enabled, dailyLimit: Number(limit), costPer1000Cents: costCents, ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}), ...(clearKey ? { clearKey: true } : {}) },
    });
    setApiKey('');
    setOk(true);
    reload();
  });

  if (error) return <div className="error">{error.message}</div>;
  if (!data) return null;
  const s = data.settings;
  const month = data.months[0];
  return (
    <div className="card stack">
      <div className="row between">
        <strong>🎯 Caçadas (Google Places)</strong>
        <span className={`badge ${s.enabled ? 'active' : ''}`}>{s.enabled ? 'Ativada' : 'Desativada'}</span>
      </div>
      <small className="muted">
        A chave é da conta Google que a Lever 360 usa para esta empresa (Places API ativada). Ela fica cifrada e não aparece para a empresa.
        O consumo abaixo é a base para repassar o custo; nenhum preço do plano muda.
      </small>
      {canEdit ? (
        <form className="form-grid" onSubmit={save.run}>
          <label>Chave da API do Google
            <input type="password" autoComplete="off" value={apiKey} onChange={(e) => setApiKey(e.target.value)}
              placeholder={s.has_key ? `Atual ${s.secret_hint ?? ''} · deixe em branco para manter` : 'AIza…'} />
          </label>
          <label>Limite de buscas por dia
            <input type="number" min={0} max={100000} required value={limit} onChange={(e) => setLimit(e.target.value)} />
          </label>
          <label>Custo estimado por 1.000 buscas (US$)
            <input inputMode="decimal" required value={cost} onChange={(e) => setCost(e.target.value)} />
          </label>
          <label className="row" style={{ gap: '.4rem', alignItems: 'center' }}>
            <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} /> Caçada ativada
          </label>
          <div className="row">
            <button disabled={save.busy}>{save.busy ? 'Salvando…' : 'Salvar'}</button>
            {s.has_key && (
              <button type="button" className="danger" disabled={save.busy}
                onClick={() => confirm('Remover a chave do Google e desativar a Caçada desta empresa?') && save.run(undefined, true)}>Remover chave</button>
            )}
          </div>
          {save.error && <div className="error">{save.error}</div>}
          {ok && <div className="muted">Salvo (registrado na auditoria, sem a chave).</div>}
        </form>
      ) : (
        <div className="muted">Chave: {s.has_key ? s.secret_hint : 'não cadastrada'} · limite {s.daily_limit}/dia · seu papel é somente leitura.</div>
      )}
      {s.updated_at && <small className="muted">Última alteração: {dateTimeBR(s.updated_at)}</small>}

      <div className="form-grid">
        <div><div className="muted">Buscas neste mês</div>{month?.requests ?? 0}</div>
        <div><div className="muted">Lugares encontrados</div>{month?.places ?? 0}</div>
        <div><div className="muted">Custo estimado no mês</div>{usd(month?.costCents ?? 0)}</div>
      </div>
      {data.months.length > 0 && (
        <table><thead><tr><th>Mês</th><th>Buscas</th><th>Lugares</th><th>Custo estimado</th></tr></thead>
          <tbody>{data.months.map((m) => <tr key={m.month}><td>{m.month}</td><td>{m.requests}</td><td>{m.places}</td><td>{usd(m.costCents)}</td></tr>)}</tbody></table>
      )}
      {data.days.length > 0 && (
        <details>
          <summary>Últimos 30 dias</summary>
          <table><thead><tr><th>Dia</th><th>Buscas</th><th>Lugares</th><th>Custo estimado</th></tr></thead>
            <tbody>{data.days.map((d) => <tr key={d.day}><td>{dateBR(d.day)}</td><td>{d.requests}</td><td>{d.places}</td><td>{usd(d.costCents)}</td></tr>)}</tbody></table>
        </details>
      )}
    </div>
  );
}
